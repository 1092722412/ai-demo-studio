import assert from 'node:assert/strict';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createHttpApp } from '../dist-server/http.js';
import { injectHttp } from '../test-support/http-inject.mjs';
import { initializeStore } from '../dist-server/store/repository.js';
import { TaskService } from '../dist-server/tasks.js';

const defaultConnection = { id: 'codex-local', kind: 'codex', provider: 'codex', model: 'test' };
const result = { reply: '已收到需求。', nativeSessionRef: 'thread-fake', delivery: null };

async function withApp(run, execute = async () => result) {
  const dataRoot = await mkdtemp(join(tmpdir(), 'ai-demo-http-'));
  let repository;
  try {
    repository = await initializeStore(dataRoot);
    const tasks = new TaskService({
      adapter: {
        probe: async () => ({ available: true, capabilities: { purposes: ['discuss'] }, detail: 'fake' }),
        execute,
      },
      createRuntime: () => ({
        connection: defaultConnection,
        projectRoot: dataRoot,
        tools: { call: async () => ({ ok: false }) },
      }),
      onEvent: (taskId, event) => repository.appendEvent({
        taskId, type: event.type, payload: event, createdAt: new Date().toISOString(),
      }),
    });
    const app = createHttpApp({ repository, tasks, adapters: { defaultConnection } });
    await run({ app, repository, tasks, dataRoot });
  } finally {
    repository?.close();
    await rm(dataRoot, { recursive: true, force: true });
  }
}

function post(url, payload) {
  return { method: 'POST', url, payload };
}

test('实际 AI 输入记录按项目隔离', async () => withApp(async ({ app, repository }) => {
  const project = await createProject(app);
  const other = await createProject(app, '另一合成项目');
  const payload = { requestId: 'actual-input', purpose: 'discuss', text: '请核对这条合成需求。' };
  const accepted = await injectHttp(app, post(`/api/v1/projects/${project.id}/messages`, payload));
  const { taskId } = accepted.json().data;
  await waitFor(() => repository.getTask(taskId)?.state === 'succeeded');
  const url = (id) => `/api/v1/tasks/${taskId}/ai-input?projectId=${id}`;
  const actual = await injectHttp(app, { method: 'GET', url: url(project.id) });
  assert.equal(actual.statusCode, 200);
  assert.deepEqual(actual.json().data.turns, []);
  const denied = await injectHttp(app, { method: 'GET', url: url(other.id) });
  assert.equal(denied.statusCode, 404);
}));

async function createProject(app, title = 'HTTP 测试项目') {
  const response = await injectHttp(app, post('/api/v1/projects', { title, brief: '合成需求内容' }));
  assert.equal(response.statusCode, 201);
  return response.json().data;
}

test('Host and Origin checks reject non-local requests', async () => withApp(async ({ app }) => {
  const badHost = await injectHttp(app, {
    method: 'GET', url: '/api/v1/projects', headers: { host: 'attacker.example' },
  });
  assert.equal(badHost.statusCode, 403);

  const badOrigin = await injectHttp(app, {
    method: 'POST', url: '/api/v1/projects', headers: { origin: 'https://attacker.example' },
    payload: { title: '外部来源', brief: '拒绝跨来源写入请求' },
  });
  assert.equal(badOrigin.statusCode, 403);
}));

test('Fastify enforces the 1 MiB JSON body limit', async () => withApp(async ({ app }) => {
  const response = await injectHttp(app, post('/api/v1/projects', {
    title: 'oversized', brief: 'x'.repeat(1_048_600),
  }));
  assert.equal(response.statusCode, 413);
  assert.equal(response.json().error.code, 'VALIDATION_FAILED');
}));

test('项目菜单可发送无请求体的删除请求，同源检查仍生效', async () => withApp(async ({ app, repository }) => {
  const project = await createProject(app, '待删除合成项目');
  const other = await createProject(app, '保留合成项目');
  const root = repository.getProjectRoot(project.id);
  await writeFile(repository.getNewArtifactPath(project.id, 'source/sample.txt'), '合成文件');
  const keptFile = repository.getNewArtifactPath(other.id, 'source/sample.txt');
  await writeFile(keptFile, '保留文件');
  const url = `/api/v1/projects/${project.id}`;
  const host = '127.0.0.1:17860';
  // 模拟项目菜单的 fetch，不经过自动补齐 JSON 请求头的测试助手。
  const remove = (origin) => app.inject({ method: 'DELETE', url, headers: { host, origin } });
  assert.equal((await remove('https://example.invalid')).statusCode, 403);
  await access(root);
  assert.equal((await remove(`http://${host}`)).statusCode, 204);
  assert.equal(repository.getProject(project.id), null);
  assert.equal(repository.getSettings(`project:${project.id}`), null);
  await assert.rejects(access(root), { code: 'ENOENT' });
  assert.equal(await readFile(keptFile, 'utf8'), '保留文件');
}));

async function waitFor(predicate) {
  const end = Date.now() + 1_000;
  while (Date.now() < end) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(predicate(), true, '状态在限定时间内没有完成');
}

test('一批补充只发起一次分析，按原编号更新条目并保留未提交的项', async () => {
  let calls = 0;
  await withApp(async ({ app, repository }) => {
    const project = (await injectHttp(app, post('/api/v1/projects', { title: '批量补充', brief: '合成需求', scopeReview: true }))).json().data;
    const base = `/api/v1/projects/${project.id}`;
    const read = async () => (await injectHttp(app, { url: base + '/scope' })).json().data;
    const items = ['r-first', 'r-second', 'r-third'].map((id, index) => ({
      id, text: `需求 ${index + 1}`, system: '现有功能', demonstration: '操作', outcome: '结果', question: '如何处理？',
      recommendation: '建议内容', excluded: false, origin: 'analysis', sourceRef: null,
    }));
    repository.saveScope(project.id, { items, confirmedToken: null });
    const before = await read();
    const payload = { purpose: 'requirements', text: '批量更新需求表', scopeToken: before.editToken, requestId: 'batch',
      scopeAnswers: [{ id: items[0].id, answer: '采纳建议' }, { id: items[1].id, answer: '自定义回复' }] };
    const send = (body) => injectHttp(app, post(base + '/messages', body));
    assert.equal((await send({ ...payload, scopeToken: 'old' })).statusCode, 409);
    const accepted = await send(payload);
    assert.equal(accepted.statusCode, 202, accepted.body);
    const { taskId } = accepted.json().data;
    await waitFor(() => repository.getTask(taskId)?.state === 'succeeded');
    assert.equal((await send(payload)).json().data.taskId, taskId);
    assert.equal(calls, 1);
    const after = await read();
    assert.deepEqual(after.items.map(({ id, system, question }) => [id, system, question]), [
      ['r-first', '整理后的功能 1', ''], ['r-second', '整理后的功能 2', ''], ['r-third', '现有功能', '如何处理？'],
    ]);
    const failed = await send({ ...payload, requestId: 'incomplete', scopeToken: after.editToken,
      scopeAnswers: [{ id: 'r-third', answer: '补充第三项' }] });
    assert.equal(failed.statusCode, 202, failed.body);
    const failedId = failed.json().data.taskId;
    await waitFor(() => repository.getTask(failedId)?.state === 'failed');
    assert.equal(repository.getTask(failedId).error.code, 'OUTPUT_INVALID');
    assert.deepEqual((await read()).items, after.items);
    assert.equal((await read()).retryScopeTaskId, failedId);
    const snapshot = repository.getScope(project.id);
    repository.saveScope(project.id, { ...snapshot, items: snapshot.items.map((row) =>
      row.id === 'r-third' ? { ...row, question: '更新后的问题？' } : row) });
    assert.equal((await read()).retryScopeTaskId, null);
    assert.equal((await send({ requestId: 'scope-changed', retryScopeTaskId: failedId })).statusCode, 409);
    repository.saveScope(project.id, snapshot);
    const retry = () => send({ requestId: 'retry', retryScopeTaskId: failedId });
    const recovered = await retry();
    assert.equal(recovered.statusCode, 202, recovered.body);
    await waitFor(() => repository.getTask(recovered.json().data.taskId)?.state === 'succeeded');
    assert.equal((await retry()).json().data.taskId, recovered.json().data.taskId);
    assert.equal(calls, 3);
    assert.equal((await read()).retryScopeTaskId, null);
    assert.equal((await send({ requestId: 'stale', retryScopeTaskId: failedId })).statusCode, 409);
  }, async (input) => {
    calls++;
    if (calls === 2) return { ...result, delivery: { kind: 'requirements', items: [] } };
    if (calls === 3) {
      assert.deepEqual(input.scopeItemIds, ['r-third']);
      assert.match(input.context.messages.at(-1).text, /补充第三项/);
      return { ...result, delivery: { kind: 'requirements', items: [{
        id: 'r-third', text: '需求 3', system: '功能', demonstration: '操作', outcome: '结果', question: '',
      }] } };
    }
    assert.deepEqual(input.scopeItemIds, ['r-first', 'r-second']);
    assert.match(input.context.messages.at(-1).text, /采纳建议[\s\S]+自定义回复/);
    return { ...result, delivery: { kind: 'requirements', items: input.scopeItemIds.map((id, index) => ({
      id, text: `需求 ${index + 1}`, system: `整理后的功能 ${index + 1}`, demonstration: '操作', outcome: '结果', question: '', recommendation: '',
    })) } };
  });
});

test('消息重复提交复用同一任务；相同 requestId 的不同载荷返回冲突', async () => withApp(async ({ app, repository, tasks }) => {
  const project = await createProject(app);
  const message = { requestId: 'click-1', purpose: 'discuss', text: '请先梳理业务流程。' };
  const first = await injectHttp(app, post(`/api/v1/projects/${project.id}/messages`, message));
  assert.equal(first.statusCode, 202);
  const accepted = first.json().data;

  const repeated = await injectHttp(app, post(`/api/v1/projects/${project.id}/messages`, { ...message }));
  assert.equal(repeated.statusCode, 202);
  assert.equal(repeated.json().data.taskId, accepted.taskId);

  const conflict = await injectHttp(app, post(`/api/v1/projects/${project.id}/messages`, { ...message, text: '改成另一段内容。' }));
  assert.equal(conflict.statusCode, 409);
  assert.equal(conflict.json().error.code, 'REQUEST_CONFLICT');

  await tasks.wait(accepted.taskId);
  await waitFor(() => repository.getTask(accepted.taskId)?.state === 'succeeded');
  const messages = repository.listMessages(accepted.conversationId);
  assert.equal(messages.filter((item) => item.role === 'user').length, 1);
  assert.equal(messages.filter((item) => item.role === 'assistant').length, 1);
}));

test('项目文件读取按项目 ID 限定；另一项目的成果返回 404', async () => withApp(async ({ app, repository }) => {
  const first = await createProject(app, '项目甲');
  const second = await createProject(app, '项目乙');
  const relativePath = 'source/readme.txt';
  const filePath = repository.getNewArtifactPath(second.id, relativePath);
  await writeFile(filePath, '乙项目私有内容', 'utf8');
  repository.registerArtifact({
    id: 'a-private', projectId: second.id, taskId: null, kind: 'source', relativePath,
    mime: 'text/plain; charset=utf-8', bytes: 0, state: 'available', metadata: {}, createdAt: new Date().toISOString(),
  });

  const missingScope = await injectHttp(app, { method: 'GET', url: '/api/v1/artifacts/a-private/content' });
  assert.equal(missingScope.statusCode, 422);
  assert.equal(missingScope.json().error.field, 'projectId');

  const denied = await injectHttp(app, { method: 'GET', url: `/api/v1/artifacts/a-private/content?projectId=${first.id}` });
  assert.equal(denied.statusCode, 404);
  assert.equal(denied.json().error.code, 'VALIDATION_FAILED');

  const allowed = await injectHttp(app, { method: 'GET', url: `/api/v1/artifacts/a-private/content?projectId=${second.id}` });
  assert.equal(allowed.statusCode, 200);
  assert.equal(allowed.body, '乙项目私有内容');
  assert.equal(await readFile(filePath, 'utf8'), '乙项目私有内容');
}));
