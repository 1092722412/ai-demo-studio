import assert from 'node:assert/strict';
import test from 'node:test';
import { AiTaskError } from '../dist-server/ai/contracts.js';
import { TaskService } from '../dist-server/tasks.js';
import { validatePlan } from '../dist-server/plans.js';
import { makePlan } from '../test-support/plan-fixture.mjs';

const input = (taskId) => ({ taskId, projectId: 'project-1', limits: { maxSteps: 30, maxOutputBytes: 1_048_576 } });
const result = { reply: '已完成。', nativeSessionRef: 'thread-1', delivery: null };

async function waitForState(service, taskId, expected) {
  const end = Date.now() + 1_000;
  while (Date.now() < end) {
    const task = service.get(taskId);
    if (task.state === expected) return task;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(service.get(taskId).state, expected);
}

function runtime() {
  return {
    connection: { id: 'connection-1', kind: 'codex', provider: 'codex', model: 'test' },
    projectRoot: process.cwd(),
    tools: { call: async () => ({ ok: false }) },
  };
}

for (const purpose of ['plan', 'system']) {
  test(`${purpose} 检查动态控件，使用同一会话修正一轮并记录交付状态`, async () => {
    const draft = makePlan();
    draft.elements[0].availableWhen = '查询有结果';
    draft.steps[0].actions[0].op = 'click';
    const fixed = structuredClone(draft);
    fixed.steps.unshift({ ...fixed.steps[0], id: 'prepare', actions: [{ op: 'observe', target: 'result' }],
      checks: [{ op: 'visible', target: 'result', expected: true }] });
    const calls = [];
    const resultFor = (value, title) => ({ ...result, delivery: purpose === 'plan' ? { kind: 'plan', draft: value }
      : { kind: 'system', project: { title }, planDraft: value, previewTargets: { a: title } } });
    const service = new TaskService({
      adapter: { execute: async (request) => {
        calls.push(request);
        return calls.length === 1 ? resultFor(draft, '已检查的源码')
          : resultFor(purpose === 'plan' ? fixed : draft, '修正时的另一份源码');
      } },
      createRuntime: runtime,
      checkPlan: (_input, value) => validatePlan(value),
    });
    const task = { ...input('plan-' + purpose), purpose, context: { scopeReview: true } };
    await service.startAi(task);
    assert.equal((await service.wait(task.taskId)).state, 'succeeded');
    assert.equal(calls.length, 2);
    assert.equal(calls[1].nativeSessionRef, result.nativeSessionRef);
    assert.deepEqual(calls[1].context.currentPlan, draft);
    assert.match(calls[1].context.planFeedback[0], /第 1 步.*result/);
    const delivery = service.getResult(task.taskId);
    if (purpose === 'plan') {
      assert.deepEqual(delivery.planIssues, []);
      assert.deepEqual(delivery.delivery.draft, fixed);
    } else {
      assert.deepEqual(delivery.planIssues.map(({ code }) => code), ['TARGET_CONDITION_UNVERIFIED']);
      assert.deepEqual(delivery.delivery.project, { title: '已检查的源码' });
      assert.deepEqual(delivery.delivery.previewTargets, { a: '已检查的源码' });
    }
  });
}

test('同轮同一问题只计一次，新问题仍能在第五次修复后通过', async () => {
  const feedback = [];
  let checks = 0;
  const service = new TaskService({
    adapter: { execute: async ({ context }) => {
      feedback.push(context.generationFeedback);
      return { ...result, delivery: { kind: 'system', project: {} } };
    } },
    createRuntime: runtime,
    checkSystem: async () => {
      if (++checks === 11) return [];
      const key = checks <= 5 ? 'first' : 'second';
      return [{ key, message: key }, { key, message: key + '（窄屏）' }];
    },
  });
  const task = { ...input('repair-new'), purpose: 'system', context: {} };
  await service.startAi(task);
  assert.equal((await service.wait(task.taskId)).state, 'succeeded');
  assert.equal(feedback.length, 11);
  assert.deepEqual(feedback[5], ['first', 'first（窄屏）']);
  assert.deepEqual(feedback[10], ['second', 'second（窄屏）']);
});

test('任务超过旧版总时限仍可完成', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const completion = Promise.withResolvers();
  const service = new TaskService({
    adapter: { execute: () => completion.promise },
    createRuntime: runtime,
  });
  const task = input('task-long');
  await service.startAi({ ...task, limits: { ...task.limits, timeoutMs: 260_000 } });
  t.mock.timers.tick(261_000);
  completion.resolve(result);
  assert.equal((await service.wait(task.taskId)).state, 'succeeded');
});

test('取消任务等待适配器确认并释放项目执行权', async () => {
  let calls = 0;
  const service = new TaskService({
    adapter: {
      probe: async () => ({ available: true, capabilities: { purposes: [] }, detail: '' }),
      execute: async (_input, context) => {
        calls += 1;
        if (calls > 1) return result;
        await new Promise((resolve, reject) => {
          context.signal.addEventListener('abort', () => reject(new AiTaskError('TASK_CANCELLED', '已停止。')), { once: true });
        });
        return result;
      },
    },
    createRuntime: () => runtime(),
  });

  await service.startAi(input('task-cancel'));
  await waitForState(service, 'task-cancel', 'running');
  assert.equal((await service.cancel('task-cancel')).state, 'cancelling');
  await waitForState(service, 'task-cancel', 'cancelled');

  await service.startAi(input('task-next'));
  await waitForState(service, 'task-next', 'succeeded');
  assert.equal(service.getResult('task-next'), result);
});

test('无法确认停止的 Worker 保持 interrupted 状态并占用项目', async () => {
  const traces = [];
  const service = new TaskService({
    adapter: {
      probe: async () => ({ available: true, capabilities: { purposes: [] }, detail: '' }),
      execute: async (_input, context) => new Promise((_resolve, reject) => {
        context.signal.addEventListener('abort', () => reject(
          new AiTaskError('WORKER_LOST', '无法确认 Worker 已停止。', true, false),
        ), { once: true });
      }),
    },
    createRuntime: () => ({ ...runtime(), recordTrace: (span) => traces.push(span) }),
  });

  await service.startAi(input('task-uncertain'));
  await waitForState(service, 'task-uncertain', 'running');
  await service.cancel('task-uncertain');
  await waitForState(service, 'task-uncertain', 'interrupted');
  assert.ok(traces.some(({ name, state, errorCode }) => name === 'round' && state === 'interrupted' && errorCode === 'WORKER_LOST'));
  service.release('task-uncertain');
  assert.equal(service.runs.size, 0);
  assert.equal((await service.wait('task-uncertain')).error.code, 'WORKER_LOST');
  assert.equal((await service.cancel('task-uncertain')).state, 'interrupted');
  await assert.rejects(service.startAi(input('task-blocked')), { code: 'REQUEST_CONFLICT' });
});
