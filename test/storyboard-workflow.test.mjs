import assert from 'node:assert/strict';
import test from 'node:test';
import { demoBrief } from '../dist-server/ai/demo-brief.js';
import { fixture, waitForTask } from '../test-support/plan-fixture.mjs';

test('分镜反馈经消息入口局部保存，区分业务与节奏，拒绝过期及越界交付', async (t) => {
  const scene = { title: '更新示例标签', role: '经办人', template: 'detail',
    fields: [{ label: '标签', before: '待处理', after: '已完成' }], action: '确认', assumption: '', durationMs: 4000 };
  const item = { text: '查看标签', system: '详情', demonstration: '确认后查看标签', outcome: '已完成',
    question: '', recommendation: '', sourceRef: null, excluded: false };
  let delivery;
  const inputs = [];
  const { request, send } = await fixture(t, async (input) => {
    inputs.push(input);
    return { nativeSessionRef: 'thread', reply: '已更新。', delivery };
  });
  const read = async () => (await request('GET', '/scope')).json().data;
  const initial = await read();
  const saved = await request('PUT', '/scope', { items: [item, { ...item, text: '核对其他标签' }], confirm: true }, { 'if-match': initial.editToken });
  assert.equal(saved.statusCode, 200, saved.body);
  const scope = await read();
  const [target, other] = scope.items;
  const post = (requestId, row, text, token = row.sceneToken) => request('POST', '/messages', {
    purpose: 'requirements', text, requestId, storyboardFeedback: { itemId: row.id, token } });
  const finish = async (response) => {
    assert.equal(response.statusCode, 202, response.body);
    return waitForTask(send, response.json().data.taskId);
  };
  const stale = await post('stale', target, '生成本幕', 'stale');
  assert.equal(stale.statusCode, 409, stale.body);
  assert.equal(inputs.length, 0);
  delivery = { kind: 'storyboard', scene, requirement: null };
  const first = await finish(await post('first', target, '生成本幕'));
  assert.equal(first.state, 'succeeded', JSON.stringify(first.error));
  assert.deepEqual(inputs[0].context.storyboardFeedback, { itemId: target.id, scene: null });
  assert.equal((await post('first', target, '生成本幕')).json().data.taskId, first.taskId);
  const generated = await read();
  assert.deepEqual(generated.items[0].scene, scene);
  assert.deepEqual(generated.items[1], other);
  assert.equal(generated.confirmed, true);
  assert.equal(generated.editToken, scope.editToken);
  assert.equal(first.result.storyboardChanged, true);
  assert.notEqual(first.result.scopeChanged, true);
  delivery = { kind: 'storyboard', scene: { ...scene, durationMs: 6000 }, requirement: null };
  assert.equal((await finish(await post('pace', generated.items[0], '多停两秒'))).state, 'succeeded');
  const paced = await read();
  assert.equal(paced.confirmed, true);
  assert.equal(paced.items[0].scene.durationMs, 6000);
  assert.deepEqual(inputs.at(-1).context.storyboardFeedback.scene, scene);
  delivery = { kind: 'requirements', items: [{ ...other, outcome: '错误改动' }] };
  assert.equal((await finish(await post('wrong', paced.items[0], '修改本幕'))).state, 'failed');
  assert.deepEqual(await read(), paced);
  delivery = { kind: 'storyboard', scene, requirement: { ...item, id: target.id, outcome: '显示完成时间', confirmed: false } };
  const business = await finish(await post('rule', paced.items[0], '还要显示完成时间'));
  assert.equal(business.state, 'succeeded', JSON.stringify(business.error));
  assert.equal(business.result.scopeChanged, true);
  const revised = await read();
  assert.equal(revised.confirmed, false);
  assert.equal(revised.items[0].outcome, '显示完成时间');
  assert.deepEqual(revised.items[1], other);
});

test('需求分析自动保存分镜，正式任务使用已确认条目和关联动作', async (t) => {
  const scene = { title: '登记结果', role: '经办人', template: 'form',
    fields: [{ label: '状态', before: '', after: '已登记' }], action: '先确认，再看结果',
    assumption: '暂用示例账号', durationMs: 4500 };
  let deliveryInput;
  let briefing;
  const { id, request, send } = await fixture(t, async (input) => {
    if (input.purpose === 'system') {
      deliveryInput = input;
      briefing = await demoBrief({ ...input.context, purpose: input.purpose });
      return { reply: '合成验证。', nativeSessionRef: '', delivery: null };
    }
    if (input.context.storyboardFeedback) {
      return { reply: '样片暂用示例账号。', nativeSessionRef: 'synthetic-thread',
        delivery: { kind: 'storyboard', requirement: null, scene } };
    }
    return { reply: '已整理。', nativeSessionRef: 'synthetic-thread', delivery: { kind: 'requirements', items: [
      { text: '登记结果', system: '登记表单', demonstration: '确认登记', outcome: '显示已登记', scene,
        question: '', recommendation: '', sourceRef: null, confirmed: false },
    ] } };
  });
  const read = async () => (await request('GET', '/scope')).json().data;
  const save = (items, confirm, token) => request('PUT', '/scope', { items, confirm }, { 'if-match': token });
  assert.equal((await save([], false, (await read()).editToken)).statusCode, 200);
  const analyzed = await request('POST', '/messages', { purpose: 'requirements', requestId: 'analyze', text: '请起草样片' });
  assert.equal(analyzed.statusCode, 202, analyzed.body);
  assert.equal((await waitForTask(send, analyzed.json().data.taskId)).result.storyboardChanged, true);
  const scope = await read();
  assert.deepEqual(scope.items[0].scene, scene);
  const conversationId = analyzed.json().data.conversationId;
  const feedback = await request('POST', '/messages', { purpose: 'requirements', requestId: 'example',
    conversationId, text: '这幕暂用示例账号作为画面假设。',
    storyboardFeedback: { itemId: scope.items[0].id, token: scope.items[0].sceneToken } });
  assert.equal(feedback.statusCode, 202, feedback.body);
  assert.equal((await waitForTask(send, feedback.json().data.taskId)).state, 'succeeded');
  const confirmed = await save(scope.items, true, scope.editToken);
  assert.equal(confirmed.statusCode, 200, confirmed.body);
  const system = await request('POST', '/messages',
    { purpose: 'system', requestId: 'system', conversationId,
      scopeToken: confirmed.json().data.editToken, text: '生成正式系统' });
  assert.equal(system.statusCode, 202, system.body);
  await waitForTask(send, system.json().data.taskId);
  assert.deepEqual(briefing.storyboardReferences, [{ requirementId: scope.items[0].id, title: '登记结果', action: '先确认，再看结果' }]);
  assert.equal(briefing.requirements[0].outcome, '显示已登记');
  assert.equal(briefing.requirements[0].scene, undefined);
  assert.ok(!JSON.stringify(briefing).includes('暂用示例账号'));
  assert.deepEqual(briefing.messages, [{ role: 'user', text: '生成正式系统' }]);
  assert.equal(deliveryInput.nativeSessionRef, null);
  assert.equal((await send('GET', '/api/v1/projects/' + id)).json().data.currentSourceId, null);
});
