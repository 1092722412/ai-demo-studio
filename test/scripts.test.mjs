import assert from 'node:assert/strict';
import test from 'node:test';
import { unzipSync, strFromU8, strToU8 } from 'fflate';
import { compileScript } from '../dist-server/scripts.js';
import { createArtifactService } from '../dist-server/artifacts.js';
import { fixture, makePlan, runningTask, sourceZip, waitForTask } from '../test-support/plan-fixture.mjs';

test('编译只接受受控数据策略与源码包内引用', async () => {
  const draft = makePlan();
  const source = { projectId: draft.projectId, artifactId: 'a-source', planToken: 'token',
    kind: 'imported', adapterId: 'synthetic', archive: sourceZip() };
  const build = () => compileScript(draft, source, draft.profile);
  const compiled = await build();
  assert.equal(compiled.manifest.entry, 'execute.py');
  draft.features[0].sourceRef = '../outside.js';
  await assert.rejects(build, { code: 'SOURCE_CHECK_FAILED' });
  draft.features[0].sourceRef = 'app.js#notPresent';
  await assert.rejects(build, { code: 'SOURCE_CHECK_FAILED' });
  draft.features[0].sourceRef = 'app.js#readback';
  draft.data.resetStrategy = 'seed';
  await assert.rejects(build, { code: 'SOURCE_CHECK_FAILED' });
  draft.source = { ...draft.source, kind: 'generated', adapterId: 'generated-local-node' };
  source.kind = 'generated';
  source.adapterId = 'generated-local-node';
  draft.features[0].requirementId = 'r-confirmed';
  await assert.rejects(build, { code: 'SOURCE_CHECK_FAILED' });
  source.archive = sourceZip({ 'seed/state.json': strToU8('{"rows":[]}') });
  await assert.rejects(build, (error) => error.code === 'SOURCE_CHECK_FAILED' && error.field === '/features/0/requirementId');
  source.confirmedRequirementIds = ['r-confirmed'];
  const seeded = await build();
  assert.deepEqual(JSON.parse(strFromU8(unzipSync(seeded.archive)['preparation.json'])), { mode: 'projectData', strategy: 'seed' });
  draft.data.resetStrategy = 'custom';
  draft.data.state = { rows: [{ name: '合成' }] };
  assert.deepEqual(JSON.parse(strFromU8(unzipSync((await build()).archive)['preparation.json'])).state, draft.data.state);
  delete draft.data.state;
  await assert.rejects(build, { code: 'VALIDATION_FAILED' });
});

test('脚本可下载，保存方案后旧包失效且同一 requestId 可重试', async (t) => {
  const { repository, id, request, send } = await fixture(t);
  const artifacts = createArtifactService(repository);
  const task = runningTask(repository, id, 't-source');
  await artifacts.publishArtifact(task.id, { kind: 'source', extension: '.zip', mime: 'application/zip', bytes: sourceZip(),
    metadata: { sourceKind: 'imported', adapterId: 'synthetic' } });
  repository.saveTask({ ...task, state: 'succeeded' });
  let plan = await request('GET', '/plan');
  const draft = makePlan(id);
  plan = await request('PUT', '/plan', { draft }, { 'if-match': plan.headers.etag });
  const body = { requestId: 'make-script' };
  const started = await request('POST', '/scripts', body);
  assert.equal(started.statusCode, 202, started.body);
  const { taskId } = started.json().data;
  const done = await waitForTask(send, taskId);
  assert.equal(done.state, 'succeeded', JSON.stringify(done));
  assert.deepEqual(repository.listEvents(taskId).map(({ type }) => type), ['task.started', 'artifact.created', 'task.succeeded']);
  const artifactId = done.result.artifactId;
  const file = await send('GET', '/api/v1/artifacts/' + artifactId + '/content?projectId=' + id + '&download=1');
  assert.match(file.headers['content-disposition'], /\.zip"/);
  const zip = unzipSync(file.rawPayload);
  for (const entry of ['manifest.json', 'plan.json', 'preparation.json', 'execute.py', 'README.md', 'requirements.txt']) assert.ok(zip[entry]);
  assert.equal(JSON.parse(strFromU8(zip['plan.json'])).profile.tts.voice, 'zh-CN-XiaoxiaoNeural');
  const ready = await request('GET', '/plan');
  assert.equal(ready.json().data.state, 'ready');
  await request('PUT', '/plan', { draft: { ...draft, description: '新说明' } }, { 'if-match': ready.headers.etag });
  const listed = (await request('GET', '/artifacts?kind=script')).json().data;
  assert.equal(listed[0].stale, true);
  assert.equal((await request('POST', '/scripts', body)).json().data.taskId, taskId);

  const replacementTask = runningTask(repository, id, 't-replacement');
  const replacement = await artifacts.publishArtifact(replacementTask.id, { kind: 'source', extension: '.zip',
    mime: 'application/zip', bytes: sourceZip(), metadata: { sourceKind: 'imported', adapterId: 'synthetic' } });
  repository.saveTask({ ...replacementTask, state: 'succeeded' });
  assert.equal(repository.getProject(id).currentSourceId, replacement.id);
  assert.equal((await request('GET', '/plan')).json().data.state, 'needs_update');
  assert.equal((await request('POST', '/scripts', { requestId: 'replacement' })).json().error.code, 'PLAN_STALE');
  const sources = (await request('GET', '/artifacts?kind=source')).json().data;
  assert.deepEqual(sources.filter(({ state }) => state === 'available').map(({ id }) => id), [replacement.id]);
});

test('直接从编辑中的方案生成脚本，只有发布成功才更新项目方案', async (t) => {
  const { repository, id, request, send } = await fixture(t);
  const task = runningTask(repository, id, 't-direct-source');
  await createArtifactService(repository).publishArtifact(task.id, { kind: 'source', extension: '.zip',
    mime: 'application/zip', bytes: sourceZip(), metadata: { sourceKind: 'imported', adapterId: 'synthetic' } });
  repository.saveTask({ ...task, state: 'succeeded' });

  const before = (await request('GET', '/plan')).json().data;
  const draft = { ...makePlan(id), description: '编辑中的方案' };
  const body = { requestId: 'direct-script', draft, editToken: before.editToken };
  const invalid = await request('POST', '/scripts', { ...body, requestId: 'invalid-script', draft: { steps: [] } });
  assert.equal(invalid.statusCode, 422);
  assert.equal(repository.getPlan(id).editToken, before.editToken);
  assert.deepEqual(repository.getPlan(id).body, before.draft);

  const started = await request('POST', '/scripts', body);
  assert.equal(started.statusCode, 202, started.body);
  const { taskId } = started.json().data;
  const done = await waitForTask(send, taskId);
  assert.equal(done.state, 'succeeded', JSON.stringify(done));
  const ready = (await request('GET', '/plan')).json().data;
  assert.deepEqual(ready.draft, draft);
  assert.equal(ready.state, 'ready');
  assert.notEqual(ready.editToken, before.editToken);
  assert.equal(done.result.manifest.planToken, ready.editToken);
  assert.equal((await request('POST', '/scripts', body)).json().data.taskId, taskId);
  assert.equal((await request('POST', '/scripts', { ...body, draft: { ...draft, description: '另一版本' } })).json().error.code,
    'REQUEST_CONFLICT');
  assert.equal((await request('POST', '/scripts', { ...body, requestId: 'stale-script' })).json().error.code, 'EDIT_CONFLICT');

  t.mock.method(repository, 'compareAndSavePlan', () => ({ saved: false, editToken: null }));
  const changed = await request('POST', '/scripts', { requestId: 'failed-publication', editToken: ready.editToken,
    draft: { ...draft, description: '无法发布的编辑' } });
  assert.equal(changed.statusCode, 202, changed.body);
  assert.equal((await waitForTask(send, changed.json().data.taskId)).state, 'failed');
  assert.equal(repository.getPlan(id).editToken, ready.editToken);
  const artifacts = (await request('GET', '/artifacts?kind=script')).json().data;
  assert.deepEqual(artifacts.filter(({ state, stale }) => state === 'available' && !stale).map(({ id }) => id), [done.result.artifactId]);
});
