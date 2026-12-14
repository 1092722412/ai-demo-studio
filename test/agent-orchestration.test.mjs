import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { createServer } from 'node:http';
import { createStudio } from '../server/studio.mjs';
import { createAcpAdapter } from '../server/ai/acp-adapter.mjs';
import { injectHttp } from '../test-support/http-inject.mjs';
import { TaskService } from '../dist-server/tasks.js';
import { parseAiDelivery } from '../dist-server/ai/project-exchange.js';

const request = {
  taskId: 't-one', projectId: 'p-one', conversationId: 'c-main', messageId: 'm-one',
  purpose: 'discuss', nativeSessionRef: 'main', limits: { maxSteps: 30, maxOutputBytes: 200000 },
  context: { instruction: '处理项目', brief: '合成项目', requirements: [], scopeReview: true,
    messages: [{ role: 'user', text: '根据资料调整需求' }], fileIndex: [], skill: { text: '', digest: '' }, toolNames: [] },
};
const answer = (reply, nativeSessionRef, delivery = null) => ({ reply, nativeSessionRef, delivery });
const decision = (input, action) => parseAiDelivery(JSON.stringify({ action, reply: '核对合成需求' }),
  input, { sources: new Set(), attachments: [] }, 'main', () => {});

async function run(execute, input = request, kind = 'acp', checks = {}) {
  const calls = [], events = [], spans = [];
  const connection = { kind, id: 'one' };
  const service = new TaskService({
    ...checks,
    createRuntime: () => ({ connection, recordTrace: (span) => spans.push(span) }),
    onEvent: (_, event) => events.push(event),
    adapter: { async execute(turn, runtime) {
      assert.equal(runtime.connection, connection);
      calls.push(turn);
      return execute(turn, runtime, calls.length, service);
    } },
  });
  await service.startAi(input);
  const status = await service.wait(input.taskId);
  return { status, calls, events, spans, result: service.getResult(input.taskId) };
}

test('总控咨询后委派需求，继承连接，隔离子会话和中间消息', async () => {
  const outcome = await run(async (turn, runtime, n) => {
    if (n === 1) return decision(turn, 'inspect');
    if (n === 3) return decision(turn, 'requirements');
    await runtime.emit({ type: 'session.bound', nativeSessionRef: 'private' });
    if (n === 2) {
      await runtime.emit({ type: 'message.delta', text: '内部资料' });
      return answer('合成咨询结果', 'private');
    }
    return answer('已更新需求', 'child', { kind: 'requirements', items: [] });
  });
  assert.equal(outcome.status.state, 'succeeded');
  assert.deepEqual(outcome.calls.map(c => c.agent?.role), ['coordinator', 'inspect', 'coordinator', 'requirements']);
  assert.deepEqual(outcome.calls.map(c => c.nativeSessionRef), ['main', null, 'main', null]);
  assert.equal(outcome.calls[2].agent.findings, '合成咨询结果');
  assert.equal(outcome.calls[3].purpose, 'requirements');
  assert.equal(outcome.result.nativeSessionRef, 'main');
  assert.equal(outcome.result.delivery.kind, 'requirements');
  assert.ok(!outcome.events.some(e => e.type === 'session.bound' || e.text === '内部资料'));
  assert.ok(outcome.spans.some(s => s.name === 'agent_requirements' && s.state === 'succeeded'));
});

test('总控禁止过期系统委派、重复咨询、任意动作和伪造交付', async () => {
  for (const action of ['system', 'record', 'inspect', 'plan', '__proto__']) {
    const { status, calls } = await run((turn, _, n) => n === 2 ? answer('完成检查', 'inspect') : decision(turn, action));
    assert.equal(status.error?.code, 'OUTPUT_INVALID');
    assert.equal(calls.length, action === 'inspect' ? 3 : 1);
  }
  const invalid = await run(() => answer('错误', 'main', { kind: 'system' }));
  assert.equal(invalid.status.error?.code, 'OUTPUT_INVALID');
});

test('取消总控时不再创建子会话', async () => {
  const { status, calls } = await run(async (turn, _, n, service) => {
    await service.cancel(turn.taskId);
    return decision(turn, 'requirements');
  });
  assert.equal(status.state, 'cancelled');
  assert.equal(calls.length, 1);
});

test('系统修复和校验均留在开发会话，失败和取消后不再继续', async () => {
  const input = { ...request, context: { ...request.context, scopeConfirmed: true, scopeRevision: 'allowed' } };
  for (const mode of ['repair', 'cancel', 'fail']) {
    let checked = 0;
    const outcome = await run(async (turn, runtime, n, service) => {
      if (n === 1) return decision(turn, 'system');
      assert.equal(turn.purpose, 'system');
      if (mode === 'cancel') await service.cancel(turn.taskId);
      if (mode === 'fail') throw new Error('合成异常');
      return answer('已修改', 'dev', { kind: 'system', project: { n } });
    }, input, 'acp', { checkSystem: () => ++checked === 1 ? [{ key: 'page', message: '补充页面' }] : [] });
    if (mode === 'repair') {
      assert.equal(outcome.status.state, 'succeeded');
      assert.deepEqual(outcome.calls.map(turn => turn.nativeSessionRef), ['main', null, 'dev']);
      assert.equal(checked, 2);
      assert.equal(outcome.result.nativeSessionRef, 'main');
      assert.equal(outcome.result.delivery.project.n, 3);
    } else {
      assert.equal(outcome.status.state, mode === 'fail' ? 'failed' : 'cancelled');
      assert.equal(outcome.calls.length, 2);
      assert.equal(outcome.result, null);
    }
  }
});

test('Pi SDK 使用合成模型，资料咨询后恢复总控，直接答疑不进入业务提交', { timeout: 90000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'studio-pi-route-'));
  const requests = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push(JSON.parse(Buffer.concat(chunks)));
    const result = [{ action: 'inspect', reply: '核对清单' }, { reply: '内部核对完成' }, { action: 'reply', reply: '答复用户' }][requests.length - 1];
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end('data: ' + JSON.stringify({ id: 'mock', object: 'chat.completion.chunk', created: 1, model: 'mock-model',
      choices: [{ index: 0, delta: { role: 'assistant', content: JSON.stringify(result) }, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const adapter = createAcpAdapter(fileURLToPath(new URL('../', import.meta.url)));
  t.after(async () => {
    await adapter.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(root, { recursive: true, force: true });
  });
  const connection = { kind: 'api-key', id: 'pi-test', provider: 'openai-compatible', model: 'mock-model',
    baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1', credential: 'mock-pi-key' };
  const events = [];
  const tasks = new TaskService({ adapter, createRuntime: () => ({ connection, projectRoot: root }),
    onEvent: (_, event) => events.push(event) });
  await tasks.startAi({ ...request, nativeSessionRef: null });
  const status = await tasks.wait(request.taskId);
  assert.equal(status.state, 'succeeded', JSON.stringify(status.error));
  assert.equal(requests.length, 3);
  for (const { tools } of requests) assert.deepEqual(tools.map(t => t.function.name).sort(),
    ['get_current_source', 'get_demo_brief', 'read_attachment']);
  const sessions = events.filter(e => e.type === 'session.bound').map(e => e.nativeSessionRef);
  assert.equal(sessions.length, 2);
  assert.equal(sessions[0], sessions[1]);
  assert.match(JSON.stringify(requests[2].messages), /内部核对完成/);
  assert.deepEqual(events.filter(e => e.type === 'message.delta').map(e => e.text), ['答复用户']);
});

test('工作台通过 ACP 和 MCP 限制总控权限，委派后仅保存一次有效交付', { timeout: 30000 }, async (t) => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'studio-orchestration-'));
  const launches = [];
  const adapter = createAcpAdapter(fileURLToPath(new URL('../', import.meta.url)), {
    async launch(agent, connection, directory, options) {
      launches.push({ connection: connection.id, directory, readOnly: options.readOnly });
      return { command: process.execPath, args: [fileURLToPath(new URL('../test-support/fake-acp-agent.mjs', import.meta.url)), 'coordinate'],
        env: {}, version: '1' };
    },
  });
  const studio = await createStudio({ dataRoot, acpAdapter: { ...adapter, async probe() {
    return { available: true, status: 'ready', version: '1', detail: '合成检查',
      checks: { startup: true, structuredOutput: true, tools: true },
      capabilities: { streamText: true, resume: true, cancel: true, tools: true, structuredOutput: true, purposes: ['discuss', 'requirements'] } };
  } } });
  t.after(async () => { await studio.close(); await rm(dataRoot, { recursive: true, force: true }); });
  const post = async (url, payload) => {
    const response = await injectHttp(studio.app, { method: 'POST', url: '/api/v1/' + url, payload });
    assert.ok(response.statusCode < 300, response.body);
    return response.json().data;
  };
  const connection = await post('connections', { kind: 'acp', name: '合成连接', agentId: 'workbuddy' });
  await post('connections/' + connection.id + '/probe', { full: true });
  const { id } = await post('projects', { title: '合成项目', brief: '测试委派', scopeReview: true, connectionId: connection.id });
  const body = { purpose: 'discuss', requestId: 'delegate', text: '新增合成记录查询' };
  const url = 'projects/' + id + '/messages';
  const { taskId } = await post(url, body);
  const db = studio.repository;
  for (let i = 0; i < 400 && !db.getTask(taskId).endedAt; i++) await delay(50);
  const task = db.getTask(taskId);
  assert.equal(task.state, 'succeeded', JSON.stringify(task.error));
  assert.equal((await post(url, body)).taskId, taskId);
  assert.deepEqual(launches.map(l => l.connection), [connection.id, connection.id]);
  assert.deepEqual(launches.map(l => l.readOnly), [true, false]);
  assert.notEqual(launches[0].directory, launches[1].directory);
  assert.equal(db.getScope(id).items[0].text, '合成记录查询');
  assert.equal(db.getConversation(task.conversationId, id).nativeSessionRef, 'primary');
  const trace = db.listEvents(taskId, 0, 500, true).filter(e => e.type === 'trace.span' && e.payload.state === 'succeeded');
  assert.ok(trace.some(e => e.payload.name === 'agent_coordinator'));
  assert.ok(trace.some(e => e.payload.name === 'agent_requirements'));
  assert.deepEqual(db.listRecentMessages(task.conversationId, 10).map(m => m.text), [body.text, '已整理清单']);
});

test('Pi 明确任务直达角色，历史项目与审片继续走原契约', async () => {
  for (const purpose of ['requirements', 'system', 'plan', 'handoff', 'discuss']) {
    const scoped = purpose !== 'discuss';
    const { status, calls, result } = await run(() => answer('回复', 'next'), {
      ...request, purpose, context: { ...request.context, scopeReview: scoped },
    }, 'api-key');
    assert.equal(status.state, 'succeeded');
    assert.equal(calls.length, 1);
    const child = scoped && purpose !== 'handoff';
    assert.equal(calls[0].agent?.role, child ? purpose : undefined);
    assert.equal(result.nativeSessionRef, child ? 'main' : 'next');
  }
});
