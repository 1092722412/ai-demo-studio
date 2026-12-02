import assert from 'node:assert/strict';
import test from 'node:test';
import { strFromU8, unzipSync } from 'fflate';
import { createArtifactService } from '../dist-server/artifacts.js';
import { createScriptService } from '../dist-server/scripts.js';
import { fixture, makePlan, runningTask, sourceZip, waitForTask } from '../test-support/plan-fixture.mjs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

async function until(repository, taskId, matches) {
  for (let i = 0; i < 150; i++) {
    const task = repository.getTask(taskId);
    if (matches(task)) return task;
    if (task.endedAt) assert.fail(JSON.stringify(task.error));
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail('任务未进入预期阶段');
}

async function setup(t, rehearse, repair) {
  const { repository, id } = await fixture(t);
  const task = runningTask(repository, id, 't-source');
  const source = await createArtifactService(repository).publishArtifact(task.id, { kind: 'source', extension: '.zip',
    mime: 'application/zip', bytes: sourceZip(), metadata: { sourceKind: 'imported', adapterId: 'synthetic' } });
  repository.saveTask({ ...task, state: 'succeeded' });
  const body = makePlan(id);
  body.features.push({ ...body.features[0], id: 'followup', title: '核对后续结果' });
  body.elements.push({ id: 'followup-result', by: 'id', value: 'followup-result' });
  body.steps.push({ ...structuredClone(body.steps[0]), id: 'followup-step', featureId: 'followup',
    actions: [{ op: 'observe', target: 'followup-result' }], checks: [{ op: 'visible', target: 'followup-result', expected: true }] });
  const snapshot = { sourceId: source.id, editToken: 'draft-1', body };
  const scripts = createScriptService(repository, { draft: (_id, token) => {
    assert.equal(token, snapshot.editToken);
    return snapshot;
  }, rehearse, repair });
  t.after(() => scripts.close());
  const start = (requestId) => scripts.start(id, { requestId, operationPlanToken: snapshot.editToken });
  const awaiting = (taskId) => until(repository, taskId, (value) => value.state === 'waiting_input');
  const confirm = (waiting) => scripts.confirm(id, waiting.id, { confirmationId: waiting.waitingInput.confirmationId });
  const ended = (taskId) => until(repository, taskId, (value) => value.endedAt);
  return { scripts, repository, id, body, snapshot, start, awaiting, confirm, ended };
}

test('业务脚本等待桌面同意，修复单项后再次等待，通过后才发布分项和录制方案', async (t) => {
  const attempts = [];
  const ctx = await setup(t, async (_project, _task, input, _signal, onStep) => {
    attempts.push(input.plan);
    onStep('read');
    if (attempts.length === 1) return { ok: false, code: 'STEP_FAILED', message: '定位失败', stepId: 'read' };
    onStep('followup-step');
    return { ok: true };
  }, async (_id, { featureId, body }) => {
    assert.equal(featureId, 'readback');
    const fixed = structuredClone(body);
    fixed.elements[0].value = 'fixed-result';
    return fixed;
  });
  const { taskId } = await ctx.start('draft-script');
  const first = await ctx.awaiting(taskId);
  assert.equal(attempts.length, 0);
  assert.equal(ctx.repository.listArtifacts(ctx.id, 'script').length, 0);
  assert.equal((await ctx.start('draft-script')).taskId, taskId);
  await assert.rejects(async () => ctx.scripts.confirm(ctx.id, taskId, { confirmationId: 'obsolete' }), { code: 'EDIT_CONFLICT' });
  await ctx.confirm(first);
  const second = await ctx.awaiting(taskId);
  assert.equal(attempts.length, 1);
  assert.notEqual(second.waitingInput.confirmationId, first.waitingInput.confirmationId);
  await ctx.confirm(second);
  const done = await ctx.ended(taskId);
  assert.equal(done.state, 'succeeded', JSON.stringify(done.error));
  assert.equal(attempts[1].elements[0].value, 'fixed-result');
  assert.deepEqual(attempts[1].steps[1], attempts[0].steps[1]);
  const artifact = ctx.repository.getArtifactPath(ctx.id, done.result.artifactId);
  assert.equal(artifact.artifact.metadata.operationPlanToken, ctx.snapshot.editToken);
  const zip = unzipSync(await readFile(artifact.path));
  assert.equal(JSON.parse(strFromU8(zip['scenarios/readback.json'])).steps[0].id, 'read');
  assert.equal(JSON.parse(strFromU8(zip['scenarios/followup.json'])).steps[0].id, 'followup-step');
  assert.equal(ctx.repository.getPlan(ctx.id).state, 'ready');

  ctx.snapshot.editToken = 'draft-2';
  ctx.snapshot.body.steps[1].holdMs += 100;
  const next = await ctx.start('modified-script');
  await ctx.confirm(await ctx.awaiting(next.taskId));
  const after = await ctx.ended(next.taskId);
  assert.equal(after.state, 'succeeded', JSON.stringify(after.error));
  assert.equal(attempts[2].elements[0].value, 'fixed-result');
  assert.equal(attempts[2].steps[1].holdMs, ctx.snapshot.body.steps[1].holdMs);
});

test('取消待确认任务不会触发桌面，修复不得改写业务结果', async (t) => {
  let calls = 0;
  const ctx = await setup(t, async () => {
    calls++;
    return { ok: false, code: 'STEP_FAILED', message: '结果不符', stepId: 'read', checks: [{ actual: '实际值' }] };
  }, async (_id, { body }) => {
    const changed = structuredClone(body);
    changed.steps[0].checks[0].expected = '实际值';
    return changed;
  });
  let pending = await ctx.start('cancel-test');
  assert.equal(ctx.scripts.cancel(await ctx.awaiting(pending.taskId)), true);
  assert.equal((await ctx.ended(pending.taskId)).state, 'cancelled');
  assert.equal(calls, 0);

  pending = await ctx.start('failing-test');
  await ctx.confirm(await ctx.awaiting(pending.taskId));
  const failed = await ctx.ended(pending.taskId);
  assert.equal(failed.state, 'failed');
  assert.equal(failed.error.stepId, 'read');
  assert.equal(failed.error.featureId, 'readback');
  assert.deepEqual(failed.error.checks, [{ actual: '实际值' }]);
  assert.equal(calls, 1);
  assert.equal(ctx.repository.listArtifacts(ctx.id, 'script').length, 0);
});

test('第一轮修复没有改动时继续尝试，允许补齐失败步骤的动作并保留结果检查', async (t) => {
  let repairs = 0;
  let attempts = 0;
  const ctx = await setup(t, async (_project, _task, input) => {
    if (++attempts === 1) return { ok: false, code: 'STEP_FAILED', message: '没有查询结果', stepId: 'read' };
    assert.deepEqual(input.plan.steps[0].actions, [{ op: 'click', target: 'result' }]);
    assert.deepEqual(input.plan.steps[0].checks, ctx.body.steps[0].checks);
    assert.deepEqual(input.plan.steps[1], ctx.body.steps[1]);
    return { ok: true };
  }, async (_project, { body, instruction }) => {
    const candidate = structuredClone(body);
    if (++repairs === 2) {
      assert.match(instruction, /未提供有效改动/);
      candidate.steps[0].actions = [{ op: 'click', target: 'result' }];
    }
    return candidate;
  });
  const { taskId } = await ctx.start('repair-steps');
  await ctx.confirm(await ctx.awaiting(taskId));
  const waiting = await ctx.awaiting(taskId);
  assert.equal(repairs, 2);
  assert.equal(attempts, 1);
  await ctx.confirm(waiting);
  assert.equal((await ctx.ended(taskId)).state, 'succeeded');
});

test('操作方案 HTTP 流程编译手填步骤，发布受同意和当前版本限制', async (t) => {
  let spawned = 0;
  let ctx;
  const worker = fileURLToPath(new URL('../test-support/fake-desktop-worker.mjs', import.meta.url));
  const execute = async (input) => {
    const draft = input.context.operationPlan?.mode === 'prepare' ? structuredClone(input.context.currentPlan) : makePlan(input.projectId);
    if (input.context.operationPlan?.mode === 'prepare') {
      const step = draft.steps.find(({ id }) => id === 'read');
      step.actions = [{ op: 'observe', target: 'result' }];
      step.checks = [{ op: 'contains', target: 'result', expected: '测试值' }];
      draft.features[0].sourceRef = 'app.js#readback';
    } else {
      Object.assign(draft.steps[0], { title: '核对列表', operation: '打开列表', expectedResult: '显示测试值' });
      draft.source.adapterId = 'incorrect';
    }
    return { reply: '已准备操作方案。', delivery: { kind: 'plan', draft } };
  };
  ctx = await fixture(t, execute, {
    spawnSpec() { spawned++; return { command: process.execPath, args: [worker, 'success', join(ctx.root, 'rehearsal.log')] }; },
    resolveRehearsalTarget: async () => ({ url: 'http://127.0.0.1:12345/', workerPort: 12345, framePath: null, close() {} }),
  });
  const sourceTask = runningTask(ctx.repository, ctx.id, 't-http-source');
  const source = await createArtifactService(ctx.repository).publishArtifact(sourceTask.id, { kind: 'source', extension: '.zip',
    mime: 'application/zip', bytes: sourceZip(), metadata: { sourceKind: 'imported', adapterId: 'synthetic' } });
  ctx.repository.saveTask({ ...sourceTask, state: 'succeeded' });
  const confirmed = await ctx.request('POST', '/operation-plan/confirm', { sourceId: source.id, requestId: 'confirm-source' });
  assert.equal(confirmed.statusCode, 202, confirmed.body);
  assert.equal((await waitForTask(ctx.send, confirmed.json().data.taskId)).state, 'succeeded');
  const initial = (await ctx.request('GET', '/operation-plan')).json().data.draft;
  assert.equal(initial.body.source.adapterId, 'synthetic');
  const revision = structuredClone(initial.body);
  Object.assign(revision.steps[0], { operation: '查看列表中的测试值', actions: [], checks: [] });
  revision.features[0].sourceRef = '';
  const saved = await ctx.request('PUT', '/operation-plan', { editToken: initial.editToken, body: revision });
  assert.equal(saved.statusCode, 200, saved.body);
  const version = saved.json().data.draft.editToken;
  assert.equal((await ctx.request('POST', '/scripts', { requestId: 'legacy-bypass' })).json().error.code, 'PLAN_STALE');
  const accepted = await ctx.request('POST', '/scripts', { requestId: 'http-script', operationPlanToken: version });
  assert.equal(accepted.statusCode, 202, accepted.body);
  const { taskId } = accepted.json().data;
  await until(ctx.repository, taskId, (value) => value.state === 'waiting_input');
  assert.equal((await ctx.request('GET', '/operation-plan')).json().data.scriptTaskId, taskId);
  const consent = (await ctx.send('GET', `/api/v1/tasks/${taskId}`)).json().data;
  assert.ok(consent.waitingInput.confirmationId);
  assert.equal(spawned, 0);
  assert.equal((await ctx.request('POST', `/scripts/${taskId}/confirm`, consent.waitingInput)).statusCode, 202);
  const released = await waitForTask(ctx.send, taskId);
  assert.equal(released.state, 'succeeded', JSON.stringify(released.error));
  assert.equal(spawned, 1);
  assert.equal(ctx.repository.getPlan(ctx.id).body.steps[0].operation, '查看列表中的测试值');
  assert.equal(ctx.repository.getPlan(ctx.id).body.features[0].sourceRef, 'app.js#readback');

  revision.steps[0].operation = '确认新版描述';
  assert.equal((await ctx.request('PUT', '/operation-plan', { editToken: version, body: revision })).statusCode, 200);
  const listed = (await ctx.request('GET', '/artifacts?kind=script')).json().data;
  assert.equal(listed.find(({ id }) => id === released.result.artifactId).stale, true);
  const record = await ctx.request('POST', '/recordings', { requestId: 'stale-record', planToken: released.result.manifest.planToken,
    scriptArtifactId: released.result.artifactId });
  assert.equal(record.json().error.code, 'PLAN_STALE');
  assert.equal(spawned, 1);
});
