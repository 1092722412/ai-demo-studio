import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHttpApp } from '../dist-server/http.js';
import { createCredentialService } from '../dist-server/credentials.js';
import { initializeStore } from '../dist-server/store/repository.js';
import { injectHttp } from '../test-support/http-inject.mjs';

const capabilities = { purposes: ['discuss'], tools: false, structuredOutput: false, streamText: true, resume: false, cancel: false };

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'studio-credentials-'));
  const repository = await initializeStore(directory);
  const entries = new Map();
  const deleted = [];
  const fake = {
    async put(ref, value) { entries.set(ref, value); },
    async get(ref) { return entries.get(ref) ?? null; },
    async delete(ref) { entries.delete(ref); deleted.push(ref); },
  };
  let rejectedWrite = false;
  const proxied = new Proxy(repository, { get(target, key) {
    if (key === 'transaction') return (work) => target.transaction(() => work(proxied));
    if (key === 'saveConnection') return (record) => {
      if (rejectedWrite) throw new Error('合成保存失败');
      return target.saveConnection(record);
    };
    const value = target[key];
    return typeof value === 'function' ? value.bind(target) : value;
  } });
  let received = null;
  const app = createHttpApp({ repository: proxied, tasks: {}, credentialStorage: fake, connectionProbes: { api_key: {
    async probe(connection) {
      received = connection.credential;
      return { available: true, capabilities, detail: String(connection.credential) };
    },
  } } });
  t.after(async () => {
    await app.close();
    repository.close();
    await rm(directory, { recursive: true, force: true });
  });
  const call = (method, url, payload) => method === 'DELETE' && payload === undefined
    ? app.inject({ method, url, headers: { host: '127.0.0.1:17860', origin: 'http://127.0.0.1:17860' } })
    : injectHttp(app, { method, url, ...(payload === undefined ? {} : { payload }) });
  return { repository, directory, call, entries, deleted, fake, received: () => received, rejectWrite: () => { rejectedWrite = true; } };
}

test('连接 HTTP 只公开凭据状态，probe 读取凭据且不回显', async (t) => {
  const { repository, directory, call, entries, deleted, received } = await fixture(t);
  const marker = randomUUID();
  const created = await call('POST', '/api/v1/connections', { name: '合成连接', kind: 'api_key', apiKey: marker });
  assert.equal(created.statusCode, 201);
  const { id, credentialConfigured } = created.json().data;
  assert.equal(credentialConfigured, true);
  const path = '/api/v1/connections/' + id;
  const ref = repository.getConnection(id).credentialRef;
  const probe = await call('POST', path + '/probe', {});
  assert.equal(probe.json().data.available, true);
  assert.equal(received() === marker, true);
  const listed = await call('GET', '/api/v1/connections');
  assert.equal(listed.json().data.find((item) => item.id === id).lastProbe.available, true);
  const project = await call('POST', '/api/v1/projects', { title: '合成项目', brief: '合成输入', connectionId: id });
  const projectId = project.json().data.id;
  const artifacts = await call('GET', '/api/v1/projects/' + projectId + '/artifacts');
  const config = await call('GET', '/api/v1/projects/' + projectId + '/settings');
  for (const response of [created, probe, listed, project, artifacts, config]) {
    assert.equal(response.body.includes(marker) || response.body.includes(ref), false);
  }
  const task = { id: 't-active', projectId, connectionId: id, kind: 'ai', purpose: 'discuss',
    state: 'running', phase: 'running', input: {}, requestId: 'synthetic', request: {}, createdAt: new Date().toISOString() };
  repository.saveTask(task);
  repository.appendEvent({ taskId: task.id, type: 'task.started', payload: { state: 'running' }, createdAt: task.createdAt });
  assert.equal((await call('PATCH', path, { apiKey: randomUUID() })).statusCode, 409);
  assert.equal((await call('DELETE', path + '/credential')).statusCode, 409);
  repository.transaction((tx) => {
    tx.saveTask({ ...task, state: 'succeeded' });
    tx.appendEvent({ taskId: task.id, type: 'task.succeeded', payload: {}, createdAt: task.createdAt });
  });
  assert.equal((await call('GET', '/api/v1/tasks/' + task.id + '/events')).body.includes(marker), false);
  for (const file of (await readdir(directory)).filter((name) => name.startsWith('studio.sqlite'))) {
    assert.equal((await readFile(join(directory, file))).includes(marker), false);
  }
  assert.equal((await call('PATCH', path, { apiKey: '' })).statusCode, 422);
  const changed = await call('PATCH', path, { apiKey: randomUUID() });
  assert.equal(changed.statusCode, 200);
  assert.equal(entries.has(ref), false);
  assert.equal(deleted.length, 1);
  assert.equal((await call('DELETE', path + '/credential')).statusCode, 204);
  assert.equal(entries.size, 0);
  assert.equal((await call('POST', path + '/probe', {})).statusCode, 401);
});

test('连接保存失败回收新凭据并保留原引用', async (t) => {
  const { repository, call, entries, deleted, rejectWrite } = await fixture(t);
  const first = randomUUID();
  const response = await call('POST', '/api/v1/connections', { name: '合成连接', kind: 'api_key', apiKey: first });
  const id = response.json().data.id;
  const previous = repository.getConnection(id).credentialRef;
  rejectWrite();
  const next = randomUUID();
  const failed = await call('PATCH', '/api/v1/connections/' + id, { apiKey: next });
  assert.equal(failed.statusCode, 503);
  assert.equal(failed.body.includes(next), false);
  assert.equal(entries.size, 1);
  assert.equal(entries.get(previous) === first, true);
  assert.equal(deleted.length, 1);
  assert.equal(repository.getConnection(id).credentialRef, previous);
});

test('清空凭据后清理失败仍返回成功，不泄露残留引用，也不再使用旧凭据', async (t) => {
  const { call, entries, fake } = await fixture(t);
  const created = await call('POST', '/api/v1/connections', { name: '合成连接', kind: 'api_key', apiKey: randomUUID() });
  const { id } = created.json().data;
  const path = '/api/v1/connections/' + id;
  fake.delete = async (ref) => { throw new Error(ref); };
  const cleared = await call('DELETE', path + '/credential');
  assert.equal(cleared.statusCode, 204);
  assert.equal(cleared.headers['x-credential-cleanup'], 'pending');
  const list = await call('GET', '/api/v1/connections');
  const item = list.json().data.find((entry) => entry.id === id);
  assert.equal(item.credentialConfigured, false);
  assert.equal(item.credentialCleanupPending, true);
  assert.doesNotMatch(list.body, /ai-demo-studio:/);
  assert.equal(entries.size, 1);
  assert.equal((await call('POST', path + '/probe', {})).statusCode, 401);
});

test('提交失败且回收失败时保留原连接，重试只删除工作台创建且已无引用的凭据', async (t) => {
  const { repository, call, entries, fake, rejectWrite, deleted } = await fixture(t);
  const first = randomUUID();
  const created = await call('POST', '/api/v1/connections', { name: '原配置', kind: 'api_key', apiKey: first });
  const { id } = created.json().data;
  const previous = repository.getConnection(id);
  rejectWrite();
  const remove = fake.delete;
  fake.delete = async () => { throw new Error('模拟回收失败'); };
  const failed = await call('PATCH', '/api/v1/connections/' + id, { name: '新配置', apiKey: randomUUID() });
  assert.equal(failed.statusCode, 503);
  assert.deepEqual(repository.getConnection(id), previous);
  assert.equal(entries.size, 2);
  const orphan = [...entries.keys()].find((key) => key !== previous.credentialRef);
  fake.delete = remove;
  repository.queueCredentialCleanup(id, previous.credentialRef);
  repository.queueCredentialCleanup(id, 'unrelated');
  repository.queueCredentialCleanup(id, 'ai-demo-studio:other:' + randomUUID());
  await createCredentialService(fake, repository).retryCleanup();
  assert.deepEqual(deleted, [orphan]);
  assert.deepEqual([...entries.values()], [first]);
});

test('模型目录只返回公开预设，不使用凭据或调用模型', async (t) => {
  const { call, received, entries } = await fixture(t);
  const response = await call('GET', '/api/v1/model-providers');
  assert.equal(response.statusCode, 200);
  const providers = response.json().data;
  for (const id of ['deepseek', 'openai', 'minimax-cn', 'moonshotai-cn', 'anthropic', 'google']) {
    assert.ok(providers.find((provider) => provider.id === id)?.models.length, id);
  }
  for (const provider of providers) {
    assert.deepEqual(Object.keys(provider).sort(), ['baseUrl', 'id', 'models', 'name']);
    assert.ok(provider.models.every((model) => model.id && model.name && model.baseUrl.startsWith('https://')));
  }
  assert.doesNotMatch(response.body, /credential|apiKey|headers|github-copilot|openai-codex/i);
  assert.equal(entries.size, 0);
  assert.equal(received(), null);
});

test('自定义协议必须提供地址，切换协议不能沿用旧密钥', async (t) => {
  const { call, received } = await fixture(t);
  const input = { kind: 'api_key', name: '合成网关', provider: 'openai-compatible',
    baseUrl: 'https://gateway.example/v1', model: 'manual-id', apiKey: randomUUID() };
  const { id } = (await call('POST', '/api/v1/connections', input)).json().data;
  for (const provider of ['openai-responses-compatible', 'anthropic-compatible']) {
    for (const change of [{ ...input, provider, baseUrl: null }, { connectionId: id, provider }]) {
      assert.equal((await call('POST', '/api/v1/connections/configure', change)).statusCode, 422);
    }
  }
  assert.equal(received(), null);
});

test('Pi 草稿可检查未保存配置，且已保存的 Key 只发往原服务', async (t) => {
  const { call, repository, entries, received } = await fixture(t);
  const draft = '/api/v1/connections/probe-draft';
  const apiKey = randomUUID();
  const fields = { provider: 'openai-compatible', model: 'sample', baseUrl: 'https://model.example/v1' };
  const count = repository.listConnections().length;
  const checked = await call('POST', draft, { ...fields, apiKey });
  assert.equal(checked.statusCode, 200, checked.body);
  assert.equal(checked.body.includes(apiKey), false);
  assert.equal(received(), apiKey);
  assert.equal(entries.size, 0);
  assert.equal(repository.listConnections().length, count);
  assert.equal((await call('POST', draft, { ...fields, baseUrl: null, apiKey })).statusCode, 422);

  const saved = (await call('POST', '/api/v1/connections', { ...fields, name: '测试接口', kind: 'api_key', apiKey })).json().data;
  const replacement = randomUUID();
  assert.equal((await call('POST', draft, { ...fields, model: 'another', connectionId: saved.id })).statusCode, 200);
  assert.equal(received(), apiKey);
  const changed = { ...fields, baseUrl: 'https://other.example/v1', connectionId: saved.id };
  assert.equal((await call('POST', draft, changed)).statusCode, 401);
  assert.equal((await call('PATCH', '/api/v1/connections/' + saved.id, { baseUrl: changed.baseUrl })).statusCode, 422);
  assert.equal((await call('POST', draft, { ...changed, apiKey: replacement })).statusCode, 200);
  assert.equal(received(), replacement);
  assert.equal(entries.size, 1);
  assert.equal(repository.getConnection(saved.id).baseUrl, fields.baseUrl);
  assert.equal((await call('GET', '/api/v1/connections')).json().data.find(({ id }) => id === saved.id).lastProbe, null);
});

test('DeepSeek 官方连接提示用 API 模型 ID，兼容网关保留原模型名', async (t) => {
  const { call, received, entries } = await fixture(t);
  const route = '/api/v1/connections/probe-draft';
  const apiKey = randomUUID();
  const draft = { provider: 'deepseek', model: 'DeepSeek-V4.1-Flash-1017', baseUrl: 'https://api.deepseek.com', apiKey };
  for (const response of [
    await call('POST', route, draft),
    await call('POST', '/api/v1/connections', { ...draft, kind: 'api_key', name: '合成 DeepSeek' }),
  ]) {
    assert.equal(response.statusCode, 422, response.body);
    assert.equal(response.json().error.field, 'model');
    assert.match(response.json().error.message, /deepseek-flash/);
  }
  assert.equal(received(), null);
  assert.equal(entries.size, 0);
  assert.equal((await call('POST', route, { ...draft, model: 'deepseek-flash', baseUrl: null })).statusCode, 200);
  assert.equal((await call('POST', route, { ...draft, provider: 'openai-compatible', baseUrl: 'https://gateway.example/v1' })).statusCode, 200);
});
