import assert from 'node:assert/strict';
import test from 'node:test';
import { createArtifactService } from '../dist-server/artifacts.js';
import { createOperationPlanService } from '../dist-server/operation-plans.js';
import { createProjectsService } from '../dist-server/services/projects.js';
import { fixture, makePlan, runningTask, sourceZip, waitForTask } from '../test-support/plan-fixture.mjs';

async function publish(repository, projectId, id) {
  const task = runningTask(repository, projectId, id);
  const artifact = await createArtifactService(repository).publishArtifact(task.id, {
    kind: 'source', extension: '.zip', mime: 'application/zip', bytes: sourceZip(),
    metadata: { sourceKind: 'imported', adapterId: 'synthetic' },
  });
  repository.saveTask({ ...task, state: 'succeeded' });
  return artifact.id;
}

function businessPlan(id) {
  const plan = makePlan(id);
  plan.source.adapterId = 'wrong-adapter';
  Object.assign(plan.steps[0], { title: '核对告警列表', operation: '打开告警列表', expectedResult: '显示现有告警' });
  plan.narration[0].subtitleText = '现有告警';
  return plan;
}

test('同一系统只确认一次，草稿改动持久化并与脚本绑定，新版保留人工内容', async (t) => {
  const { repository, id } = await fixture(t);
  const sourceId = await publish(repository, id, 't-operation-source-1');
  let turns = 0;
  const projects = { async requestOperationPlan(projectId, input) {
    turns++;
    input.assertCurrent(repository);
    input.apply(repository, businessPlan(projectId));
  } };
  const operations = createOperationPlanService(repository, projects);
  assert.equal(operations.get(id).draft, null);
  const confirmed = await operations.confirm(id, { sourceId, requestId: 'confirm' });
  assert.equal(confirmed.draft.sourceId, sourceId);
  assert.equal(confirmed.draft.body.source.adapterId, 'synthetic');
  assert.equal(turns, 1);
  assert.deepEqual(await operations.confirm(id, { sourceId, requestId: 'confirm-again' }), confirmed);
  assert.equal(turns, 1);
  const body = structuredClone(confirmed.draft.body);
  body.steps[0].operation = '打开告警列表并核对待处理项';
  body.narration[0].subtitleText = '待处理告警';
  const saved = operations.save(id, { editToken: confirmed.draft.editToken, body });
  assert.throws(() => operations.save(id, { editToken: confirmed.draft.editToken, body }), { code: 'EDIT_CONFLICT' });
  assert.equal(createOperationPlanService(repository, projects).draftForScript(id, saved.draft.editToken).body.steps[0].operation,
    '打开告警列表并核对待处理项');
  const nextSource = await publish(repository, id, 't-operation-source-2');
  assert.throws(() => operations.draftForScript(id, saved.draft.editToken), { code: 'PLAN_STALE' });
  const next = await operations.confirm(id, { sourceId: nextSource, requestId: 'confirm-new' });
  assert.equal(next.draft.body.narration[0].subtitleText, '待处理告警');
  assert.equal(next.draft.body.steps[0].operation, '打开告警列表并核对待处理项');
});

test('录制或渲染占用期间拒绝自动保存，结束后原编辑令牌仍可提交', async (t) => {
  const { repository, id, request } = await fixture(t);
  const sourceId = await publish(repository, id, 't-operation-source');
  const operations = createOperationPlanService(repository, {
    async requestOperationPlan(projectId, input) { input.apply(repository, businessPlan(projectId)); },
  });
  await operations.confirm(id, { sourceId, requestId: 'confirm' });
  const original = repository.getOperationDraft(id);
  const body = structuredClone(original.body);
  body.features[0].title = '编辑后的标题';
  const save = () => request('PUT', '/operation-plan', { editToken: original.editToken, body });
  for (const kind of ['record', 'render']) {
    const task = runningTask(repository, id, 't-' + kind, kind);
    for (const state of ['queued', 'running', 'waiting_input', 'cancelling']) {
      repository.saveTask({ ...task, state });
      const response = await save();
      assert.equal(response.statusCode, 409, kind + '/' + state);
      assert.equal(response.json().error.code, 'RESOURCE_BUSY');
      assert.deepEqual(repository.getOperationDraft(id), original);
    }
    repository.saveTask({ ...task, state: 'cancelled' });
  }
  const saved = await save();
  assert.equal(saved.statusCode, 200, saved.body);
  assert.notEqual(saved.json().data.draft.editToken, original.editToken);
  assert.equal(saved.json().data.draft.body.features[0].title, '编辑后的标题');
});

test('确认和反馈留在所选连接的项目主对话，独立方案会话不覆盖主线程', async (t) => {
  const plans = [];
  const { repository, id, request, send } = await fixture(t, async (input) => {
    if (input.purpose === 'discuss') return { reply: '讨论回复', nativeSessionRef: 'main-thread', delivery: null };
    plans.push(input);
    return { reply: '方案回复', nativeSessionRef: 'private-plan', delivery: { kind: 'plan', draft: businessPlan(id) } };
  });
  const sourceId = await publish(repository, id, 't-operation-source');
  async function submit(path, payload) {
    const response = await request('POST', path, payload);
    assert.equal(response.statusCode, 202, response.body);
    const { taskId } = response.json().data;
    const task = await waitForTask(send, taskId);
    assert.equal(task.state, 'succeeded', JSON.stringify(task.error));
    return repository.getTask(taskId).conversationId;
  }
  const messages = async () => (await request('GET', '/messages?recent=true')).json().data;
  const mainId = await submit('/messages', { purpose: 'discuss', requestId: 'first', text: '原讨论' });
  const select = (connectionId) => {
    const scope = 'new-project-connection';
    const { editToken } = repository.ensureSettings(scope);
    assert.ok(repository.compareAndSaveSettings({ scope, expectedEditToken: editToken, values: { connectionId },
      updatedAt: new Date().toISOString() }).saved);
  };
  repository.saveConnection({ ...repository.getConnection('codex-local'), id: 'other' });
  select('other');
  const otherId = await submit('/messages', { purpose: 'discuss', requestId: 'other', text: '另一连接的讨论' });
  select('codex-local');
  assert.equal(await submit('/operation-plan/confirm', { requestId: 'confirm', sourceId }), mainId);
  const { editToken } = repository.getOperationDraft(id);
  assert.equal(await submit('/operation-plan/feedback', {
    requestId: 'feedback', editToken, featureId: 'readback', instruction: '补充说明',
  }), mainId);
  assert.equal(repository.listConversations(id).length, 2);
  assert.equal(repository.getConversation(mainId).nativeSessionRef, 'main-thread');
  assert.equal(plans.length, 2);
  for (const input of plans) {
    assert.notEqual(input.conversationId, mainId);
    assert.equal(input.nativeSessionRef, null);
  }
  assert.notEqual(plans[0].conversationId, plans[1].conversationId);
  select('other');
  assert.equal((await messages()).conversationId, otherId);
  assert.equal((await messages()).items.length, 2);
  select('codex-local');
  const history = await messages();
  assert.equal(history.conversationId, mainId);
  assert.equal((await request('GET', '')).json().data.currentConversationId, mainId);
  assert.deepEqual(history.items.filter((item) => item.role === 'user').map((item) => item.text),
    ['原讨论', plans[0].context.messages.at(-1).text, '补充说明']);
  assert.deepEqual(history.items.filter((item) => item.role === 'assistant').map((item) => item.text),
    ['讨论回复', '方案回复', '方案回复']);
});

test('AI 修改只合并指定目的，保留其余目的和人工内容', async (t) => {
  const { repository, id } = await fixture(t);
  const sourceId = await publish(repository, id, 't-operation-source-1');
  const original = businessPlan(id);
  original.features.push({ ...original.features[0], id: 'second-purpose', title: '查询处理记录' });
  original.steps.push({ ...original.steps[0], id: 'second-step', featureId: 'second-purpose', operation: '打开处理记录' });
  const projects = { async requestOperationPlan(_projectId, input) {
    input.assertCurrent(repository);
    const next = structuredClone(original);
    if (input.featureId) {
      next.features[0].title = '核对紧急告警';
      next.features[1].title = '错误覆盖第二项';
    }
    input.apply(repository, next);
  } };
  const operations = createOperationPlanService(repository, projects);
  const { draft } = await operations.confirm(id, { sourceId, requestId: 'confirm' });
  const next = await operations.feedback(id, { editToken: draft.editToken, featureId: draft.body.features[0].id,
    instruction: '突出紧急告警', requestId: 'feedback' });
  assert.equal(next.draft.body.features[0].title, '核对紧急告警');
  assert.equal(next.draft.body.features[1].title, '查询处理记录');
  assert.equal(next.draft.changedFeatureId, draft.body.features[0].id);
  assert.notEqual(next.draft.editToken, draft.editToken);
});

test('重复确认复用运行中的任务，正常 AI 任务按锁定的源码交付草稿', async (t) => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const { repository, id, tasks, send } = await fixture(t, async (input) => {
    entered.resolve(input);
    await release.promise;
    return { reply: '已生成详细操作方案。', delivery: { kind: 'plan', draft: businessPlan(input.projectId) } };
  });
  const sourceId = await publish(repository, id, 't-operation-source-1');
  const projects = createProjectsService(repository, tasks);
  const operations = createOperationPlanService(repository, projects);
  try {
    const [first, second] = await Promise.all([
      operations.confirm(id, { sourceId, requestId: 'confirm' }),
      operations.confirm(id, { sourceId, requestId: 'confirm-concurrent' }),
    ]);
    assert.ok(first.taskId);
    assert.equal(first.taskId, second.taskId);
    assert.equal(operations.get(id).draft, null);
    const input = await entered.promise;
    assert.deepEqual(input.context.sourceBinding, { sourceId, kind: 'imported', adapterId: 'synthetic' });
    assert.equal(input.context.operationPlan.mode, 'confirm');
    release.resolve();
    assert.equal((await waitForTask(send, first.taskId)).state, 'succeeded');
    const draft = operations.get(id).draft;
    assert.ok(draft);
    assert.equal(draft.body.source.adapterId, 'synthetic');
    repository.saveScope(id, { items: [], confirmedToken: null });
    assert.throws(() => operations.draftForScript(id, draft.editToken), { code: 'PLAN_STALE' });
  } finally {
    release.resolve();
  }
});

test('方案交付前源码已更新时拒绝保存旧草稿', async (t) => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const { repository, id, tasks, send } = await fixture(t, async (input) => {
    entered.resolve();
    await release.promise;
    return { reply: '已生成详细操作方案。', delivery: { kind: 'plan', draft: businessPlan(input.projectId) } };
  });
  const sourceId = await publish(repository, id, 't-operation-source-1');
  const nextSourceId = await publish(repository, id, 't-operation-source-2');
  repository.updateProject({ ...repository.getProject(id), currentSourceId: sourceId });
  const operations = createOperationPlanService(repository, createProjectsService(repository, tasks));
  try {
    const { taskId } = await operations.confirm(id, { sourceId, requestId: 'confirm' });
    await entered.promise;
    // 用已存在的源码模拟发布前版本指针发生变化。
    repository.updateProject({ ...repository.getProject(id), currentSourceId: nextSourceId });
    release.resolve();
    assert.equal((await waitForTask(send, taskId)).state, 'failed');
    assert.equal(repository.getTask(taskId).error.code, 'PLAN_STALE');
    assert.equal(operations.get(id).draft, null);
  } finally {
    release.resolve();
  }
});

test('新版无法匹配的手工修改留在清单，业务人员确认前不准备用于录制的草稿', async (t) => {
  const { repository, id } = await fixture(t);
  const sourceId = await publish(repository, id, 't-operation-source-1');
  let replaced = false;
  const projects = { async requestOperationPlan(projectId, input) {
    const candidate = businessPlan(projectId);
    if (replaced) {
      candidate.steps[0].id = 'replaced-step';
      candidate.narration[0].stepId = 'replaced-step';
    }
    input.apply(repository, candidate);
  } };
  const operations = createOperationPlanService(repository, projects);
  const { draft } = await operations.confirm(id, { sourceId, requestId: 'confirm' });
  const body = structuredClone(draft.body);
  body.steps[0].operation = '手工编辑的步骤';
  operations.save(id, { editToken: draft.editToken, body });
  replaced = true;
  const signed = await operations.confirm(id, { sourceId: await publish(repository, id, 't-operation-source-2'), requestId: 'confirm-new' });
  assert.ok(signed.draft.body.steps.some((step) => step.operation === '手工编辑的步骤'));
  assert.ok(signed.draft.issues.some(({ code }) => code === 'OPERATION_REVIEW_NEEDED'));
  assert.throws(() => operations.draftForScript(id, signed.draft.editToken), { code: 'VALIDATION_FAILED' });
});
