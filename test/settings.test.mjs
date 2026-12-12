import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHttpApp } from '../dist-server/http.js';
import { resolveProfile } from '../dist-server/settings.js';
import { initializeStore } from '../dist-server/store/repository.js';
import { injectHttp } from '../test-support/http-inject.mjs';

async function fixture(t, recordingOptions) {
  const root = await mkdtemp(join(tmpdir(), 'studio-settings-'));
  const repository = await initializeStore(root);
  const app = createHttpApp({ repository, tasks: {}, recordingOptions });
  t.after(async () => {
    await app.close();
    repository.close();
    await rm(root, { recursive: true, force: true });
  });
  const project = (await injectHttp(app, { method: 'POST', url: '/api/v1/projects', payload: { title: '设置工程', brief: '合成输入' } })).json().data;
  const projectPath = '/api/v1/projects/' + project.id;
  const read = (url) => injectHttp(app, { method: 'GET', url });
  const save = (url, values, token) => injectHttp(app, { method: 'PUT', url, payload: { values }, headers: token ? { 'if-match': token } : {} });
  return { root, repository, app, projectPath, read, save };
}

test('空库的全局和项目设置均自动解析完整默认配置，旧空音色也会继承', async (t) => {
  const { projectPath, read } = await fixture(t);
  for (const path of ['/api/v1/settings', projectPath + '/settings']) {
    const { values, effective, sources } = (await read(path)).json().data;
    assert.deepEqual(values, {});
    assert.deepEqual(effective, {
      moveMs: 650, preClickMs: 300,
      tts: { voice: 'zh-CN-XiaoxiaoNeural', rate: '+0%', pitch: '+0Hz', volume: '+0%' },
      subtitle: { position: 'lowerSafe', font: 'Microsoft YaHei', sizePx: 42, color: '#FFFFFF', background: '#111111', opacity: 0.82 },
      output: { fps: 30, scale: 'nativeContain', video: 'h264', audio: 'aac' },
      display: 'edgeMonitor', devtools: 'optional', capture: 'fullDesktopWithTaskbar', input: 'pyautogui', observe: 'previewReadOnly',
    });
    assert.equal(sources['tts.voice'], 'default');
  }
  assert.deepEqual(resolveProfile({ tts: { voice: null, rate: '+10%' } }, { tts: { voice: null } }).tts,
    { voice: 'zh-CN-XiaoxiaoNeural', rate: '+10%', pitch: '+0Hz', volume: '+0%' });
});

test('演示系统配色与页面风格独立保存并拒绝无效选项和旧令牌', async (t) => {
  const { app, root } = await fixture(t);
  const url = '/api/v1/demo-ui-preset';
  const initial = await injectHttp(app, { method: 'GET', url });
  assert.equal(initial.statusCode, 200, initial.body);
  const { paletteId, styleId } = initial.json().data;
  assert.deepEqual({ paletteId, styleId }, { paletteId: 'blue-white', styleId: 'classic-ledger' });
  const selected = { paletteId: 'mint', styleId: 'list-detail' };
  const save = (payload, token) => injectHttp(app, { method: 'PUT', url, payload,
    headers: token ? { 'if-match': token } : {} });
  assert.equal((await save(selected)).statusCode, 428);
  assert.equal((await save({ ...selected, styleId: 'unknown' }, initial.headers.etag)).statusCode, 422);
  assert.equal((await save({ ...selected, extra: true }, initial.headers.etag)).statusCode, 422);
  const saved = await save(selected, initial.headers.etag);
  assert.equal(saved.statusCode, 200, saved.body);
  assert.equal((await save({ ...selected, paletteId: 'dark' }, initial.headers.etag)).statusCode, 409);
  const reopened = await initializeStore(root);
  try { assert.deepEqual(reopened.getSettings('demo-ui-preset').values, selected); }
  finally { reopened.close(); }
});

test('风格预览只接受目录内的布局并以单独沙箱提供合成样例', async (t) => {
  const { read } = await fixture(t);
  const frame = await read('/demo-ui-preview?style=list-detail');
  assert.equal(frame.statusCode, 200, frame.body);
  assert.match(frame.headers['content-security-policy'], /^sandbox allow-scripts; default-src 'none';/);
  const nonce = /script-src 'nonce-([^']+)'/.exec(frame.headers['content-security-policy'])[1];
  assert.ok(frame.body.includes(`<script nonce="${nonce}">`));
  assert.match(frame.body, /data-demo-style="list-detail"/);
  assert.equal((await read('/demo-ui-preview?style=unknown')).statusCode, 422);
});

test('录制域名可保存和清除，拒绝完整网址、数字 IP 和端口', async (t) => {
  const { app, repository } = await fixture(t);
  const url = '/api/v1/recording-address';
  const read = () => injectHttp(app, { method: 'GET', url });
  const save = (hostname, token) => injectHttp(app, { method: 'PUT', url, payload: { hostname },
    headers: token ? { 'if-match': token } : {} });
  const initial = await read();
  assert.equal(initial.json().data.hostname, null);
  assert.equal((await save('ops-demo.test')).statusCode, 428);
  const saved = await save(' Ops-Demo.Test ', initial.headers.etag);
  assert.equal(saved.statusCode, 200, saved.body);
  assert.equal(saved.json().data.hostname, 'ops-demo.test');
  for (const hostname of ['127.0.0.2', 'https://demo.test', 'demo.test:8000', 'demo.test/path']) {
    assert.equal((await save(hostname, saved.headers.etag)).statusCode, 422);
  }
  assert.equal((await save('another.test', initial.headers.etag)).statusCode, 409);
  assert.deepEqual(repository.getSettings('global').values, {});
  assert.equal((await save('', saved.headers.etag)).json().data.hostname, null);
});

test('录制浏览器默认 Edge，可保存 Chrome 并拒绝无效路径和过期令牌', async (t) => {
  const valid = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
  const { app, repository } = await fixture(t, { resolveBrowser: async ({ executablePath }) =>
    executablePath === valid ? valid : null });
  const url = '/api/v1/recording-browser';
  const initial = await injectHttp(app, { method: 'GET', url });
  assert.equal(initial.json().data.browser, 'edge');
  assert.equal(initial.json().data.executablePath, null);
  const save = (payload, token, headers = {}) => injectHttp(app, { method: 'PUT', url, payload,
    headers: { ...(token ? { 'if-match': token } : {}), ...headers } });
  const chrome = { browser: 'chrome', executablePath: valid };
  assert.equal((await save(chrome)).statusCode, 428);
  assert.equal((await save(chrome, initial.headers.etag, { origin: 'http://example.test' })).statusCode, 403);
  for (const executablePath of ['chrome.exe', 'C:\\Other\\msedge.exe', 'C:\\Other\\chrome.exe', '\\\\server\\share\\chrome.exe']) {
    assert.equal((await save({ ...chrome, executablePath }, initial.headers.etag)).statusCode, 422);
  }
  const saved = await save(chrome, initial.headers.etag);
  assert.equal(saved.statusCode, 200, saved.body);
  assert.deepEqual(repository.getSettings('recording-browser').values, chrome);
  assert.equal((await save({ ...chrome, executablePath: null }, initial.headers.etag)).statusCode, 409);
  assert.equal((await save({ ...chrome, executablePath: null }, saved.headers.etag)).json().data.executablePath, null);
});

test('演示表现整页原子保存，保留旧接口并拒绝跨区冲突和无效路径', async (t) => {
  const { app, read } = await fixture(t, { resolveBrowser: async () => null });
  const url = '/api/v1/presentation-settings/editor';
  const addressUrl = '/api/v1/recording-address';
  const browserUrl = '/api/v1/recording-browser';
  const put = (path, payload, token) => injectHttp(app, { method: 'PUT', url: path, payload,
    headers: token ? { 'if-match': token } : {} });
  const initial = await read(url);
  const body = { values: { moveMs: 950 }, hostname: 'demo.test', recordingBrowser: { browser: 'chrome', executablePath: null } };
  assert.equal(initial.statusCode, 200, initial.body);
  assert.equal(initial.json().data.browser, 'edge');
  assert.equal((await put(url, body)).statusCode, 428);
  const invalid = await put(url, { ...body, recordingBrowser: { browser: 'chrome', executablePath: 'C:\\missing\\chrome.exe' } }, initial.headers.etag);
  assert.equal(invalid.statusCode, 422, invalid.body);
  assert.equal(invalid.json().error.field, 'executablePath');
  assert.deepEqual((await read(url)).json().data, initial.json().data);

  assert.equal((await put(addressUrl, { hostname: 'changed.test' }, (await read(addressUrl)).headers.etag)).statusCode, 200);
  assert.equal((await put(url, body, initial.headers.etag)).statusCode, 409);
  assert.equal((await read('/api/v1/presentation-settings')).json().data.profile.moveMs, initial.json().data.profile.moveMs);
  assert.equal((await read(browserUrl)).json().data.browser, 'edge');

  const saved = await put(url, body, (await read(url)).headers.etag);
  assert.equal(saved.statusCode, 200, saved.body);
  assert.equal(saved.json().data.profile.moveMs, 950);
  assert.equal((await read(addressUrl)).json().data.hostname, 'demo.test');
  assert.equal((await read(browserUrl)).json().data.browser, 'chrome');
  const addressToken = (await read(addressUrl)).headers.etag;
  assert.equal((await put(url, { values: { preClickMs: 500 } }, saved.headers.etag)).statusCode, 200);
  assert.equal((await read(addressUrl)).headers.etag, addressToken);
});

test('设置按叶子继承并记录来源，null 清除覆盖，重开后保留', async (t) => {
  const { root, projectPath, read, save } = await fixture(t);
  const global = '/api/v1/settings';
  const project = projectPath + '/settings';
  let response = await save(global, { subtitle: { color: '#123456', sizePx: 50 }, output: { fps: 25 }, tts: { voice: 'zh-CN-YunxiNeural' } }, (await read(global)).headers.etag);
  assert.equal(response.statusCode, 200);
  response = await save(project, { moveMs: 800, subtitle: { sizePx: 60 }, tts: { voice: 'zh-CN-YunjianNeural' } }, (await read(project)).headers.etag);
  assert.equal(response.statusCode, 200);
  let data = response.json().data;
  assert.equal(data.effective.subtitle.color, '#123456');
  assert.equal(data.effective.subtitle.sizePx, 60);
  assert.equal(data.sources['subtitle.color'], 'global');
  assert.equal(data.sources['subtitle.sizePx'], 'project');
  assert.equal(data.sources['subtitle.position'], 'default');
  assert.equal(data.effective.input, 'pyautogui');
  assert.equal(data.effective.tts.voice, 'zh-CN-YunjianNeural');
  assert.equal(data.sources['tts.voice'], 'project');
  response = await save(project, { moveMs: null, subtitle: { sizePx: null }, tts: { voice: null } }, response.headers.etag);
  data = response.json().data;
  assert.deepEqual(data.values, {});
  assert.equal(data.effective.subtitle.sizePx, 50);
  assert.equal(data.effective.moveMs, 650);
  assert.equal(data.effective.tts.voice, 'zh-CN-YunxiNeural');
  assert.equal(data.sources['tts.voice'], 'global');
  const reopened = await initializeStore(root);
  try {
    assert.deepEqual(reopened.getSettings('global').values.output, { fps: 25 });
    assert.equal(reopened.getSettings(data.scope).editToken, data.editToken);
  } finally { reopened.close(); }
  assert.equal(resolveProfile({ tts: { voice: 'zh-CN-XiaoxiaoNeural' } }, { tts: { voice: null } }).tts.voice, 'zh-CN-XiaoxiaoNeural');
});

test('HTTP 设置保存要求 If-Match，过期令牌和无效字段均不覆盖已保存值', async (t) => {
  const { read, save } = await fixture(t);
  const path = '/api/v1/settings';
  const first = await read(path);
  assert.equal((await save(path, { moveMs: 800 })).statusCode, 428);
  const saved = await save(path, { moveMs: 800 }, first.headers.etag);
  const conflict = await save(path, { moveMs: 900 }, first.headers.etag);
  assert.equal(conflict.statusCode, 409);
  assert.equal(conflict.json().error.code, 'EDIT_CONFLICT');
  for (const values of [{ capture: 'window' }, { output: { fps: 29 } }, { tts: { rate: '0' } }, { subtitle: { sizePx: 161 } }]) {
    assert.equal((await save(path, values, saved.headers.etag)).statusCode, 422);
  }
  assert.equal((await read(path)).json().data.effective.moveMs, 800);
});

test('保存唯一演示表现配置后立即用于项目，并防止覆盖并发修改', async (t) => {
  const { app, projectPath, read, save } = await fixture(t);
  const path = '/api/v1/presentation-settings';
  const legacy = projectPath + '/settings';
  const global = '/api/v1/settings';
  await save(global, { output: { fps: 24 } }, (await read(global)).headers.etag);
  await save(legacy, { moveMs: 810 }, (await read(legacy)).headers.etag);
  const first = await read(path);
  assert.equal(first.statusCode, 200);
  const initial = first.json().data;
  assert.deepEqual(Object.keys(initial).sort(), ['editToken', 'profile']);
  assert.equal(initial.profile.output.fps, 24);
  assert.equal((await read(legacy)).json().data.effective.moveMs, 810);
  const saved = await save(path, { moveMs: 1700, subtitle: { sizePx: 64 } }, first.headers.etag);
  assert.equal(saved.statusCode, 200);
  assert.equal((await save(path, { moveMs: 900 }, first.headers.etag)).statusCode, 409);
  const effective = (await read(legacy)).json().data.effective;
  assert.equal(effective.moveMs, 1700);
  assert.equal(effective.subtitle.sizePx, 64);
  assert.equal(effective.output.fps, 24);
});

test('唯一演示表现配置继承旧版启用方案的预设和修改，旁白仍只允许修改音色', async (t) => {
  const { repository, projectPath, read, save } = await fixture(t);
  const path = '/api/v1/presentation-settings';
  const scope = 'presentation-presets';
  repository.compareAndSaveSettings({ scope, expectedEditToken: repository.ensureSettings(scope).editToken,
    values: { activeId: 4, overrides: { 2: { moveMs: 1500 }, 4: { moveMs: 1100, tts: { voice: 'zh-CN-YunxiNeural', rate: '+15%' } } } },
    updatedAt: new Date().toISOString() });
  const first = await read(path);
  assert.equal(first.statusCode, 200);
  const { profile } = first.json().data;
  assert.equal(profile.moveMs, 1100);
  assert.equal(profile.output.fps, 25);
  assert.equal(profile.subtitle.position, 'upperSafe');
  const expected = { voice: 'zh-CN-YunxiNeural', rate: '+0%', pitch: '+0Hz', volume: '+0%' };
  assert.deepEqual(profile.tts, expected);
  assert.equal((await save(path, { tts: { rate: '+5%' } }, first.headers.etag)).statusCode, 422);
  const saved = await save(path, { subtitle: { sizePx: 52 } }, first.headers.etag);
  assert.equal(saved.statusCode, 200);
  const effective = (await read(projectPath + '/settings')).json().data.effective;
  assert.equal(effective.moveMs, 1100);
  assert.equal(effective.output.fps, 25);
  assert.equal(effective.subtitle.sizePx, 52);
  assert.deepEqual(effective.tts, expected);
});
