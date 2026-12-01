import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHttpApp } from '../dist-server/http.js';
import { resolveProfile } from '../dist-server/settings.js';
import { initializeStore } from '../dist-server/store/repository.js';
import { injectHttp } from '../test-support/http-inject.mjs';
import { waitForTask } from '../test-support/plan-fixture.mjs';

async function fixture(t, speechRenderer) {
  const root = await mkdtemp(join(tmpdir(), 'studio-settings-'));
  const repository = await initializeStore(root);
  const app = createHttpApp({ repository, tasks: {}, speechRenderer });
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

test('首次试听即使用默认值，任务固定开始时的配置且不阻塞其他项目', async (t) => {
  let enter;
  let resume;
  const entered = new Promise((resolve) => { enter = resolve; });
  const release = new Promise((resolve) => { resume = resolve; });
  const { app, repository, projectPath, read, save } = await fixture(t, async ({ textPath, speech }) => {
    enter({ speech, text: await readFile(textPath, 'utf8') });
    await release;
    throw new Error('合成试听失败');
  });
  t.after(() => resume());
  const audio = () => injectHttp(app, { method: 'POST', url: projectPath + '/speech-preview', payload: { text: '合成讲解' } });
  const path = projectPath + '/settings';
  const first = await read(path);
  const accepted = await audio();
  if (accepted.statusCode !== 202) resume();
  assert.equal(accepted.statusCode, 202);
  try {
    const started = await entered;
    assert.equal(started.text, '合成讲解');
    assert.equal(started.speech.voice, 'zh-CN-XiaoxiaoNeural');
    assert.equal((await save(path, { tts: { voice: 'zh-CN-YunxiNeural' } }, first.headers.etag)).statusCode, 200);
    const other = await injectHttp(app, { method: 'POST', url: '/api/v1/projects', payload: { title: '独立项目', brief: '合成输入' } });
    assert.equal(other.statusCode, 201);
    const task = repository.getTask(accepted.json().data.taskId);
    assert.equal(task.kind, 'render');
    assert.equal(task.phase, 'speech_preview');
    assert.equal(task.input.profile.tts.voice, 'zh-CN-XiaoxiaoNeural');
  } finally { resume(); }
  let state;
  for (let tries = 0; tries < 100; tries++) {
    state = (await read('/api/v1/tasks/' + accepted.json().data.taskId)).json().data;
    if (state.state === 'failed') break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(state.error?.code, 'RENDER_FAILED');
  assert.deepEqual(repository.listArtifacts(state.projectId, 'media'), []);
});

test('试听依赖缺失时指出 edge-tts 未能启动', async (t) => {
  const { root, app, projectPath, read } = await fixture(t);
  const original = process.env.DEMO_STUDIO_EDGE_TTS;
  process.env.DEMO_STUDIO_EDGE_TTS = join(root, 'missing-edge-tts');
  t.after(() => {
    if (original === undefined) delete process.env.DEMO_STUDIO_EDGE_TTS;
    else process.env.DEMO_STUDIO_EDGE_TTS = original;
  });
  const accepted = await injectHttp(app, { method: 'POST', url: projectPath + '/speech-preview', payload: { text: '合成讲解' } });
  assert.equal(accepted.statusCode, 202);
  const done = await waitForTask((_method, url) => read(url), accepted.json().data.taskId);
  assert.equal(done.error.code, 'RENDER_FAILED');
  assert.match(done.error.message, /找不到 edge-tts/);
});

test('四套表现方案独立保存，启用后替换项目的生效配置', async (t) => {
  const { app, projectPath, read, save } = await fixture(t);
  const path = '/api/v1/presentation-presets';
  const legacy = projectPath + '/settings';
  await save(legacy, { moveMs: 810 }, (await read(legacy)).headers.etag);
  const first = await read(path);
  assert.equal(first.statusCode, 200);
  const initial = first.json().data;
  assert.deepEqual(initial.presets.map(({ id }) => id), [1, 2, 3, 4]);
  assert.equal(new Set(initial.presets.map(({ profile }) => profile.moveMs)).size, 4);
  const update = (payload, token) => injectHttp(app, { method: 'PUT', url: path, payload, headers: { 'if-match': token } });
  const saved = await update({ id: 2, values: { moveMs: 1700, subtitle: { sizePx: 64 } } }, first.headers.etag);
  assert.equal(saved.statusCode, 200);
  assert.equal(saved.json().data.activeId, null);
  assert.deepEqual(saved.json().data.presets[0], initial.presets[0]);
  assert.equal((await read(legacy)).json().data.effective.moveMs, 810);
  assert.equal((await update({ id: 2, activate: true }, first.headers.etag)).statusCode, 409);
  assert.equal((await update({ id: 5, activate: true }, saved.headers.etag)).statusCode, 422);
  const active = await update({ id: 2, activate: true }, saved.headers.etag);
  assert.equal(active.json().data.activeId, 2);
  assert.equal((await read(legacy)).json().data.effective.moveMs, 1700);
  assert.equal((await read(legacy)).json().data.effective.subtitle.sizePx, 64);
});

test('表现方案只允许修改音色，旧方案中的语速、音高和音量使用默认值', async (t) => {
  const { app, repository, projectPath, read } = await fixture(t);
  const path = '/api/v1/presentation-presets';
  const first = await read(path);
  assert.equal(first.json().data.presets[1].profile.tts.rate, '+0%');
  const rejected = await injectHttp(app, { method: 'PUT', url: path, headers: { 'if-match': first.headers.etag },
    payload: { id: 2, values: { tts: { rate: '+5%' } } } });
  assert.equal(rejected.statusCode, 422);
  const scope = 'presentation-presets';
  repository.compareAndSaveSettings({ scope, expectedEditToken: first.json().data.editToken,
    values: { activeId: 2, overrides: { 2: { tts: { voice: 'zh-CN-YunxiNeural', rate: '+15%', pitch: '-5Hz', volume: '-8%' } } } },
    updatedAt: new Date().toISOString() });
  const expected = { voice: 'zh-CN-YunxiNeural', rate: '+0%', pitch: '+0Hz', volume: '+0%' };
  assert.deepEqual((await read(path)).json().data.presets[1].profile.tts, expected);
  assert.deepEqual((await read(projectPath + '/settings')).json().data.effective.tts, expected);
});
