import assert from 'node:assert/strict';
import { access, chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { delimiter, dirname, join } from 'node:path';
import { test } from 'node:test';
import { createStudio } from '../server/studio.mjs';
import { injectHttp } from '../test-support/http-inject.mjs';

test('发现接口只报告有效 ACP 入口，按 PATH 顺序选择并且不启动 Agent', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'studio-acp-discovery-'));
  const first = join(root, 'first');
  const second = join(root, 'second');
  const appData = join(root, 'appdata');
  const npm = join(appData, 'npm');
  const marker = join(root, 'agent-started');
  const windows = process.platform === 'win32';
  const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === 'path') ?? 'PATH';
  const originalPath = process.env[pathKey];
  const originalAppData = process.env.APPDATA;
  let studio;
  t.after(async () => {
    await studio?.close();
    if (originalPath === undefined) delete process.env[pathKey]; else process.env[pathKey] = originalPath;
    if (originalAppData === undefined) delete process.env.APPDATA; else process.env.APPDATA = originalAppData;
    await rm(root, { recursive: true, force: true });
  });
  process.env[pathKey] = join(root, 'empty');
  process.env.APPDATA = appData;

  async function file(path, body = '') {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, body);
    await chmod(path, 0o755);
    return path;
  }
  async function shim(folder, command, packageName, entry, installedName = packageName) {
    const packageRoot = join(folder, 'node_modules', packageName);
    await file(join(packageRoot, 'package.json'), JSON.stringify({ name: installedName, bin: { [command]: entry } }));
    await file(join(packageRoot, entry), `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'started');`);
    return file(join(folder, command + '.cmd'));
  }

  let credentialReads = 0;
  studio = await createStudio({ dataRoot: join(root, 'data'), credentialStorage: {
    async get() { credentialReads++; return null; },
  } });
  const send = (url, headers) => injectHttp(studio.app, { method: 'POST', url, headers, payload: {} });
  const discover = async () => {
    const response = await send('/api/v1/agent-types/discover');
    assert.equal(response.statusCode, 200, response.body);
    return Object.fromEntries(response.json().data.map(({ agentId, status, executablePath }) =>
      [agentId, { status, executablePath }]));
  };
  const before = (await injectHttp(studio.app, { url: '/api/v1/connections' })).json().data;
  const empty = await discover();
  const { 'codex-acp': codex, ...external } = empty;
  assert.deepEqual(codex, { status: 'found', executablePath: createRequire(import.meta.url).resolve('@agentclientprotocol/codex-acp') });
  assert.equal(Object.keys(external).length, 6);
  assert.ok(Object.values(external).every(({ status, executablePath }) => status === 'not_found' && executablePath === null));

  const suffix = windows ? '.exe' : '';
  const qoder = await file(join(first, 'qoder' + suffix));
  const secondQoder = await file(join(second, 'qoder' + suffix));
  await file(join(first, 'claude' + suffix));
  await mkdir(join(first, 'agy' + suffix));
  process.env[pathKey] = [windows ? `"${first}"` : first, second, 'relative'].join(delimiter);
  let workbuddy;
  if (windows) {
    const packageName = '@tencent-ai/codebuddy-code';
    await shim(first, 'codebuddy', packageName, '../outside.cjs');
    await shim(second, 'codebuddy', packageName, 'index.cjs', 'other-package');
    workbuddy = await shim(npm, 'codebuddy', packageName, 'index.cjs');
  }

  const found = await discover();
  assert.deepEqual(found.qoder, { status: 'found', executablePath: qoder });
  assert.deepEqual(found.claude, { status: 'not_found', executablePath: null });
  assert.deepEqual(found.antigravity, { status: 'not_found', executablePath: null });
  if (windows) {
    assert.deepEqual(found.workbuddy, { status: 'found', executablePath: workbuddy });
    process.env[pathKey] = [first.slice(2), second].join(delimiter);
    assert.deepEqual((await discover()).qoder, { status: 'found', executablePath: secondQoder });
  }
  assert.equal((await send('/api/v1/agent-types/discover', { origin: 'http://example.com' })).statusCode, 403);
  assert.equal((await send('/api/v1/agent-types/discover', { host: 'example.com' })).statusCode, 403);
  assert.deepEqual((await injectHttp(studio.app, { url: '/api/v1/connections' })).json().data, before);
  assert.equal(credentialReads, 0);
  await assert.rejects(access(marker), { code: 'ENOENT' });
});
