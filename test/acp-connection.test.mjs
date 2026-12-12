import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { STORE_SCHEMA_SQL } from '../dist-server/store/schema.js';
import { createStudio } from '../server/studio.mjs';
import { injectHttp } from '../test-support/http-inject.mjs';

test('ACP 配置保留旧项目与会话，凭据独立，完整检查失败时无法绑定项目', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'studio-acp-config-'));
  const file = join(root, 'studio.sqlite');
  const database = new DatabaseSync(file);
  database.exec(STORE_SCHEMA_SQL.replace(", 'acp'", ''));
  database.exec("INSERT INTO connection VALUES ('old', '旧外部连接', 'external', NULL, NULL, NULL, NULL, '{}', 1, 'now', 'now')");
  database.exec("INSERT INTO project VALUES ('p-old', '旧项目', '简介', 'draft', 'old', NULL, NULL, 'now', 'now')");
  database.exec("INSERT INTO conversation VALUES ('c-old', 'p-old', 'old', '旧原生会话', NULL, 'now', 'now')");
  database.close();

  const credentials = new Map();
  const probes = [];
  const studio = await createStudio({ dataRoot: root, acpAdapter: {
    async probe(connection, options) {
      probes.push({ connection, options });
      return { available: false, status: options.full ? 'failed' : 'startup', version: '1.0.0', detail: '合成检查',
        capabilities: { streamText: false, resume: false, cancel: false, tools: false, structuredOutput: false, purposes: [] } };
    },
  }, credentialStorage: {
    async get(ref) { return credentials.get(ref) ?? null; },
    async put(ref, value) { credentials.set(ref, value); },
    async delete(ref) { credentials.delete(ref); },
  } });
  t.after(async () => { await studio.close(); await rm(root, { recursive: true, force: true }); });
  const send = (method, url, payload, headers) => injectHttp(studio.app, { method, url, payload, headers });
  const types = (await send('GET', '/api/v1/agent-types')).json().data;
  assert.ok(types.some(({ id, kind }) => id === 'codex-acp' && kind === 'acp'));
  const response = await send('POST', '/api/v1/connections', {
    kind: 'acp', name: '合成 Qoder', agentId: 'qoder', authMethod: 'key', apiKey: 'fixture-secret',
  });
  assert.equal(response.statusCode, 201, response.body);
  assert.doesNotMatch(response.body, /fixture-secret|credentialRef/);
  const { id, selectable, credentialConfigured } = response.json().data;
  assert.equal(selectable, false);
  assert.equal(credentialConfigured, true);
  assert.equal((await send('POST', '/api/v1/connections/' + id + '/probe', {})).json().data.status, 'startup');
  assert.equal((await send('POST', '/api/v1/connections/' + id + '/probe', { full: true })).json().data.status, 'failed');
  assert.deepEqual(probes.map(({ options }) => options.full), [false, true]);
  assert.equal(probes[1].connection.credential, 'fixture-secret');
  const global = await send('GET', '/api/v1/new-project-connection');
  assert.equal((await send('PUT', '/api/v1/new-project-connection', { connectionId: id }, { 'if-match': global.headers.etag })).statusCode, 422);
  assert.equal((await send('PATCH', '/api/v1/connections/' + id, { authMethod: 'cli' })).json().data.credentialConfigured, false);
  assert.equal(credentials.size, 0);
  const reopened = new DatabaseSync(file);
  try {
    assert.equal(reopened.prepare('SELECT native_session_ref FROM conversation WHERE id = ?').get('c-old').native_session_ref, '旧原生会话');
    assert.equal(reopened.prepare('SELECT connection_id FROM project WHERE id = ?').get('p-old').connection_id, 'old');
    assert.equal(reopened.prepare('PRAGMA foreign_key_check').all().length, 0);
  } finally {
    reopened.close();
  }
});

test('ACP 完整检查一次即可设为项目默认，重启保留，换启动路径后须复查', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'studio-acp-ready-'));
  const capabilities = { streamText: true, resume: true, cancel: true, tools: true, structuredOutput: true,
    purposes: ['discuss', 'requirements', 'system', 'plan'] };
  const checks = { startup: true, structuredOutput: true, tools: true };
  const acpAdapter = { async probe(_connection, { full }) {
    return { available: full, status: full ? 'ready' : 'startup', version: '2.189.0', detail: '合成检查', checks, capabilities };
  } };
  let studio = await createStudio({ dataRoot: root, acpAdapter });
  t.after(async () => { await studio.close(); await rm(root, { recursive: true, force: true }); });
  const send = (method, url, payload, headers) => injectHttp(studio.app, { method, url, payload, headers });
  const added = await send('POST', '/api/v1/connections', { kind: 'acp', name: '合成 WorkBuddy', agentId: 'workbuddy' });
  assert.equal(added.statusCode, 201, added.body);
  const { id } = added.json().data;
  const state = async () => (await send('GET', '/api/v1/connections')).json().data.find((item) => item.id === id);
  assert.ok((await send('GET', '/api/v1/connections')).json().data.every((item) => item.id !== 'codex-local'));
  const now = new Date().toISOString();
  studio.repository.saveConnection({ id: 'codex-local', name: '本机 Codex', kind: 'codex_app_server', provider: 'codex',
    model: null, baseUrl: null, credentialRef: null, options: {}, enabled: true, createdAt: now, updatedAt: now });
  assert.equal((await send('GET', '/api/v1/connections')).json().data.find((item) => item.id === 'codex-local').selectable, false);
  await send('POST', '/api/v1/connections/' + id + '/probe', {});
  assert.equal((await state()).selectable, false);
  await send('POST', '/api/v1/connections/' + id + '/probe', { full: true });
  assert.equal((await state()).selectable, true);
  const global = await send('GET', '/api/v1/new-project-connection');
  assert.equal((await send('PUT', '/api/v1/new-project-connection', { connectionId: 'codex-local' },
    { 'if-match': global.headers.etag })).statusCode, 422);
  const updated = await send('PUT', '/api/v1/new-project-connection', { connectionId: id }, { 'if-match': global.headers.etag });
  assert.equal(updated.statusCode, 200, updated.body);
  await studio.close();
  studio = await createStudio({ dataRoot: root, acpAdapter });
  assert.equal((await state()).lastProbe.version, '2.189.0');
  assert.equal((await state()).selectable, true);
  const created = await send('POST', '/api/v1/projects', { title: '合成项目', brief: '验证默认连接' });
  assert.equal(created.statusCode, 201, created.body);
  assert.equal(created.json().data.connectionId, id);
  const renamed = await send('PATCH', '/api/v1/connections/' + id, { name: '已改名' });
  assert.equal(renamed.json().data.selectable, true);
  const changed = await send('PATCH', '/api/v1/connections/' + id, { executablePath: join(root, 'codebuddy.exe') });
  assert.equal(changed.json().data.selectable, false);
});
