import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { strFromU8, unzipSync } from 'fflate';
import { createCodexAppServerAdapter } from '../dist-server/ai/codex-app-server.js';
import { createArtifactService } from '../dist-server/artifacts.js';
import { buildSystemSource } from '../dist-server/system-source.js';
import { createStudio } from '../server/studio.mjs';
import { injectHttp } from '../test-support/http-inject.mjs';
import { makePlan, runningTask, sourceZip, waitForTask } from '../test-support/plan-fixture.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const fakeServer = fileURLToPath(new URL('../test-support/fake-codex-app-server.mjs', import.meta.url));
const skill = await readFile(join(root, '.agents/skills/bid-demo-system/SKILL.md'), 'utf8');
const generated = {
  title: '合成系统', body: '<main id="workspace"><p id="result">测试值</p></main>',
  css: 'main { display: block }', script: 'const readback = true;',
  seedJson: '{"items":[]}', stateJson: '{"items":[]}',
  controls: [{ id: 'result', label: '结果' }], acceptance: [{ operation: '查看结果', result: '显示测试值' }],
};
const item = { text: '核对测试值', outcome: '显示测试值', sourceRef: null, sortOrder: 0 };

test('源码构建拒绝超过固定模板和脚本读取上限的 UTF-8 初态', async () => {
  const digest = createHash('sha256').update(skill).digest('hex');
  await assert.rejects(buildSystemSource({ kind: 'system', skill: { name: 'bid-demo-system', digest },
    project: { ...generated, stateJson: JSON.stringify({ text: '值'.repeat(43_000) }) },
  }), { code: 'OUTPUT_INVALID' });
});

async function setup(t, { mode = 'success', output = generated, denyPublication = false, systemSourceBuilder, scoped = false, adapter,
  systemGenerationCheck = async () => [] } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'studio-system-'));
  const trace = join(directory, 'codex.jsonl');
  const scopedDelivery = join(directory, 'scoped-delivery.json');
  await writeFile(trace, '');
  await writeFile(scopedDelivery, '{}');
  const readTrace = async () => (await readFile(trace, 'utf8')).trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
  let plan;
  adapter ??= createCodexAppServerAdapter({
    projectRoot: root, systemRoot: root, startupTimeoutMs: 3000, interruptTimeoutMs: 1000,
    buildLaunch: (context) => ({ command: process.execPath, args: [fakeServer, context] }),
    spawnProcess: (command, args, options) => spawn(command, args, { ...options, env: {
      ...process.env, FAKE_CODEX_MODE: mode, FAKE_CODEX_SKILL: skill, FAKE_CODEX_TRACE: trace, FAKE_CODEX_SCOPED_DELIVERY: scopedDelivery,
      FAKE_CODEX_OUTPUTS: JSON.stringify({
        system: { reply: '已整理系统交付。', project: output },
        discuss: { reply: output ? '已按本轮需求更新系统。' : '当前列表可查询。', project: output },
        requirements: { reply: '已提议制作范围。', items: [{ text: item.text, outcome: item.outcome, sourceRef: null,
          ...(scoped ? { id: null, system: '查询页', demonstration: '打开结果', question: '', recommendation: '' } : {}) }] },
        plan: { reply: '已整理方案草稿。', draftJson: JSON.stringify(plan) },
      }),
    } }),
  });
  const studio = await createStudio({ dataRoot: directory, adapter, systemSourceBuilder, systemGenerationCheck });
  let closing;
  const close = () => closing ??= studio.close();
  t.after(async () => { await close(); await rm(directory, { recursive: true, force: true }); });
  const send = (method, url, payload, headers) => injectHttp(studio.app, { method, url, payload, headers });
  const { id } = (await send('POST', '/api/v1/projects', { title: '合成项目', brief: '验证生成与替换', scopeReview: scoped })).json().data;
  const prefix = '/api/v1/projects/' + id;
  const request = (method, path, payload, headers) => send(method, prefix + path, payload, headers);
  const start = (purpose = 'system', requestId = purpose) => request('POST', '/messages', { purpose, requestId, text: '处理合成请求' });
  const save = async (items) => {
    const before = await request('GET', '/requirements');
    const response = await request('PUT', '/requirements', { items }, { 'if-match': before.headers.etag });
    assert.equal(response.statusCode, 200, response.body);
    return response.json().data.items;
  };
  const { repository } = studio;
  const seedSource = async () => {
    const task = runningTask(repository, id, 't-old-source');
    if (denyPublication) {
      // 旧成果仍可读取，以目录同名文件阻止本次发布写入。
      const artifactId = 'a-old-source';
      const relativePath = 'source-old/' + artifactId + '.zip';
      const bytes = sourceZip();
      const path = repository.getNewArtifactPath(id, relativePath);
      await writeFile(path, bytes);
      repository.registerArtifact({ id: artifactId, projectId: id, taskId: task.id, relativePath,
        kind: 'source', mime: 'application/zip', bytes: bytes.length, state: 'available', createdAt: task.createdAt });
      repository.updateProject({ ...repository.getProject(id), currentSourceId: artifactId, stage: 'plan' });
      repository.saveTask({ ...task, state: 'succeeded' });
      await writeFile(join(repository.getProjectRoot(id), 'source'), '');
      return artifactId;
    }
    const artifact = await createArtifactService(repository).publishArtifact(task.id, {
      kind: 'source', extension: '.zip', mime: 'application/zip',
      bytes: sourceZip(), metadata: { sourceKind: 'imported', adapterId: 'synthetic' },
    });
    repository.saveTask({ ...task, state: 'succeeded' });
    return artifact.id;
  };
  const done = (response) => {
    assert.equal(response.statusCode, 202, response.body);
    return waitForTask(send, response.json().data.taskId);
  };
  return { id, request, send, start, save, done, seedSource, repository, directory, close, readTrace, tasks: studio.tasks,
    setPlan: (draft) => { plan = draft; }, setScopedDelivery: (draft, targets, chat) =>
      writeFile(scopedDelivery, JSON.stringify({ planDraftJson: JSON.stringify(draft), previewTargetsJson: JSON.stringify(targets), chat })) };
}

test('诊断流按项目鉴权，续读保留校验与修复，普通任务流隐藏诊断事件', async (t) => {
  const diagnosticSecret = 'private-fixture-text-do-not-return';
  let attempts = 0;
  const { start, done, id, send, close, directory } = await setup(t, {
    systemGenerationCheck: async () => attempts++ === 0
      ? [{ rule: 'fixture', page: diagnosticSecret, reason: diagnosticSecret }] : [],
  });
  const task = await done(await start());
  assert.equal(task.state, 'succeeded');
  const base = `/api/v1/tasks/${task.taskId}`;
  const get = async (url, code = 200) => {
    const result = await send('GET', url);
    assert.equal(result.statusCode, code, result.body);
    return result.body;
  };
  const records = (body) => body.split('\n').filter((line) => line.startsWith('data: ')).map((line) => JSON.parse(line.slice(6)));
  const url = `${base}/trace?projectId=${id}`;
  const body = await get(url);
  const events = records(body);
  assert.ok(!body.includes(diagnosticSecret));
  const spans = events.filter(({ type }) => type === 'trace.span');
  assert.deepEqual(spans.filter(({ payload }) => payload.name === 'generation_check').map(({ payload }) => payload.state),
    ['running', 'failed', 'running', 'succeeded']);
  assert.ok(spans.some(({ payload }) => payload.name === 'system_repair'));
  assert.ok(events.at(-1).payload.sourcePublished);
  assert.deepEqual(records(await get(url + '&afterSeq=' + spans[0].seq)), events.filter(({ seq }) => seq > spans[0].seq));
  await get(`${base}/trace?projectId=unowned-project`, 404);
  assert.ok(!records(await get(base + '/events')).some(({ type }) => type === 'trace.span'));
  await close();
  const reopened = await createStudio({ dataRoot: directory });
  try {
    const history = await injectHttp(reopened.app, { method: 'GET', url });
    assert.equal(history.statusCode, 200, history.body);
    assert.deepEqual(records(history.body), events);
  } finally {
    await reopened.close();
  }
});

test('并发项目的运行轨迹互相隔离，诊断数据缺失时仍能回放历史进度', async (t) => {
  const { start, done, id, send, repository } = await setup(t);
  const other = (await send('POST', '/api/v1/projects', { title: '第二个合成项目', brief: '并发轨迹' })).json().data.id;
  const [first, second] = await Promise.all([
    start().then(done),
    send('POST', `/api/v1/projects/${other}/messages`, { purpose: 'system', requestId: 'parallel', text: '生成合成系统' }).then(done),
  ]);
  for (const [owner, task] of [[id, first], [other, second]]) {
    const response = await send('GET', `/api/v1/tasks/${task.taskId}/trace?projectId=${owner}`);
    assert.equal(response.statusCode, 200, response.body);
    const events = response.body.split('\n').filter((line) => line.startsWith('data: ')).map((line) => JSON.parse(line.slice(6)));
    assert.ok(events.some(({ type }) => type === 'trace.span'));
    assert.ok(events.every(({ taskId }) => taskId === task.taskId));
  }
  const historical = runningTask(repository, id, 't-historical-trace');
  repository.appendEvent({ taskId: historical.id, type: 'task.started', payload: {}, createdAt: historical.createdAt });
  repository.appendEvent({ taskId: historical.id, type: 'tool.finished', payload: { ok: false, summary: '客户原文不得返回' },
    createdAt: historical.createdAt });
  repository.saveTask({ ...historical, state: 'succeeded' });
  repository.appendEvent({ taskId: historical.id, type: 'task.succeeded', payload: {}, createdAt: historical.createdAt });
  const legacy = await send('GET', `/api/v1/tasks/${historical.id}/trace?projectId=${id}`);
  assert.equal(legacy.statusCode, 200, legacy.body);
  assert.match(legacy.body, /event: tool.finished/);
  assert.doesNotMatch(legacy.body, /event: trace.span|客户原文/);
});

test('首次生成固定已保存组合，修复及后续对话沿用已发布组合', async (t) => {
  const selected = { paletteId: 'mint', styleId: 'list-detail' };
  const next = { paletteId: 'dark', styleId: 'compact-workbench' };
  const frozen = { version: 1, ...selected };
  const checked = [];
  const presetPath = '/api/v1/demo-ui-preset';
  const { id, start, done, send, repository, readTrace } = await setup(t, {
    async systemGenerationCheck(_project, _signal, preset) {
      checked.push(preset);
      if (checked.length !== 1) return [];
      const settings = await send('GET', presetPath);
      assert.equal((await send('PUT', presetPath, next, { 'if-match': settings.headers.etag })).statusCode, 200);
      return [{ rule: 'pagination', page: '', element: 'sample', reason: '合成修复反馈。' }];
    },
  });
  const initial = await send('GET', presetPath);
  assert.equal(initial.statusCode, 200, initial.body);
  assert.equal((await send('PUT', presetPath, selected, { 'if-match': initial.headers.etag })).statusCode, 200);
  const firstResponse = await start();
  const first = await done(firstResponse);
  assert.equal(first.state, 'succeeded');
  assert.equal((await start()).json().data.taskId, firstResponse.json().data.taskId);
  assert.equal((await done(await start('discuss'))).state, 'succeeded');
  assert.deepEqual(checked, [frozen, frozen, frozen]);
  const { currentSourceId } = repository.getProject(id);
  const source = repository.getArtifactPath(id, currentSourceId);
  assert.deepEqual(source.artifact.metadata.uiPreset, frozen);
  const archive = unzipSync(await readFile(source.path));
  assert.deepEqual(JSON.parse(strFromU8(archive['manifest.json'])).uiPreset, frozen);
  assert.match(strFromU8(archive['demo-ui.css']), /--demo-accent:\s*#0d6b52/);
  const { id: nextId } = (await send('POST', '/api/v1/projects', { title: '另一个项目', brief: '合成输入' })).json().data;
  const nextRun = await send('POST', `/api/v1/projects/${nextId}/messages`, { purpose: 'system', requestId: 'next', text: '生成系统' });
  assert.equal((await done(nextRun)).state, 'succeeded');
  assert.deepEqual(checked.at(-1), { version: 1, ...next });
  assert.ok(JSON.stringify(await readTrace()).includes('list-detail'));
});

test('生成校验不通过时将明细交回同一 Codex 对话，通过后才替换旧源码', async (t) => {
  let calls = 0;
  const failure = { rule: 'pagination', page: 'rules', element: 'rule-list', reason: '缺少分页。' };
  const { id, start, done, seedSource, repository, readTrace, send } = await setup(t, {
    systemGenerationCheck: async () => (++calls === 1 ? [failure] : []),
  });
  const oldSource = await seedSource();
  const result = await done(await start());
  assert.equal(result.state, 'succeeded');
  assert.equal(calls, 2);
  const turns = (await readTrace()).filter((entry) => entry.method === 'turn/start');
  assert.equal(turns.length, 2);
  assert.equal(turns[0].params.threadId, turns[1].params.threadId);
  assert.match(turns[1].params.input[0].text, /rule-list.*缺少分页/);
  const audit = (await send('GET', `/api/v1/tasks/${result.taskId}/ai-input?projectId=${id}`)).json().data.turns;
  assert.deepEqual(audit.map(({ reason, prompt }) => [reason, prompt]), [
    ['initial', turns[0].params.input[0].text], ['system-repair', turns[1].params.input[0].text],
  ]);
  assert.deepEqual(audit[1].reusedFrom, { taskId: result.taskId, turnKey: audit[0].turnKey });
  assert.equal(audit[1].tools.find(({ name }) => name === 'get_current_source').text, 'const readback = true;');
  assert.ok(repository.getArtifactPath(id, oldSource));
  assert.notEqual(repository.getProject(id).currentSourceId, oldSource);
  assert.equal(repository.listEvents(result.taskId).filter((entry) => entry.type === 'tool.finished'
    && entry.payload.callId.startsWith('generation-check-')).length, 2);
});

test('交替失败按问题累计五次修复后保留最新候选，释放运行记录后仍能续修发布', async (t) => {
  let rounds = 0;
  let checks = 0;
  let resumedFrom;
  const { request, start, done, send, id, tasks } = await setup(t, {
    adapter: { execute: async ({ context }) => {
      resumedFrom = context.generationCandidate;
      return { reply: '已生成。', nativeSessionRef: 'synthetic',
        delivery: { kind: 'system', skill: { name: context.skill.name, digest: context.skill.digest },
          project: { ...generated, script: 'const revision = ' + ++rounds + ';' } } };
    } },
    systemGenerationCheck: async () => {
      // 给旧版无限交替的循环设一个出口，让失败用例自行结束。
      if (++checks > 20 || resumedFrom) return [];
      const element = checks % 2 ? 'list-a' : 'list-b';
      return [{ rule: 'pagination', page: 'detail', element, check: 'missing', reason: '缺少分页，检查轮次 ' + checks }];
    },
  });
  const paused = await done(await start());
  assert.equal(paused.phase, 'generation_handoff');
  assert.equal(paused.error.code, 'GENERATION_CHECK_FAILED');
  assert.equal(checks, 11);
  assert.equal(rounds, 11);
  assert.equal(tasks.runs.size, 0);
  const { candidateArtifactId } = paused.result.generationHandoff;
  const handoff = (await send('GET', '/api/v1/artifacts/' + candidateArtifactId + '/content?projectId=' + id)).json();
  assert.equal(handoff.candidate.project.script, 'const revision = 11;');
  assert.equal(handoff.issues[0].attempts, 5);
  assert.match(handoff.issues[0].message, /list-a/);
  const resumed = await done(await request('POST', '/messages', {
    requestId: 'resume', purpose: 'system', text: '继续修复', generationHandoffTaskId: paused.taskId,
  }));
  assert.equal(resumed.state, 'succeeded', JSON.stringify(resumed.error));
  assert.deepEqual(resumedFrom, handoff.candidate);
  assert.equal(rounds, 12);
  assert.ok(resumed.result.sourceArtifactId);
  assert.equal(tasks.runs.size, 0);
  assert.equal(tasks.getResult(resumed.taskId), null);
});

test('登记运行状态失败时不调用模型，不留下无法收尾的运行记录', async (t) => {
  let calls = 0;
  const { id, start, repository, tasks } = await setup(t, {
    adapter: { execute: async () => {
      calls++;
      return { reply: '已收到。', nativeSessionRef: 'synthetic', delivery: null };
    } },
  });
  const saveTask = repository.saveTask.bind(repository);
  t.mock.method(repository, 'saveTask', (task) => {
    if (task.state === 'running') throw new Error('模拟写入失败');
    return saveTask(task);
  });
  const response = await start('discuss');
  assert.equal(response.statusCode, 503);
  assert.equal(repository.listTasks(id)[0].state, 'failed');
  assert.equal(calls, 0);
  assert.equal(tasks.runs.size, 0);
  assert.equal(tasks.activeProjectTasks.size, 0);
});

test('批量任务持久化后释放输入和结果，最近终态可等待，较早的任务仍可从数据库查询', async (t) => {
  let calls = 0;
  const { start, done, send, tasks } = await setup(t, {
    adapter: { execute: async () => ({ reply: ++calls === 1 ? '甲'.repeat(50_000) : '已收到。',
      nativeSessionRef: 'synthetic', delivery: null }) },
  });
  const completed = [];
  for (let index = 0; index < 65; index++) {
    const task = await done(await start('discuss', 'batch-' + index));
    assert.equal(task.state, 'succeeded');
    completed.push(task.taskId);
  }
  assert.equal(tasks.runs.size, 0);
  assert.equal(tasks.activeProjectTasks.size, 0);
  assert.equal((await tasks.wait(completed.at(-1))).state, 'succeeded');
  assert.equal(tasks.getResult(completed.at(-1)), null);
  assert.throws(() => tasks.get(completed[0]), { code: 'VALIDATION_FAILED' });
  const history = await send('GET', '/api/v1/tasks/' + completed[0]);
  assert.equal(history.json().data.result.reply.length, 50_000);
});

test('新问题有自己的五次修复机会，第五次仍失败时交接候选且保留已发布版本', async (t) => {
  let calls = 0;
  let resumed = false;
  const { id, request, done, seedSource, repository, send, readTrace, setScopedDelivery } = await setup(t, {
    scoped: true,
    systemGenerationCheck: async () => {
      calls += 1;
      if (resumed && calls === 11) return [];
      return calls <= 3
        ? [{ rule: 'navigation', page: '', element: 'menu', reason: '站内链接未接入组件。' }]
        : [{ rule: 'pagination', page: 'detail', element: 'material-list', check: 'missing-pagination',
          reason: '物资表缺少分页。第 ' + calls + ' 次检查。' }];
    },
  });
  const oldSource = await seedSource();
  const oldPath = repository.getArtifactPath(id, oldSource).path;
  const oldBytes = await readFile(oldPath);
  const initial = await request('GET', '/scope');
  const confirmed = await request('PUT', '/scope', { confirm: true,
    items: [{ text: '查看结果', system: '查询页', demonstration: '打开结果', outcome: '显示测试值' }] },
  { 'if-match': initial.headers.etag });
  const { editToken, items: [{ id: requirementId }] } = confirmed.json().data;
  const draft = makePlan(id);
  draft.source = { ...draft.source, kind: 'generated', adapterId: 'generated-local-node' };
  draft.features[0].requirementId = requirementId;
  await setScopedDelivery(draft, { [requirementId]: 'result' });
  const result = await done(await request('POST', '/messages', { purpose: 'system', requestId: 'system', text: '生成', scopeToken: editToken }));
  assert.equal(result.state, 'failed');
  assert.equal(result.error.code, 'GENERATION_CHECK_FAILED');
  assert.match(result.error.message, /material-list.*5/);
  assert.equal(calls, 9);
  const candidateId = result.result.generationHandoff.candidateArtifactId;
  const handoff = JSON.parse(await readFile(repository.getArtifactPath(id, candidateId).path, 'utf8'));
  assert.equal(result.phase, 'generation_handoff');
  assert.equal(handoff.issues[0].attempts, 5);
  assert.ok(handoff.candidate.project.body);
  const download = await send('GET', `/api/v1/artifacts/${candidateId}/content?projectId=${id}&download=1`);
  assert.equal(download.statusCode, 200);
  assert.match(download.headers['content-disposition'], /attachment/);
  assert.deepEqual(download.json(), handoff);
  const project = (await send('GET', `/api/v1/projects/${id}`)).json().data;
  assert.equal(project.generationHandoff.candidateArtifactId, candidateId);
  assert.equal(repository.getProject(id).currentSourceId, oldSource);
  assert.deepEqual(await readFile(oldPath), oldBytes);
  resumed = true;
  const resume = { purpose: 'system', requestId: 'resume', text: '继续修复', scopeToken: editToken,
    generationHandoffTaskId: result.taskId };
  const stale = await send('POST', `/api/v1/projects/${id}/messages`, { ...resume, generationHandoffTaskId: 't-missing' });
  assert.equal(stale.statusCode, 409);
  const accepted = await send('POST', `/api/v1/projects/${id}/messages`, resume);
  assert.equal(accepted.statusCode, 202, accepted.body);
  const completed = await done(accepted);
  assert.equal(completed.state, 'succeeded');
  assert.equal(calls, 11);
  const lastPrompt = (await readTrace()).filter((entry) => entry.method === 'turn/start').at(-1).params.input[0].text;
  assert.ok(lastPrompt.includes(JSON.stringify(handoff.candidate)));
  assert.match(lastPrompt, /material-list/);
  assert.equal((await send('GET', `/api/v1/projects/${id}`)).json().data.generationHandoff, null);
});

test('没有读取当前源码的修订被拒绝，旧源码仍可下载', async (t) => {
  const { id, start, done, seedSource, repository } = await setup(t, { mode: 'missing-source' });
  const oldSource = await seedSource();
  const oldPath = repository.getArtifactPath(id, oldSource).path;
  const oldBytes = await readFile(oldPath);
  const result = await done(await start('discuss'));
  assert.equal(result.state, 'failed');
  assert.equal(result.error.code, 'SOURCE_CHECK_FAILED');
  assert.match(result.error.message, /修改已有系统前未成功读取当前源码/);
  assert.equal(repository.getProject(id).currentSourceId, oldSource);
  assert.deepEqual(await readFile(oldPath), oldBytes);
});

test('同一个对话可直接生成首版并根据反馈替换，两个版本均无需制作条款', async (t) => {
  const { id, request, done, repository, readTrace } = await setup(t);
  const first = await request('POST', '/messages', { requestId: 'chat-first', purpose: 'discuss', text: '做一个合成查询页面。' });
  const initial = await done(first);
  assert.equal(initial.state, 'succeeded', JSON.stringify(initial.error));
  assert.ok(initial.result.sourceArtifactId);
  const conversationId = first.json().data.conversationId;
  const feedback = { requestId: 'chat-adjust', purpose: 'discuss', conversationId, text: '在列表上方加筛选。' };
  const revision = await request('POST', '/messages', feedback);
  const updated = await done(revision);
  assert.equal(updated.state, 'succeeded', JSON.stringify(updated.error));
  assert.ok(updated.result.sourceArtifactId);
  assert.notEqual(updated.result.sourceArtifactId, initial.result.sourceArtifactId);
  assert.equal(repository.getProject(id).currentSourceId, updated.result.sourceArtifactId);
  assert.ok(repository.getArtifactPath(id, initial.result.sourceArtifactId));
  assert.deepEqual(repository.listRequirements(id), []);
  const context = (await readTrace()).filter(({ event }) => event === 'context').at(-1);
  assert.equal(context.fileIndex[0].artifactId, initial.result.sourceArtifactId);
  assert.deepEqual(context.messages.map(({ text }) => text),
    ['做一个合成查询页面。', '已按本轮需求更新系统。', '在列表上方加筛选。']);
  assert.equal((await request('POST', '/messages', feedback)).json().data.taskId, updated.taskId);
  const settings = await request('GET', '/settings');
  assert.equal((await request('PUT', '/settings', { values: { tts: { voice: 'zh-CN-XiaoxiaoNeural' } } },
    { 'if-match': settings.headers.etag })).statusCode, 200);
  const currentPlan = await request('GET', '/plan');
  const draft = makePlan(id);
  draft.source = { ...draft.source, kind: 'generated', adapterId: 'generated-local-node' };
  draft.data.resetStrategy = 'seed';
  assert.equal((await request('PUT', '/plan', { draft }, { 'if-match': currentPlan.headers.etag })).statusCode, 200);
  const script = await done(await request('POST', '/scripts', { requestId: 'chat-script' }));
  assert.equal(script.state, 'succeeded', JSON.stringify(script.error));
  assert.equal(repository.getArtifact(script.result.artifactId).metadata.sourceArtifactId, updated.result.sourceArtifactId);
});

test('同一个对话也可只回答问题，保留当前源码', async (t) => {
  const { id, request, done, seedSource, repository } = await setup(t, { output: null });
  const old = await seedSource();
  const question = await done(await request('POST', '/messages', {
    requestId: 'chat-question', purpose: 'discuss', text: '当前列表能查询吗？',
  }));
  assert.equal(question.state, 'succeeded');
  assert.equal(question.result.reply, '当前列表可查询。');
  assert.equal(question.result.delivery, null);
  assert.equal(repository.getProject(id).currentSourceId, old);
});

test('启用需求表的项目必须确认当前表格后才能发起系统生成', async (t) => {
  const { send } = await setup(t);
  const created = await send('POST', '/api/v1/projects', { title: '确认表测试', brief: '查询结果', scopeReview: true });
  const base = '/api/v1/projects/' + created.json().data.id;
  const system = (requestId, scopeToken) => send('POST', base + '/messages', {
    requestId, purpose: 'system', text: '生成合成系统', scopeToken,
  });
  assert.equal((await system('scope-before')).json().error?.code, 'SCOPE_UNCONFIRMED');
  const initial = await send('GET', base + '/scope');
  const items = [{ text: '查看结果', system: '查询页', demonstration: '打开结果', outcome: '显示测试值' }];
  const saved = await send('PUT', base + '/scope', { items, confirm: true }, { 'if-match': initial.headers.etag });
  assert.equal(saved.statusCode, 200, saved.body);
  const confirmed = saved.json().data;
  assert.equal(confirmed.confirmed, true);
  assert.ok(confirmed.items[0].id);
  const edited = await send('PUT', base + '/scope', { items: [{ ...confirmed.items[0], outcome: '显示新结果' }] },
    { 'if-match': saved.headers.etag });
  assert.equal(edited.statusCode, 200, edited.body);
  assert.equal(edited.json().data.confirmed, false);
  assert.equal((await system('scope-after', confirmed.editToken)).json().error?.code, 'SCOPE_UNCONFIRMED');
});

test('文字分析、确认、同轮方案交付及脚本覆盖校验相互衔接', async (t) => {
  const { id, request, start, done, setScopedDelivery, repository } = await setup(t, { scoped: true, mode: 'missing-receipt' });
  const analysis = await done(await start('requirements'));
  assert.equal(analysis.state, 'succeeded', JSON.stringify(analysis.error));
  const initial = await request('GET', '/scope');
  const proposed = initial.json().data;
  assert.equal(proposed.items[0].system, '查询页');
  assert.equal(proposed.items[0].origin, 'analysis');
  const question = await request('PUT', '/scope', { items: [{ ...proposed.items[0], question: '如何判定结果？' }], confirm: true },
    { 'if-match': initial.headers.etag });
  assert.equal(question.json().error.code, 'SCOPE_INCOMPLETE');
  const checked = await request('PUT', '/scope', { items: proposed.items, confirm: true }, { 'if-match': initial.headers.etag });
  const { editToken, items: [{ id: requirementId }] } = checked.json().data;
  const rejected = await done(await start('discuss', 'scope-discuss'));
  assert.equal(rejected.error.code, 'SCOPE_UNCONFIRMED');
  assert.equal(repository.getProject(id).currentSourceId, null);
  const draft = makePlan(id);
  draft.source = { ...draft.source, kind: 'generated', adapterId: 'generated-local-node' };
  draft.data.resetStrategy = 'seed';
  draft.features[0].requirementId = requirementId;
  await setScopedDelivery(draft, { [requirementId]: 'result' });
  const first = await done(await request('POST', '/messages', { purpose: 'system', requestId: 'scope-build', text: '生成', scopeToken: editToken }));
  assert.equal(first.state, 'succeeded', JSON.stringify(first.error));
  assert.equal((await request('GET', '/scope')).json().data.previewTargets[requirementId], 'result');
  const preview = await request('POST', '/preview', {});
  assert.equal(preview.statusCode, 200, preview.body);
  const page = await fetch(preview.json().data.previewUrl + '/demo', { headers: { 'sec-fetch-dest': 'iframe' } });
  assert.equal(page.status, 200);
  assert.match(await page.text(), /id="result">测试值/);
  const initialPlan = await request('GET', '/plan');
  assert.deepEqual(initialPlan.json().data.draft, {});
  assert.deepEqual(initialPlan.json().data.proposal, draft);
  assert.deepEqual(initialPlan.json().data.issues, []);
  assert.equal((await request('POST', '/scripts', { requestId: 'unsaved-proposal' })).statusCode, 422);
  const unlinked = structuredClone(draft);
  delete unlinked.features[0].requirementId;
  const stored = await request('PUT', '/plan', { draft: unlinked }, { 'if-match': initialPlan.headers.etag });
  assert.ok(stored.json().data.issues.some((issue) => issue.code === 'SCOPE_RESULT_MISSING'));
  assert.equal((await request('POST', '/scripts', { requestId: 'missing-scope' })).json().error.field, '/scope/' + requirementId);
  const saved = await request('PUT', '/plan', { draft }, { 'if-match': stored.headers.etag });
  assert.deepEqual(saved.json().data.issues, []);
  const script = await done(await request('POST', '/scripts', { requestId: 'scope-script' }));
  assert.equal(script.state, 'succeeded', JSON.stringify(script.error));
  const currentScope = await request('GET', '/scope');
  const scopeItems = currentScope.json().data.items;
  const changedScope = await request('PUT', '/scope', { items: [{ ...scopeItems[0], outcome: '更新预期结果' }] },
    { 'if-match': currentScope.headers.etag });
  assert.equal(changedScope.json().data.confirmed, false);
  assert.ok((await request('GET', '/plan')).json().data.issues.some(({ code }) => code === 'SCOPE_SOURCE_STALE'));
  const restoredScope = await request('PUT', '/scope', { items: scopeItems, confirm: true }, { 'if-match': changedScope.headers.etag });
  assert.equal(restoredScope.json().data.editToken, editToken);
  const revision = structuredClone(draft);
  revision.narration[0].text = '新提案不会覆盖已存讲解。';
  await setScopedDelivery(revision, { [requirementId]: 'result' });
  const second = await done(await request('POST', '/messages', { purpose: 'system', requestId: 'scope-rebuild', text: '更新', scopeToken: editToken }));
  assert.equal(second.state, 'succeeded', JSON.stringify(second.error));
  const after = (await request('GET', '/plan')).json().data;
  assert.equal(after.state, 'needs_update');
  assert.deepEqual(after.draft, draft);
  assert.deepEqual(after.proposal, revision);
});

test('同一项目对话答疑及修改，修改绑定已发布范围，失败时保留当前版本', async (t) => {
  let failCheck = false;
  let checks = 0;
  let pauseCheck = false;
  const checking = Promise.withResolvers();
  const { id, request, send, done, setScopedDelivery, repository, readTrace } = await setup(t, { scoped: true,
    systemGenerationCheck: async (_project, signal) => {
      checks += 1;
      if (pauseCheck) {
        checking.resolve();
        await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
      }
      return failCheck ? [{ rule: 'filters', page: 'workspace', element: 'search', reason: '按钮未对齐' }] : [];
    } });
  const initial = await request('GET', '/scope');
  const confirmed = await request('PUT', '/scope', { confirm: true,
    items: [{ text: '查看结果', system: '查询页', demonstration: '打开结果', outcome: '显示测试值' }] },
  { 'if-match': initial.headers.etag });
  const { editToken, items: [{ id: requirementId }] } = confirmed.json().data;
  const draft = makePlan(id);
  draft.source = { ...draft.source, kind: 'generated', adapterId: 'generated-local-node' };
  draft.data.resetStrategy = 'seed';
  draft.features[0].requirementId = requirementId;
  const question = '为什么没对齐';
  const feedback = '请把查询按钮对齐';
  const followUp = '就按刚才说的改';
  const outOfScope = '新增审批业务';
  await setScopedDelivery(draft, { [requirementId]: 'result' }, {
    [question]: { reply: '查询按钮可以和输入框底部对齐。', project: null },
    [feedback]: { reply: '已对齐查询按钮。', project: generated },
    [followUp]: { reply: '已按刚才的意见修改。', project: generated },
    [outOfScope]: { reply: '请先在需求表确认新增审批业务。', project: null },
  });
  const start = (purpose, requestId, text, details = {}) => request('POST', '/messages', { purpose, requestId, text, ...details });
  const first = await done(await start('system', 'build', '生成', { scopeToken: editToken }));
  assert.equal(first.state, 'succeeded', JSON.stringify(first.error));
  const details = { conversationId: first.conversationId };
  const source = () => repository.getProject(id).currentSourceId;
  const original = source();
  for (const [key, text] of [['question', question], ['out-of-scope', outOfScope]]) {
    assert.equal((await done(await start('discuss', key, text, details))).state, 'succeeded');
    assert.equal(source(), original);
  }
  assert.equal(checks, 1);
  for (const [key, text] of [['edit', feedback], ['follow-up', followUp]]) {
    const before = source();
    const task = await done(await start('discuss', key, text, details));
    assert.equal(task.state, 'succeeded', JSON.stringify(task.error));
    assert.notEqual(source(), before);
    assert.equal(task.result.sourceArtifactId, source());
    assert.deepEqual(task.result.planIssues, []);
    assert.equal((await request('GET', '/scope')).json().data.publishedToken, editToken);
  }
  assert.equal(checks, 3);
  assert.ok((await readTrace()).some((entry) => entry.purpose === 'discuss' &&
    entry.messages?.at(-1)?.text === followUp && entry.messages.some((message) => message.text === feedback)));
  const updated = source();
  failCheck = true;
  const failed = await done(await start('discuss', 'failed', feedback, details));
  assert.equal(failed.error.code, 'GENERATION_CHECK_FAILED');
  assert.equal(source(), updated);
  pauseCheck = true;
  const pending = await start('discuss', 'cancel', feedback, details);
  assert.equal(pending.statusCode, 202, pending.body);
  await checking.promise;
  assert.equal((await send('POST', '/api/v1/tasks/' + pending.json().data.taskId + '/cancel', {})).statusCode, 202);
  assert.equal((await done(pending)).state, 'cancelled');
  assert.equal(source(), updated);
  pauseCheck = false;
  const scope = await request('GET', '/scope');
  assert.deepEqual(scope.json().data.items, confirmed.json().data.items);
  assert.equal(scope.json().data.editToken, editToken);
  await request('PUT', '/scope', { confirm: true, items: [{ ...scope.json().data.items[0], outcome: '显示新值' }] },
    { 'if-match': scope.headers.etag });
  const stale = await done(await start('discuss', 'stale', feedback, details));
  assert.equal(stale.error.code, 'SCOPE_UNCONFIRMED');
  const staleReply = await done(await start('discuss', 'stale-question', question, details));
  assert.equal(staleReply.state, 'succeeded');
  assert.equal(source(), updated);
});

test('统一发送在同一对话整理需求，实际变化才取消确认，拒绝越权或混合交付', async (t) => {
  const { request, done, setScopedDelivery, repository, readTrace, id } = await setup(t, { scoped: true });
  const readScope = async () => (await request('GET', '/scope')).json().data;
  const before = await request('GET', '/scope');
  const row = { text: '查询记录', system: '支持查询', demonstration: '点击查询', outcome: '显示记录' };
  const confirmed = (await request('PUT', '/scope', { confirm: true, items: [row, { ...row, text: '已排除条目', excluded: true }] },
    { 'if-match': before.headers.etag })).json().data;
  const same = { ...row, id: confirmed.items[0].id, question: '', recommendation: '', sourceRef: null };
  const added = { ...same, id: null, text: '填写驳回原因', system: '驳回时填写原因' };
  const reply = '已整理本轮反馈。';
  await setScopedDelivery({}, {}, {
    '保持原范围': { reply, project: null, items: [same] },
    '新增并生成': { reply, project: null, items: [added] },
    '错误编号': { reply, project: null, items: [{ ...added, id: 'r-unknown' }] },
    '重复编号': { reply, project: null, items: [same, same] },
    '排除项编号': { reply, project: null, items: [{ ...same, id: confirmed.items[1].id }] },
    '混合结果': { reply, project: generated, items: [added] },
  });
  let conversationId;
  let requestNumber = 0;
  const send = async (message) => {
    const task = await done(await request('POST', '/messages', { purpose: 'discuss', requestId: 'chat-' + ++requestNumber, text: message, conversationId }));
    conversationId ??= task.conversationId;
    assert.equal(task.conversationId, conversationId);
    return task;
  };
  const unchanged = await send('保持原范围');
  assert.equal(unchanged.state, 'succeeded');
  assert.equal(unchanged.result.scopeChanged, undefined);
  assert.deepEqual(await readScope(), confirmed);
  for (const message of ['错误编号', '重复编号', '排除项编号', '混合结果']) {
    assert.equal((await send(message)).error?.code, 'OUTPUT_INVALID');
    assert.deepEqual(await readScope(), confirmed);
  }
  const updated = await send('新增并生成');
  assert.equal(updated.state, 'succeeded', JSON.stringify(updated.error));
  assert.equal(repository.listEvents(updated.taskId).find(({ type }) => type === 'task.succeeded').payload.scopeChanged, true);
  const scope = await readScope();
  assert.equal(scope.confirmed, false);
  assert.deepEqual(scope.items.slice(0, 2), confirmed.items);
  assert.equal(scope.items[2].text, added.text);
  assert.equal(repository.getProject(id).currentSourceId, null);
  const trace = await readTrace();
  const schema = trace.find(({ event }) => event === 'turn-start-request').outputSchema;
  assert.ok(schema.required.includes('items'));
  assert.deepEqual(schema.properties.items.type, ['array', 'null']);
  assert.deepEqual(schema.properties.items.items.properties.id.type, ['string', 'null']);
  assert.ok(trace.some((entry) => entry.event === 'context' && entry.purpose === 'discuss' &&
    entry.requirements.some(({ id }) => id === same.id)));
});

test('核对方案仍有动态目标问题时，刷新后仍能读取原编号草稿及完整问题', async (t) => {
  const { id, request, start, done, seedSource, setPlan, readTrace } = await setup(t);
  await seedSource();
  const draft = makePlan(id);
  draft.elements[0].availableWhen = '查询后出现';
  draft.steps[0].actions = [{ op: 'click', target: 'result' }, { op: 'click', target: 'result' }];
  setPlan(draft);
  const reviewed = await done(await start('plan', 'review-dynamic'));
  assert.equal(reviewed.state, 'succeeded', JSON.stringify(reviewed.error));
  const response = (await request('GET', '/plan')).json().data;
  assert.deepEqual(response.draft, {});
  assert.deepEqual(response.reviewedProposal.draft, draft);
  assert.deepEqual(response.reviewedProposal.issues.map(({ path }) => path), ['/steps/0/actions/0/target', '/steps/0/actions/1/target']);
  const turns = (await readTrace()).filter(({ event }) => event === 'turn-start-request');
  assert.equal(turns.length, 2);
  assert.ok(turns[0].threadId);
  assert.equal(turns[0].threadId, turns[1].threadId);
});

test('旧条款接口保留提案、编辑令牌和方案失效规则', async (t) => {
  const { request, send, start, save, done, seedSource, id } = await setup(t);
  const boundary = 'studio-system-test';
  const upload = await request('POST', '/attachments', Buffer.from(
    '--' + boundary + '\r\nContent-Disposition: form-data; name="file"; filename="scope.txt"\r\n' +
    'Content-Type: text/plain\r\n\r\n核对测试值\r\n--' + boundary + '--\r\n'),
  { 'content-type': 'multipart/form-data; boundary=' + boundary });
  assert.equal(upload.statusCode, 201, upload.body);
  await waitForTask(send, upload.json().data.taskId);
  const proposal = await done(await start('requirements'));
  assert.equal(proposal.result.delivery.items[0].confirmed, false);
  const proposedScope = (await request('GET', '/requirements')).json().data;
  assert.deepEqual(proposedScope.items, []);
  assert.equal(proposedScope.proposal[0].confirmed, false);
  const [first, second] = await save([{ ...item, confirmed: true }, { ...item, text: '对照测试记录', sortOrder: 1, confirmed: false }]);
  await save([first, { ...second, confirmed: true }]);
  const old = await seedSource();
  const plan = await request('GET', '/plan');
  await request('PUT', '/plan', { draft: makePlan(id) }, { 'if-match': plan.headers.etag });
  const [changed, unchanged] = await save([{ ...first, outcome: '显示更新后的测试值' }, { ...second, confirmed: true }]);
  assert.equal(changed.confirmed, false);
  assert.equal(unchanged.confirmed, true);
  assert.equal((await request('GET', '/plan')).json().data.state, 'needs_update');
  const stalePlan = await request('GET', '/plan');
  await request('PUT', '/plan', { draft: makePlan(id) }, { 'if-match': stalePlan.headers.etag });
  const settings = await request('GET', '/settings');
  assert.equal((await request('PUT', '/settings', { values: { tts: { voice: 'zh-CN-XiaoxiaoNeural' } } },
    { 'if-match': settings.headers.etag })).statusCode, 200);
  assert.equal((await request('POST', '/scripts', { requestId: 'scope-changed' })).json().error.code, 'PLAN_STALE');
  assert.equal((await request('GET', '')).json().data.currentSourceId, old);
  const scope = await request('GET', '/requirements');
  await request('PATCH', '', { brief: '已修改的测试范围' });
  assert.equal((await request('PUT', '/requirements', { items: [changed, unchanged] },
    { 'if-match': scope.headers.etag })).statusCode, 409);
  assert.ok((await request('GET', '/requirements')).json().data.items.every((entry) => !entry.confirmed));
});

test('成功发布替换当前源码，旧脚本失效，新源码可生成方案和脚本', async (t) => {
  const { id, request, send, start, save, done, seedSource, repository, setPlan, readTrace } = await setup(t);
  const [confirmed] = await save([{ ...item, confirmed: true }]);
  const old = await seedSource();
  const settings = await request('GET', '/settings');
  assert.equal((await request('PUT', '/settings', { values: { tts: { voice: 'zh-CN-XiaoxiaoNeural' } } },
    { 'if-match': settings.headers.etag })).statusCode, 200);
  const savePlan = async (draft) => {
    const before = await request('GET', '/plan');
    assert.equal((await request('PUT', '/plan', { draft }, { 'if-match': before.headers.etag })).statusCode, 200);
  };
  await savePlan(makePlan(id));
  const previous = await done(await request('POST', '/scripts', { requestId: 'previous-script' }));
  assert.equal(previous.state, 'succeeded');
  const draft = makePlan(id);
  draft.source = { ...draft.source, kind: 'generated', adapterId: 'generated-local-node' };
  draft.features[0].requirementId = confirmed.id;
  draft.data.resetStrategy = 'seed';
  setPlan(draft);
  const task = await done(await start());
  assert.equal(task.state, 'succeeded', JSON.stringify(task.error));
  assert.deepEqual((await readTrace()).find((event) => event.event === 'context' && event.purpose === 'system').requirements,
    [{ id: confirmed.id, text: item.text, outcome: item.outcome, sourceRef: null }]);
  const sourceId = task.result.sourceArtifactId;
  assert.ok(sourceId);
  assert.notEqual(sourceId, old);
  assert.equal((await request('GET', '')).json().data.currentSourceId, sourceId);
  assert.equal(repository.listEvents(task.taskId).at(-1).payload.sourceArtifactId, sourceId);
  assert.equal((await request('GET', '/plan')).json().data.state, 'needs_update');
  assert.equal((await request('GET', '/artifacts?kind=script')).json().data[0].stale, true);
  const archive = unzipSync((await send('GET', '/api/v1/artifacts/' + sourceId + '/content?projectId=' + id + '&download=1')).rawPayload);
  assert.equal(strFromU8(archive['server.mjs']), await readFile(join(root, 'template/generated-server.mjs'), 'utf8'));
  assert.equal(strFromU8(archive['app.js']), generated.script);
  assert.equal(JSON.parse(strFromU8(archive['manifest.json'])).studioUi, 1);
  assert.match(strFromU8(archive['demo-ui.js']), /createPagination/);
  assert.match(strFromU8(archive['demo-ui.css']), /studio-pagination/);
  assert.deepEqual(JSON.parse(strFromU8(archive['seed/state.json'])), { items: [] });
  assert.ok(archive['启动演示.cmd']);
  const proposal = await done(await start('plan'));
  assert.equal(proposal.state, 'succeeded', JSON.stringify(proposal.error));
  await savePlan(proposal.result.delivery.draft);
  const script = await done(await request('POST', '/scripts', { requestId: 'new-script' }));
  assert.equal(script.state, 'succeeded', JSON.stringify(script.error));
  assert.equal(repository.getArtifact(script.result.artifactId).metadata.sourceArtifactId, sourceId);
});

test('对话发布新源码后主动回收旧预览，无需再次点击打开', async (t) => {
  const { start, done, request, close } = await setup(t);
  assert.equal((await done(await start('discuss', 'first-preview-source'))).state, 'succeeded');
  const first = await request('POST', '/preview', {});
  assert.equal(first.statusCode, 200, first.body);
  const oldUrl = first.json().data.previewUrl;
  assert.equal((await fetch(oldUrl + '/api/health')).status, 200);
  assert.equal((await done(await start('discuss', 'second-preview-source'))).state, 'succeeded');
  await assert.rejects(fetch(oldUrl));
  const second = await request('POST', '/preview', {});
  assert.equal(second.statusCode, 200, second.body);
  const currentUrl = second.json().data.previewUrl;
  await close();
  await assert.rejects(fetch(currentUrl));
});

test('当前 ZIP 缺失时仍可通过对话重新生成', async (t) => {
  const { id, start, done, seedSource, repository, readTrace } = await setup(t);
  const old = await seedSource();
  await rm(repository.getArtifactPath(id, old).path);
  const task = await done(await start('discuss'));
  assert.equal(task.state, 'succeeded', JSON.stringify(task.error));
  assert.deepEqual((await readTrace()).find(({ event }) => event === 'context').fileIndex, []);
  assert.notEqual(repository.getProject(id).currentSourceId, old);
});

for (const [name, options, code] of [
  ['校验失败', { output: { ...generated, script: 'const =' } }, 'OUTPUT_INVALID'],
  ['缺少系统交付', { output: null }, 'OUTPUT_INVALID'],
  ['构建失败', { systemSourceBuilder: async () => { throw new Error('合成构建失败'); } }, 'OUTPUT_INVALID'],
  ['发布失败', { denyPublication: true }, 'OUTPUT_INVALID'],
  ['取消', { mode: 'cancel-race' }, 'TASK_CANCELLED'],
]) {
  test(name + '保留当前源码指针', async (t) => {
    const { request, send, start, done, seedSource, repository, readTrace, tasks } = await setup(t, options);
    const old = await seedSource();
    const accepted = await start(name === '缺少系统交付' ? 'system' : 'discuss');
    assert.equal(accepted.statusCode, 202, accepted.body);
    const taskId = accepted.json().data.taskId;
    if (code === 'TASK_CANCELLED') {
      for (let attempt = 0; attempt < 200; attempt++) {
        if ((await readTrace()).some((event) => event.event === 'turn-start-request')) break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.ok((await readTrace()).some((event) => event.event === 'turn-start-request'));
      assert.equal((await send('POST', '/api/v1/tasks/' + taskId + '/cancel', {})).statusCode, 202);
    }
    const task = await done(accepted);
    assert.equal(task.state, code === 'TASK_CANCELLED' ? 'cancelled' : 'failed');
    assert.equal(tasks.runs.size, 0);
    assert.equal(task.error.code, code);
    if (code === 'TASK_CANCELLED') {
      assert.ok((await readTrace()).some((event) => event.event === 'turn-completed' && event.status === 'completed'));
    }
    assert.equal((await request('GET', '')).json().data.currentSourceId, old);
    assert.ok(repository.getArtifactPath(task.projectId, old));
    assert.ok(repository.listEvents(taskId).every((entry) => entry.type !== 'task.succeeded'));
  });
}

test('重启后保留旧源码和人工确认，收尾中断构建的待发布文件', async (t) => {
  const { id, save, seedSource, repository, directory, close } = await setup(t);
  const confirmed = await save([{ ...item, confirmed: true }]);
  const old = await seedSource();
  const taskId = 't-interrupted-system';
  const task = runningTask(repository, id, taskId, 'ai');
  repository.saveTask({ ...task, purpose: 'discuss', phase: 'build_system' });
  const relativePath = 'source/a-interrupted-system.zip';
  repository.registerArtifact({ id: 'a-interrupted-system', projectId: id, taskId, relativePath,
    kind: 'source', mime: 'application/zip', state: 'pending', bytes: 0, createdAt: task.createdAt });
  await writeFile(repository.getNewArtifactPath(id, relativePath) + '.tmp', sourceZip());
  await close();
  const reopened = await createStudio({ dataRoot: directory });
  try {
    const call = (url) => injectHttp(reopened.app, { method: 'GET', url });
    const project = (await call('/api/v1/projects/' + id)).json().data;
    assert.equal(project.currentSourceId, old);
    assert.deepEqual(project.activeTasks, []);
    assert.deepEqual((await call('/api/v1/projects/' + id + '/requirements')).json().data.items, confirmed);
    assert.equal((await call('/api/v1/tasks/' + taskId)).json().data.state, 'interrupted');
    assert.equal(reopened.repository.getArtifact('a-interrupted-system').state, 'partial');
  } finally {
    await reopened.close();
  }
});

test('模型已返回后在源码构建阶段取消，任务停止且旧源码仍是当前源码', async (t) => {
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const { request, send, start, done, seedSource } = await setup(t, {
    async systemSourceBuilder(delivery) {
      started.resolve();
      await release.promise;
      return buildSystemSource(delivery);
    },
  });
  const old = await seedSource();
  const accepted = await start('discuss');
  assert.equal(accepted.statusCode, 202, accepted.body);
  const taskPath = '/api/v1/tasks/' + accepted.json().data.taskId;
  let timer;
  try {
    await Promise.race([started.promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('任务未进入构建阶段')), 2500);
    })]);
    assert.equal((await send('GET', taskPath)).json().data.phase, 'build_system');
    const scope = await request('GET', '/requirements');
    assert.equal((await request('PUT', '/requirements', { items: [] }, { 'if-match': scope.headers.etag })).json().error.code,
      'RESOURCE_BUSY');
    assert.equal((await send('POST', taskPath + '/cancel', {})).statusCode, 202);
  } finally {
    clearTimeout(timer);
    release.resolve();
  }
  assert.equal((await done(accepted)).state, 'cancelled');
  assert.equal((await request('GET', '')).json().data.currentSourceId, old);
  assert.deepEqual((await request('GET', '/artifacts?kind=source')).json().data.map(({ id }) => id), [old]);
});
