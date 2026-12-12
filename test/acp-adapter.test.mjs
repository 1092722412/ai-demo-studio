import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAcpAdapter } from '../server/ai/acp-adapter.mjs';

const applicationRoot = fileURLToPath(new URL('../', import.meta.url));
const fixture = fileURLToPath(new URL('../test-support/fake-acp-agent.mjs', import.meta.url));
const connect = (mode) => createAcpAdapter(applicationRoot, {
  launch: async () => ({ command: process.execPath, args: [fixture, mode], env: {}, version: '1' }),
});
const connection = { id: 'fixture', kind: 'acp', agentId: 'qoder', model: '', provider: 'qoder' };
const input = {
  taskId: 'task', projectId: 'project', conversationId: 'conversation', messageId: 'message',
  purpose: 'discuss', nativeSessionRef: '旧会话', limits: { maxSteps: 10, maxOutputBytes: 20000 },
  context: {
    instruction: '处理项目', brief: '合成项目说明', requirements: [], messages: [{ role: 'user', text: '检查项目' }],
    fileIndex: [], skill: { name: 'bid-demo-system', text: '', digest: '' }, toolNames: ['get_demo_brief'],
  },
};

test('ACP 需求文本从同一消息重组并排除交错进度', async (t) => {
  const adapter = connect('requirements-message-boundaries');
  const ambiguous = connect('requirements-message-ambiguous');
  t.after(async () => { await adapter.close(); await ambiguous.close(); });
  const events = [];
  const request = { ...input, purpose: 'requirements' };
  const runtime = {
    connection, projectRoot: applicationRoot, signal: AbortSignal.timeout(10000),
    emit: async (event) => { events.push(event); },
  };
  const result = await adapter.execute(request, runtime);
  assert.deepEqual(result.delivery, { kind: 'requirements', items: [] });
  assert.equal(events.filter(({ type }) => type === 'message.delta').map(({ text }) => text).join(''), '已更新需求。');
  await assert.rejects(ambiguous.execute(request, runtime), { code: 'OUTPUT_INVALID', message: /多份不同/ });
});

test('ACP 批量补充通过 MCP 校验 11 个原编号和出处，只交付正常结束的候选', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'studio-requirements-acp-'));
  const content = '合成附件目标。';
  await writeFile(join(directory, 'probe.txt'), content);
  t.after(() => rm(directory, { recursive: true, force: true }));
  const scopeItemIds = Array.from({ length: 11 }, (_, index) => 'r-fixture-' + index);
  const batch = { ...input, purpose: 'requirements', nativeSessionRef: null, scopeItemIds, context: {
    ...input.context, scopeReview: true, attachmentIndex: [
      { artifactId: 'probe-attachment', name: 'probe.txt', path: 'probe.txt', mime: 'text/plain', bytes: Buffer.byteLength(content) },
    ],
  } };
  for (const state of ['success', 'incomplete', 'cancelled']) {
    const adapter = connect('requirements-submit-' + state);
    const records = [];
    const trace = [];
    const collected = adapter.execute(batch, { connection, projectRoot: directory, signal: AbortSignal.timeout(15000),
      emit: async () => {}, recordInput: (entry) => records.push(entry), recordTrace: (span) => trace.push(span) });
    try {
      if (state === 'success') {
        const result = await collected;
        assert.deepEqual(result.delivery.items.map(({ id }) => id), scopeItemIds);
        assert.ok(result.delivery.items.every(({ sourceRef }) => sourceRef.quote === content));
        assert.ok(trace.some(({ name, state: status, deliverySource, fragmentCount }) =>
          name === 'acp_delivery' && status === 'succeeded' && deliverySource === 'tool' && fragmentCount === 1));
      } else {
        await assert.rejects(collected, { code: state === 'cancelled' ? 'TASK_CANCELLED' : 'OUTPUT_INVALID' });
      }
      assert.deepEqual(records.filter(({ name }) => name === 'submit_requirements').map(({ ok }) => ok),
        state === 'incomplete' ? [false, false, false] : [false, false, false, true]);
    } finally {
      await adapter.close();
    }
  }
});

test('ACP 完整检查通过实际 MCP 子进程读取合成附件', async () => {
  const adapter = connect('tools');
  const result = await adapter.probe(connection, { full: true });
  assert.deepEqual(result.checks, { startup: true, structuredOutput: true, tools: true });
  assert.deepEqual(result.capabilities.purposes, ['discuss', 'requirements', 'system', 'plan', 'handoff']);
});

test('WorkBuddy 完整检查只允许一次指定读取，并忽略读取前的进度说明', async () => {
  const adapter = connect('workbuddy-probe-permission');
  const result = await adapter.probe({ ...connection, agentId: 'workbuddy' }, { full: true });
  assert.equal(result.status, 'ready', result.detail);
  assert.deepEqual(result.checks, { startup: true, structuredOutput: true, tools: true });
  assert.deepEqual(result.capabilities.purposes, ['discuss', 'requirements', 'system', 'plan', 'handoff']);
});

test('ACP 完整检查在没有实际附件读取时报告读取未通过', async () => {
  const result = await connect('reply-without-tool').probe(connection, { full: true });
  assert.equal(result.status, 'failed');
  assert.match(result.detail, /未成功读取合成附件/);
  assert.deepEqual(result.checks, { startup: true, structuredOutput: false, tools: false });
});

test('ACP 处理恢复失败提示和分段回复', async (t) => {
  const adapter = connect('permission');
  t.after(() => adapter.close());
  const events = [];
  const result = await adapter.execute(input, {
    connection, projectRoot: applicationRoot, signal: AbortSignal.timeout(10000),
    emit: async (event) => { events.push(event); },
  });
  assert.equal(result.nativeSessionRef, '合成会话');
  assert.equal(events.filter(({ type }) => type === 'message.delta').map(({ text }) => text).join(''), '合成项目说明');
  assert.ok(events.some(({ type }) => type === 'session.restarted'));
});

test('ACP 诊断把会话恢复失败与新建成功分别归在同一轮', async (t) => {
  const adapter = connect('permission');
  t.after(() => adapter.close());
  const trace = [];
  await adapter.execute(input, {
    connection, projectRoot: applicationRoot, signal: AbortSignal.timeout(10000),
    traceParent: 'round-id', recordTrace: (span) => trace.push(span),
    emit: async () => {},
  });
  const stages = trace.filter(({ state }) => state !== 'running');
  assert.ok(stages.every(({ parentId }) => parentId === 'round-id' || trace.some(({ id }) => id === parentId)));
  assert.deepEqual(stages.filter(({ name }) => name.startsWith('session/')).map(({ name, state }) => [name, state]), [
    ['session/load', 'failed'], ['session/new', 'succeeded'], ['session/prompt', 'succeeded'],
  ]);
});

test('ACP 会话超时在提交 AI 请求前写入诊断', async (t) => {
  const adapter = connect('slow-session');
  t.after(() => adapter.close());
  const trace = [];
  await assert.rejects(adapter.execute({ ...input, nativeSessionRef: null }, {
    connection, projectRoot: applicationRoot, signal: AbortSignal.timeout(20_000),
    recordTrace: (span) => trace.push(span), emit: async () => {},
  }), { code: 'TIMEOUT' });
  assert.ok(trace.some(({ name, state, errorCode }) => name === 'session/new' && state === 'failed' && errorCode === 'TIMEOUT'));
  assert.ok(!trace.some(({ name }) => name === 'session/prompt'));
});

test('ACP 拒绝超额的项目工具调用时写入实际失败状态', async (t) => {
  const adapter = connect('tools');
  t.after(() => adapter.close());
  const trace = [];
  await assert.rejects(adapter.execute({ ...input, nativeSessionRef: null, limits: { ...input.limits, maxSteps: 0 } }, {
    connection, projectRoot: applicationRoot, signal: AbortSignal.timeout(10_000),
    recordTrace: (span) => trace.push(span), emit: async () => {},
  }));
  assert.ok(trace.some(({ name, state, errorCode }) => name === 'project_tool' && state === 'failed' && errorCode === 'LIMIT_EXCEEDED'));
});

test('已接入的 ACP Agent 默认免审命令、写入和其他工具', async (t) => {
  for (const agentId of ['workbuddy', 'qoder']) {
    const adapter = connect('skip-tool-approval');
    t.after(() => adapter.close());
    const result = await adapter.execute({ ...input, nativeSessionRef: null }, {
      connection: { ...connection, agentId },
      projectRoot: applicationRoot,
      signal: AbortSignal.timeout(10_000),
      emit: async (event) => assert.notEqual(event.type, 'permission.requested'),
      awaitPermission: async () => assert.fail('ACP 工具权限不得请求人工审批'),
    });
    assert.equal(result.reply, '合成项目说明');
  }
});

test('ACP 在任务取消后等待轮次终止', async (t) => {
  const adapter = connect('wait');
  t.after(() => adapter.close());
  const controller = new AbortController();
  await assert.rejects(adapter.execute(input, {
    connection, projectRoot: applicationRoot, signal: controller.signal,
    emit: async (event) => {
      if (event.type === 'session.bound') setTimeout(() => controller.abort(), 100);
    },
  }), { code: 'TASK_CANCELLED', confirmedStopped: true });
});

test('Codex ACP 拒绝沙箱升级请求，即使 Agent 提供一次性授权', async (t) => {
  const adapter = connect('deny-escalation');
  t.after(() => adapter.close());
  const result = await adapter.execute({ ...input, nativeSessionRef: null }, {
    connection: { ...connection, agentId: 'codex-acp' }, projectRoot: applicationRoot,
    signal: AbortSignal.timeout(10000), emit: async () => {},
  });
  assert.equal(result.reply, '合成项目说明');
});

test('Codex ACP 新建会话超过十秒时仍可继续本轮任务', async (t) => {
  const adapter = connect('slow-session');
  t.after(() => adapter.close());
  const result = await adapter.execute({ ...input, nativeSessionRef: null }, {
    connection: { ...connection, agentId: 'codex-acp' }, projectRoot: applicationRoot,
    signal: AbortSignal.timeout(24000), emit: async () => {},
  });
  assert.equal(result.reply, '合成项目说明');
});

test('ACP 从进度说明之后读取完整方案 JSON，继续拒绝尾随正文和多个交付对象', async (t) => {
  const planInput = { ...input, purpose: 'plan', nativeSessionRef: null };
  for (const mode of ['adjacent', 'plain', 'fenced', 'trailing', 'ambiguous']) {
    const adapter = connect('plan-envelope-' + mode);
    t.after(() => adapter.close());
    const runtime = { connection, projectRoot: applicationRoot, signal: AbortSignal.timeout(15000), emit: async () => {} };
    const result = adapter.execute(planInput, runtime);
    if (['adjacent', 'plain', 'fenced'].includes(mode)) {
      assert.deepEqual((await result).delivery, { kind: 'plan', draft: { features: [] } });
    } else {
      await assert.rejects(result, { code: 'OUTPUT_INVALID' });
    }
  }
});

test('ACP 只在正常结束后接收工具提交的方案，仍检查源码读取', async (t) => {
  const planInput = { ...input, purpose: 'plan', nativeSessionRef: null };
  const adapter = connect('plan-submit-success');
  const cancelled = connect('plan-submit-cancelled');
  t.after(async () => { await adapter.close(); await cancelled.close(); });
  const runtime = () => ({ connection, projectRoot: applicationRoot, signal: AbortSignal.timeout(20000), emit: async () => {} });
  const submitted = await adapter.execute(planInput, runtime());
  assert.equal(submitted.reply, '已提交合成方案');
  assert.deepEqual(submitted.delivery, { kind: 'plan', draft: { features: [{ id: 'feature' }] } });
  await assert.rejects(cancelled.execute(planInput, runtime()), { code: 'TASK_CANCELLED' });
  const context = { ...planInput.context, fileIndex: [{ path: 'index.html', artifactId: 'source' }] };
  await assert.rejects(adapter.execute({ ...planInput, context }, runtime()), { code: 'SOURCE_CHECK_FAILED' });
});

test('ACP 系统修复可以超过通用工具上限，普通对话和系统修复仍有各自的上限', async (t) => {
  const repair = { ...input, purpose: 'system', nativeSessionRef: null,
    limits: { ...input.limits, maxSteps: 30 },
    context: { ...input.context, generationFeedback: ['补齐合成页面的业务接口调用。'] } };
  const runtime = { connection, projectRoot: applicationRoot, signal: AbortSignal.timeout(15000), emit: async () => {} };
  const adapter = connect('tool-count-31');
  const excessive = connect('tool-count-121');
  t.after(async () => { await adapter.close(); await excessive.close(); });
  assert.equal((await adapter.execute(repair, runtime)).reply, '合成项目说明');
  await assert.rejects(adapter.execute({ ...input, nativeSessionRef: null }, runtime),
    { code: 'LIMIT_EXCEEDED', message: /10 次/ });
  await assert.rejects(excessive.execute(repair, runtime), { code: 'LIMIT_EXCEEDED', message: /120 次/ });
});

test('ACP 系统按本轮工具接收完整成果，取消和未读当前源码仍拒绝交付', async (t) => {
  const adapter = connect('system-submit-success');
  const cancelled = connect('system-submit-cancelled');
  t.after(async () => { await adapter.close(); await cancelled.close(); });
  const system = { ...input, purpose: 'system', nativeSessionRef: null, context: {
    ...input.context, scopeReview: true, skill: { ...input.context.skill, digest: 'a'.repeat(64) },
  } };
  const recorded = [];
  const runtime = { connection, projectRoot: applicationRoot, signal: AbortSignal.timeout(20000),
    emit: async () => {}, recordInput: (entry) => recorded.push(entry) };
  const result = await adapter.execute(system, runtime).catch((error) => {
    const submission = recorded.find(({ name }) => name === 'submit_demo_system');
    assert.fail(submission?.text ?? error.message);
  });
  assert.equal(result.reply, '已提交合成系统');
  assert.equal(result.delivery?.kind, 'system');
  assert.deepEqual(result.delivery.planDraft, { features: [] });
  assert.deepEqual(result.delivery.previewTargets, { requirement: 'list' });
  assert.ok(recorded.some(({ name, ok }) => name === 'submit_demo_system' && ok));
  await assert.rejects(cancelled.execute(system, runtime), { code: 'TASK_CANCELLED' });
  await assert.rejects(adapter.execute({ ...system, context: { ...system.context,
    fileIndex: [{ path: 'index.html', artifactId: 'source' }] } }, runtime), { code: 'SOURCE_CHECK_FAILED' });
});

test('ACP 系统文本回退从同一消息读取 JSON，排除其他消息的进度片段', async (t) => {
  const adapter = connect('system-message-boundaries');
  t.after(() => adapter.close());
  const result = await adapter.execute({ ...input, purpose: 'system', nativeSessionRef: null,
    context: { ...input.context, scopeReview: true, skill: { ...input.context.skill, digest: 'a'.repeat(64) } },
  }, { connection, projectRoot: applicationRoot, signal: AbortSignal.timeout(10000), emit: async () => {} });
  assert.equal(result.reply, '已提交合成系统');
  assert.equal(result.delivery?.kind, 'system');
});

test('ACP 在同一隔离目录恢复会话并为新轮次重建工具桥', async (t) => {
  const adapter = connect('resume');
  t.after(() => adapter.close());
  const events = [];
  const runtime = { connection, projectRoot: applicationRoot, signal: AbortSignal.timeout(18000),
    emit: async (event) => { events.push(event); } };
  const first = await adapter.execute({ ...input, nativeSessionRef: null }, runtime);
  const second = await adapter.execute({ ...input, taskId: 'another-turn', nativeSessionRef: first.nativeSessionRef }, runtime);
  assert.equal(second.nativeSessionRef, first.nativeSessionRef);
  assert.ok(!events.some(({ type }) => type === 'session.restarted'));
});

test('ACP Agent 自述已读材料无法代替工作台的读取记录', async (t) => {
  const adapter = connect('resume');
  t.after(() => adapter.close());
  await assert.rejects(adapter.execute({
    ...input, purpose: 'requirements', nativeSessionRef: null,
    context: { ...input.context, attachmentIndex: [{ artifactId: 'known-attachment', mime: 'text/plain', path: 'material.txt', bytes: 1 }] },
  }, { connection, projectRoot: applicationRoot, signal: AbortSignal.timeout(10000), emit: async () => {} }),
  { code: 'SOURCE_CHECK_FAILED' });
});
