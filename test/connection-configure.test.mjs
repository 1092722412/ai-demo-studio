import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createStudio } from '../server/studio.mjs';
import { injectHttp } from '../test-support/http-inject.mjs';

const cli = { kind: 'acp', agentId: 'workbuddy', name: '合成 CLI', authMethod: 'cli' };
const pi = { kind: 'api_key', provider: 'deepseek', model: 'deepseek-flash', name: '合成 Pi', apiKey: 'synthetic-key' };
const ready = {
  available: true, status: 'ready', version: '1.0', detail: '已连接',
  checks: { startup: true, structuredOutput: true, tools: true },
  capabilities: { streamText: true, resume: true, cancel: true, tools: true, structuredOutput: true, purposes: ['discuss'] },
};

async function setup(t) {
  const dataRoot = await mkdtemp(join(tmpdir(), 'studio-configure-'));
  const keys = new Map();
  const calls = [];
  const options = {
    dataRoot,
    credentialStorage: {
      async put(ref, key) { keys.set(ref, key); },
      async get(ref) { return keys.get(ref) ?? null; },
      async delete(ref) { keys.delete(ref); },
    },
    acpAdapter: { async probe(connection, { full }) {
      calls.push({ connection, full });
      return options.result;
    } },
    result: ready,
  };
  let studio = await createStudio(options);
  t.after(async () => { await studio.close(); await rm(dataRoot, { recursive: true, force: true }); });
  const send = (method, path, payload, headers) => injectHttp(studio.app, { method, url: '/api/v1/' + path, payload, headers });
  const configure = (input) => send('POST', 'connections/configure', input);
  async function holdProbe(input) {
    const count = calls.length;
    const pending = Promise.withResolvers();
    options.result = pending.promise;
    const response = configure(input);
    for (let i = 0; i < 100 && calls.length === count; i++) await delay(10);
    assert.equal(calls.length, count + 1);
    return { response, finish: pending.resolve };
  }
  const save = async (input) => {
    const response = await configure(input);
    assert.equal(response.statusCode, 200, response.body);
    assert.doesNotMatch(response.body, /synthetic-key|credentialRef/);
    return response.json().data;
  };
  return { options, keys, calls, send, configure, save, holdProbe,
    list: async () => (await send('GET', 'connections')).json().data,
    async restart() { await studio.close(); studio = await createStudio(options); },
  };
}

test('一键连接只验证一次，首个默认可建项目，重启和改名不重复调用', async (t) => {
  const { save, calls, send, restart, list } = await setup(t);
  const unbound = (await send('POST', 'projects', { title: '旧项目', brief: '没有单独设置连接', connectionId: null })).json().data;
  assert.equal(unbound.connectionId, null);
  const first = await save(cli);
  assert.equal(first.newProjectConnection.connectionId, first.connection.id);
  assert.equal((await send('GET', 'projects/' + unbound.id)).json().data.connectionId, first.connection.id);
  const project = (await send('POST', 'projects', { title: '合成项目', brief: '使用默认连接' })).json().data;
  assert.equal(project.connectionId, first.connection.id);
  const second = await save(pi);
  assert.equal(second.newProjectConnection.connectionId, first.connection.id);
  await restart();
  assert.equal((await send('GET', 'projects/' + unbound.id)).json().data.connectionId, first.connection.id);
  assert.deepEqual((await list()).map((x) => x.lastProbe.status), ['ready', 'ready']);
  for (const { connection } of [first, second]) {
    const result = await save({ connectionId: connection.id, name: '改名' });
    assert.equal(result.connection.lastProbe.status, 'ready');
    assert.equal(result.connection.selectable, true);
  }
  assert.deepEqual(calls.map((c) => c.full), [true, true]);
  assert.equal((await send('GET', 'projects/' + project.id)).json().data.currentConversationId, project.currentConversationId);
});

test('验证失败不创建连接、不改凭据，重试复用已保存密钥，修改服务不能复用密钥', async (t) => {
  const { save, calls, keys, configure, list, options } = await setup(t);
  options.result = { ...ready, status: 'auth_required', available: false, detail: pi.apiKey };
  const failed = await configure(pi);
  assert.equal(failed.statusCode, 401);
  assert.doesNotMatch(failed.body, /synthetic-key/);
  assert.equal(keys.size, 0);
  assert.deepEqual(await list(), []);
  options.result = ready;
  const { connection } = await save(pi);
  const connectionId = connection.id;
  options.result = { ...ready, checks: { ...ready.checks, tools: false } };
  assert.equal((await configure({ connectionId, apiKey: 'wrong', model: 'other' })).statusCode, 422);
  assert.deepEqual(await list(), [connection]);
  assert.deepEqual([...keys.values()], [pi.apiKey]);
  assert.equal((await configure({ connectionId, baseUrl: 'https://other.example' })).statusCode, 422);
  options.result = ready;
  await save({ connectionId, reconnect: true });
  assert.equal(calls.length, 4);
  assert.equal(calls.at(-1).connection.credential, pi.apiKey);
  assert.equal((await list()).length, 1);
});

test('新凭据写入失败保留旧设置，提交后清理失败仍返回已保存并在重启后重试', async (t) => {
  const { save, configure, keys, options, calls, list, restart } = await setup(t);
  const previous = await save(pi);
  const connectionId = previous.connection.id;
  const [oldRef] = keys.keys();
  const { put, delete: remove } = options.credentialStorage;
  const replacement = { connectionId, name: '更换密钥', apiKey: 'synthetic-replacement' };
  options.credentialStorage.put = async (ref, value) => {
    await put(ref, value);
    throw new Error('模拟写入中断 ' + value);
  };
  const failed = await configure(replacement);
  assert.equal(failed.statusCode, 503);
  assert.doesNotMatch(failed.body, /synthetic-replacement|ai-demo-studio:/);
  assert.deepEqual(await list(), [previous.connection]);
  assert.deepEqual([...keys], [[oldRef, pi.apiKey]]);
  options.credentialStorage.put = put;
  options.credentialStorage.delete = async (ref) => { throw new Error('模拟删除失败 ' + ref); };
  const changed = await save(replacement);
  assert.equal(changed.connection.name, replacement.name);
  assert.equal(changed.connection.credentialConfigured, true);
  assert.equal(changed.connection.credentialCleanupPending, true);
  assert.equal(changed.newProjectConnection.connectionId, connectionId);
  assert.doesNotMatch(JSON.stringify(changed), /synthetic-replacement|ai-demo-studio:/);
  assert.deepEqual(await list(), [changed.connection]);
  assert.equal(keys.size, 2);
  await restart();
  assert.deepEqual(await list(), [changed.connection]);
  await save({ connectionId, reconnect: true });
  assert.equal(calls.at(-1).connection.credential, replacement.apiKey);
  const deleted = [];
  options.credentialStorage.delete = async (ref) => { deleted.push(ref); await remove(ref); };
  await restart();
  assert.ok(!(await list())[0].credentialCleanupPending);
  assert.deepEqual([...keys.values()], [replacement.apiKey]);
  await restart();
  assert.ok(!(await list())[0].credentialCleanupPending);
  assert.deepEqual(deleted, [oldRef]);
});

test('同一入口并发连接只验证一次，未登录可重试，过期编辑不覆盖新配置', async (t) => {
  const { save, configure, calls, options, list, holdProbe } = await setup(t);
  const { response, finish } = await holdProbe(cli);
  assert.equal((await configure(cli)).statusCode, 409);
  finish({ ...ready, status: 'auth_required', available: false });
  assert.match((await response).json().error.message, /登录/);
  assert.deepEqual(await list(), []);
  options.result = ready;
  const { connection } = await save(cli);
  assert.equal((await configure(cli)).statusCode, 409);
  assert.equal((await configure({ connectionId: connection.id, updatedAt: 'old', name: '旧编辑' })).statusCode, 409);
  assert.equal(calls.length, 2);
  assert.deepEqual(await list(), [connection]);
});

test('重新启用旧 Pi 时验证，保留验证期间用户选择的默认连接', async (t) => {
  const { send, holdProbe, calls } = await setup(t);
  const add = async (enabled) => (await send('POST', 'connections', { ...pi, enabled })).json().data;
  const disabled = await add(false);
  const selected = await add(true);
  const settings = await send('GET', 'new-project-connection');
  const { response, finish } = await holdProbe({ connectionId: disabled.id, enabled: true });
  const changed = await send('PUT', 'new-project-connection', { connectionId: selected.id }, { 'if-match': settings.headers.etag });
  assert.equal(changed.statusCode, 200);
  finish(ready);
  const saved = (await response).json().data;
  assert.equal(saved.newProjectConnection.connectionId, selected.id);
  assert.equal(saved.connection.lastProbe.status, 'ready');
  assert.equal(calls.length, 1);
});

test('验证期间另一次编辑已保存时，放弃迟到结果并回收新凭据', async (t) => {
  const { send, save, holdProbe, list, keys } = await setup(t);
  const { connection } = await save(pi);
  const { response, finish } = await holdProbe({ connectionId: connection.id, apiKey: 'new-key' });
  const changed = await send('PATCH', 'connections/' + connection.id, { name: '并发编辑' });
  assert.equal(changed.statusCode, 200);
  finish(ready);
  assert.equal((await response).statusCode, 409);
  assert.deepEqual(await list(), [changed.json().data]);
  assert.deepEqual([...keys.values()], [pi.apiKey]);
});

test('旧 Pi 仅改名不扣额度，主动连接后持久化，旧接口更换密钥清除验证', async (t) => {
  const { send, save, calls, list } = await setup(t);
  const { id } = (await send('POST', 'connections', pi)).json().data;
  const renamed = await save({ connectionId: id, name: '旧 Pi' });
  assert.equal(renamed.connection.lastProbe, null);
  assert.equal(renamed.newProjectConnection.connectionId, null);
  assert.equal(calls.length, 0);
  await save({ connectionId: id, reconnect: true });
  assert.equal((await list())[0].lastProbe.status, 'ready');
  await send('PATCH', 'connections/' + id, { apiKey: 'updated' });
  assert.equal((await list())[0].lastProbe, null);
});

test('外部 Agent 切换认证和路径前先验证，失败时不清除原密钥', async (t) => {
  const { save, configure, keys, options, calls, list } = await setup(t);
  const { connection } = await save({ ...cli, agentId: 'qoder', authMethod: 'key', apiKey: pi.apiKey });
  assert.equal(calls[0].connection.credential, pi.apiKey);
  const change = { connectionId: connection.id, authMethod: 'cli', executablePath: 'updated-path' };
  options.result = { ...ready, status: 'failed', available: false, detail: 'CLI 版本检测失败。' };
  assert.equal((await configure(change)).statusCode, 422);
  assert.equal(calls[1].connection.credential, null);
  assert.deepEqual(await list(), [connection]);
  assert.deepEqual([...keys.values()], [pi.apiKey]);
  options.result = { ...ready, version: '2.0' };
  const saved = await save(change);
  assert.equal(saved.connection.lastProbe.version, '2.0');
  assert.equal(keys.size, 0);
});
