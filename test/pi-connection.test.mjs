import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createStudio } from '../server/studio.mjs';
import { createAcpAdapter } from '../server/ai/acp-adapter.mjs';
import { injectHttp } from '../test-support/http-inject.mjs';
import { waitForTask } from '../test-support/plan-fixture.mjs';

test('统一连接覆盖旧项目、未绑定项目和新项目，切换后隔离对话并按任务固定凭据', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'studio-pi-'));
  const secrets = new Map();
  const calls = [];
  const firstReply = Promise.withResolvers();
  const studio = await createStudio({
    dataRoot: directory,
    credentialStorage: {
      async put(ref, value) { secrets.set(ref, value); },
      async get(ref) { return secrets.get(ref) ?? null; },
      async delete(ref) { secrets.delete(ref); },
    },
    acpAdapter: {
      async execute(input, runtime) {
        calls.push({ kind: runtime.connection.kind, credential: runtime.connection.credential });
        await firstReply.promise;
        await runtime.emit({ type: 'session.bound', nativeSessionRef: 'synthetic-pi' });
        return { reply: '已分析合成需求。', nativeSessionRef: 'synthetic-pi', delivery: null };
      },
    },
  });
  t.after(async () => { await studio.close(); await rm(directory, { recursive: true, force: true }); });
  const send = (method, url, payload, headers) => injectHttp(studio.app, { method, url, payload, headers });
  const connection = await send('POST', '/api/v1/connections', {
    kind: 'api_key', name: '合成 Pi', provider: 'deepseek', model: 'deepseek-chat', apiKey: 'test-pi-key',
  });
  assert.equal(connection.statusCode, 201, connection.body);
  assert.equal(connection.json().data.credentialConfigured, true);
  assert.doesNotMatch(connection.body, /test-pi-key|credentialRef/);
  const settingsPath = '/api/v1/new-project-connection';
  const defaults = await send('GET', settingsPath);
  assert.equal(defaults.statusCode, 200, defaults.body);
  assert.equal(defaults.json().data.connectionId, null);
  const unavailable = await send('PUT', settingsPath, { connectionId: 'missing-connection' }, { 'if-match': defaults.headers.etag });
  assert.equal(unavailable.statusCode, 422);
  const saved = await send('PUT', settingsPath, { connectionId: connection.json().data.id }, { 'if-match': defaults.headers.etag });
  assert.equal(saved.statusCode, 200, saved.body);
  assert.equal((await send('PUT', settingsPath, { connectionId: null }, { 'if-match': defaults.headers.etag })).statusCode, 409);
  assert.equal((await send('GET', settingsPath)).json().data.connectionId, connection.json().data.id);
  const project = await send('POST', '/api/v1/projects', {
    title: '合成项目', brief: '验证合成连接。',
  });
  assert.equal(project.statusCode, 201, project.body);
  assert.equal(project.json().data.connectionId, connection.json().data.id);
  const accepted = await send('POST', '/api/v1/projects/' + project.json().data.id + '/messages', {
    purpose: 'discuss', text: '分析合成需求', requestId: 'pi-task',
  });
  assert.equal(accepted.statusCode, 202, accepted.body);
  const blocked = await send('PUT', settingsPath, { connectionId: null }, { 'if-match': saved.headers.etag });
  firstReply.resolve();
  assert.equal(blocked.statusCode, 409);
  assert.equal(blocked.json().error.code, 'RESOURCE_BUSY');
  const task = await waitForTask(send, accepted.json().data.taskId);
  assert.equal(task.state, 'succeeded', JSON.stringify(task));
  assert.deepEqual(calls, [{ kind: 'api-key', credential: 'test-pi-key' }]);
  assert.doesNotMatch(JSON.stringify(task), /test-pi-key/);
  const url = '/api/v1/projects/' + project.json().data.id;
  const other = await send('POST', '/api/v1/connections', {
    kind: 'api_key', name: '合成网关', provider: 'deepseek', model: 'deepseek-flash', apiKey: 'other-key',
  });
  const otherId = other.json().data.id;
  const switched = await send('PUT', settingsPath, { connectionId: otherId }, { 'if-match': saved.headers.etag });
  assert.equal(switched.statusCode, 200, switched.body);
  const current = (await send('GET', url)).json().data;
  assert.equal(current.connectionId, otherId);
  assert.equal((await send('PATCH', url, { connectionId: connection.json().data.id })).statusCode, 409);
  assert.equal((await send('POST', url + '/messages', {
    purpose: 'discuss', text: '过期选择', requestId: 'wrong-account', connectionId: connection.json().data.id,
  })).statusCode, 409);
  assert.equal(current.currentConversationId, null);
  assert.deepEqual((await send('GET', url + '/messages')).json().data.items, []);
  const secondProject = await send('POST', '/api/v1/projects', { title: '另一项目', brief: '使用统一连接' });
  assert.equal(secondProject.json().data.connectionId, otherId);
  assert.ok((await send('GET', '/api/v1/projects')).json().data.every((item) => item.connectionId === otherId));
  const prior = accepted.json().data.conversationId;
  assert.equal((await send('POST', url + '/messages', {
    purpose: 'discuss', text: '不跨连接续接', requestId: 'stale', conversationId: prior,
  })).statusCode, 409);
  const next = await send('POST', url + '/messages', { purpose: 'discuss', text: '新对话', requestId: 'other-task' });
  assert.equal((await waitForTask(send, next.json().data.taskId)).state, 'succeeded');
  assert.equal(calls.at(-1).credential, 'other-key');
  const switchedBack = await send('PUT', settingsPath, { connectionId: connection.json().data.id },
    { 'if-match': switched.headers.etag });
  assert.equal((await send('GET', url)).json().data.currentConversationId, prior);
  assert.ok(studio.repository.getConversation(accepted.json().data.conversationId, project.json().data.id));
  const reset = await send('PUT', settingsPath, { connectionId: null }, { 'if-match': switchedBack.headers.etag });
  assert.equal(reset.statusCode, 200, reset.body);
  assert.equal((await send('GET', url)).json().data.connectionId, null);
  assert.equal((await send('POST', url + '/messages', { purpose: 'discuss', text: '未设置', requestId: 'none' })).statusCode, 503);
  assert.equal((await send('POST', '/api/v1/projects', { title: '未设置连接', brief: '合成项目' })).statusCode, 503);
});

test('Pi 自定义 Responses 和 Messages 请求使用指定的地址、认证和手填模型 ID', async (t) => {
  const observed = [];
  const server = createServer(async (request, response) => {
    const body = [];
    for await (const chunk of request) body.push(chunk);
    observed.push({ path: request.url.split('?')[0], key: request.headers['x-api-key'] ?? request.headers.authorization,
      model: JSON.parse(Buffer.concat(body)).model });
    response.writeHead(401, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'Invalid API key' } }));
  });
  const adapter = createAcpAdapter(fileURLToPath(new URL('..', import.meta.url)));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await adapter.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  const root = 'http://127.0.0.1:' + server.address().port;
  for (const [provider, baseUrl, path, key] of [
    ['openai-responses-compatible', root + '/v1', '/v1/responses', 'Bearer mock-key'],
    ['anthropic-compatible', root, '/v1/messages', 'mock-key'],
  ]) {
    const result = await adapter.probe({ kind: 'api-key', id: 'pi-test', provider, model: 'my-model',
      baseUrl, credential: 'mock-key' }, { full: true });
    assert.deepEqual(observed.at(-1), { path, key, model: 'my-model' }, result.detail);
    assert.equal(result.status, 'auth_required', result.detail);
  }
});

test('Pi 经 ACP 和模型 API 调工具后交付有出处的需求', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'studio-pi-sdk-'));
  const quote = '合成需求材料。';
  await writeFile(join(directory, 'sample.txt'), quote);
  const requests = [];
  let waitForBlockedRequest;
  const server = createServer(async (request, response) => {
    const body = [];
    for await (const chunk of request) body.push(chunk);
    const modelInput = JSON.parse(Buffer.concat(body));
    requests.push({ url: request.url, authorization: request.headers.authorization, body: modelInput });
    const latest = modelInput.messages.findLast((message) => message.role === 'user')?.content;
    const prompt = typeof latest === 'string' ? latest : JSON.stringify(latest);
    if (prompt.includes('等待取消')) { waitForBlockedRequest(); return; }
    if (request.headers.authorization === 'Bearer invalid-key') {
      response.writeHead(401, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: { message: 'Invalid API key', type: 'auth_error' } }));
      return;
    }
    if (modelInput.model === 'missing-model') {
      response.writeHead(404, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: { message: 'Model does not exist', code: 'model_not_found' } }));
      return;
    }
    const tool = modelInput.messages.find((message) => message.role === 'tool' && message.tool_call_id === 'call_read');
    const sourceRef = tool && JSON.parse(tool.content).sourceRefs[0];
    const submitted = modelInput.messages.find((message) => message.role === 'tool' && message.tool_call_id === 'call_requirements');
    if (submitted) assert.match(submitted.content, /已接收需求候选/);
    const continuing = prompt.includes('继续本轮');
    const largeDelivery = prompt.includes('检查大响应交付');
    const probing = prompt.includes('调用 read_attachment（artifactId=probe-attachment');
    const delta = probing && sourceRef ? { content: JSON.stringify({ reply: '合成项目说明', project: null }) }
      : largeDelivery ? { content: '{"reply":"已收到大响应。",' + ' '.repeat(120_000) + '"project":null}' }
      : continuing ? { content: JSON.stringify({ reply: '已继续当前会话。', project: null }) }
      : submitted ? {}
      : sourceRef ? { tool_calls: [{ index: 0, id: 'call_requirements', type: 'function', function: {
        name: 'submit_requirements', arguments: JSON.stringify({ reply: '已整理需求。', items: [
          { text: '支持合成操作', outcome: '可见合成结果', sourceRef },
        ] }),
      } }] } : { tool_calls: [{ index: 0, id: 'call_read', type: 'function', function: {
      name: 'read_attachment', arguments: JSON.stringify({ artifactId: probing ? 'probe-attachment' : 'sample', offset: 0, limit: 1 }),
    } }] };
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end('data: ' + JSON.stringify({ id: 'mock', object: 'chat.completion.chunk', created: 1,
      model: 'mock-model', choices: [{ index: 0, delta: { role: 'assistant', ...delta },
        finish_reason: delta.tool_calls ? 'tool_calls' : 'stop' }] }) + '\n\ndata: [DONE]\n\n', () => {
      // 暂缓父进程读取，验证大响应不会在传输中丢失。
      if (largeDelivery && process.platform === 'win32') Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
    });
  });
  const adapter = createAcpAdapter(fileURLToPath(new URL('..', import.meta.url)));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await adapter.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  });
  const connection = { kind: 'api-key', id: 'pi-test', provider: 'openai-compatible', model: 'mock-model',
    baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1', credential: 'mock-pi-key' };
  const input = {
    taskId: 't-test', projectId: 'p-test', conversationId: 'c-test', messageId: 'm-test', purpose: 'requirements',
    nativeSessionRef: null, limits: { maxSteps: 4, maxOutputBytes: 150_000 },
    context: {
      instruction: '检查附件', brief: '合成项目', requirements: [], fileIndex: [], toolNames: ['read_attachment'],
      messages: [{ role: 'user', text: '请总结合成需求。' }],
      attachmentIndex: [{ artifactId: 'sample', name: 'sample.txt', path: 'sample.txt', mime: 'text/plain', bytes: Buffer.byteLength(quote) }],
      skill: { name: 'bid-demo-system', text: '合成测试说明', digest: 'synthetic' },
    },
  };
  const events = [];
  const trace = [];
  const result = await adapter.execute(input, {
    connection, projectRoot: directory, signal: AbortSignal.timeout(20_000), emit: async (event) => { events.push(event); },
    recordTrace: (span) => trace.push(span),
  });
  assert.equal(requests.length, 3);
  assert.equal(requests[0].url, '/v1/chat/completions');
  assert.equal(requests[0].authorization, 'Bearer mock-pi-key');
  assert.deepEqual(requests[0].body.tools.map(({ function: { name } }) => name).sort(),
    ['get_current_source', 'get_demo_brief', 'load_bid_demo_system_skill', 'read_attachment', 'submit_requirements']);
  assert.equal(result.delivery.items[0].sourceRef.quote, quote);
  assert.match(result.nativeSessionRef, /\.jsonl$/);
  assert.ok(events.some(({ type }) => type === 'tool.finished'));
  const promptSpan = trace.find(({ name }) => name === 'session/prompt');
  const projectTool = trace.find(({ name, state }) => name === 'project_tool' && state === 'succeeded');
  assert.equal(projectTool?.tool, 'read_attachment');
  assert.equal(projectTool.parentId, promptSpan?.id);
  assert.ok(trace.some(({ name, tool, state }) => name === 'project_tool' && tool === 'submit_requirements' && state === 'succeeded'));
  assert.ok(trace.some(({ name, state, id }) => name === 'acp_tool' && state === 'succeeded' && id !== projectTool.id));
  assert.ok(!JSON.stringify(trace).includes(quote));
  assert.doesNotMatch(JSON.stringify(trace), /mock-pi-key/);
  const followUp = (text) => ({ ...input, messageId: 'm-next', nativeSessionRef: result.nativeSessionRef,
    purpose: 'discuss', context: { ...input.context, messages: [{ role: 'user', text }] } });
  const invalidated = [];
  const runtime = { connection, projectRoot: directory, emit: async () => {}, invalidateSession: (ref) => invalidated.push(ref) };
  const continued = await adapter.execute(followUp('继续本轮'), { ...runtime, signal: AbortSignal.timeout(20_000) });
  assert.equal(continued.reply, '已继续当前会话。');
  assert.equal(continued.nativeSessionRef, result.nativeSessionRef);
  assert.ok(requests.at(-1).body.messages.some(({ role, content }) => role === 'tool' && JSON.stringify(content).includes(quote)));
  const large = await adapter.execute(followUp('检查大响应交付'), { ...runtime, signal: AbortSignal.timeout(20_000) });
  assert.equal(large.reply, '已收到大响应。');
  const other = await adapter.execute(followUp('继续本轮'), {
    ...runtime, connection: { ...connection, id: 'other-pi', credential: 'other-pi-key' }, signal: AbortSignal.timeout(20_000),
  });
  assert.notEqual(other.nativeSessionRef, result.nativeSessionRef);
  assert.equal(requests.at(-1).authorization, 'Bearer other-pi-key');
  assert.ok(requests.at(-1).body.messages.every(({ role }) => role !== 'tool'));
  assert.doesNotMatch(JSON.stringify(requests.at(-1).body), /mock-pi-key|other-pi-key/);
  await assert.rejects(adapter.execute(followUp('验证错误密钥'), {
    ...runtime, connection: { ...connection, credential: 'invalid-key' }, signal: AbortSignal.timeout(20_000),
  }), { code: 'AUTH_REQUIRED' });
  await assert.rejects(adapter.execute(followUp('验证不存在的模型'), {
    ...runtime, connection: { ...connection, model: 'missing-model' }, signal: AbortSignal.timeout(20_000),
  }), { code: 'CAPABILITY_UNSUPPORTED' });
  assert.deepEqual(invalidated, []);
  const afterError = await adapter.execute(followUp('继续本轮'), { ...runtime, signal: AbortSignal.timeout(20_000) });
  assert.equal(afterError.nativeSessionRef, result.nativeSessionRef);
  assert.ok(requests.at(-1).body.messages.some(({ role, content }) => role === 'tool' && JSON.stringify(content).includes(quote)));
  const controller = new AbortController();
  waitForBlockedRequest = () => controller.abort();
  await assert.rejects(adapter.execute(followUp('等待取消'), {
    ...runtime, signal: AbortSignal.any([controller.signal, AbortSignal.timeout(20_000)]),
  }), { code: 'TASK_CANCELLED', confirmedStopped: true });
  assert.ok(controller.signal.aborted);
  const checked = await adapter.probe(connection, { full: true });
  assert.equal(checked.available, true, checked.detail);
  assert.deepEqual(checked.checks, { startup: true, structuredOutput: true, tools: true });
  const requestCount = requests.length;
  const builtIn = await adapter.probe({ ...connection, provider: 'openai', model: 'gpt-4o-mini', baseUrl: null });
  assert.equal(builtIn.status, 'startup', builtIn.detail);
  assert.equal(requests.length, requestCount);
});
