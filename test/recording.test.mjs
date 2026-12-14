import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import { createArtifactService } from '../dist-server/artifacts.js';
import { createHttpApp } from '../dist-server/http.js';
import { probeCapture, readCues } from '../dist-server/recording-media.js';
import { recordingResults } from '../dist-server/recording-results.js';
import { currentProfile } from '../dist-server/plans.js';
import { createRecordingService } from '../dist-server/recording.js';
import { scopeToken } from '../dist-server/scope.js';
import { compileInputs } from '../dist-server/scripts.js';
import { createStudio } from '../server/studio.mjs';
import { injectHttp } from '../test-support/http-inject.mjs';
import { fixture, makePlan, runningTask, sourceZip, waitForTask } from '../test-support/plan-fixture.mjs';

const worker = fileURLToPath(new URL('../test-support/fake-desktop-worker.mjs', import.meta.url));

test('采集收尾须同时满足结果停留和顺延后的全部讲解', () => {
  const plan = makePlan();
  plan.narration.push({ id: 'intro', stepId: 'read', anchor: 'start', text: '先查看页面。' });
  const audio = [{ narrationId: 'intro', durationMs: 1100 }, { narrationId: 'line', durationMs: 700 }];
  function record(verified, end) {
    const results = recordingResults(plan, audio);
    const emit = (type, monotonicMs, data) => results.accept({ type, payload: { stepId: 'read', monotonicMs, ...data } });
    emit('capture.started', 0, { widthPx: 640, heightPx: 360 });
    emit('step.started', 250);
    emit('step.verified', verified, { checks: [{ ...plan.steps[0].checks[0], actual: '实际测试值', passed: true }] });
    emit('step.finished', end);
  }
  assert.throws(() => record(900, 2049), { code: 'OUTPUT_INVALID' });
  record(900, 2050);
  record(900, 2400);
  assert.throws(() => record(1500, 2199), { code: 'OUTPUT_INVALID' });
  record(1500, 2200);
  plan.steps[0].holdMs = 1600;
  assert.throws(() => record(900, 2499), { code: 'OUTPUT_INVALID' });
  record(900, 2500);
});

test('桌面自测校验实际结果与步骤顺序，无语音或媒体成果，且清理每次会话', async (t) => {
  const ctx = await fixture(t);
  const draft = makePlan(ctx.id);
  const input = compileInputs(draft, { projectId: ctx.id, artifactId: 'a-synthetic', planToken: 'token', kind: 'imported',
    adapterId: 'synthetic', archive: sourceZip() }, currentProfile(ctx.repository, ctx.id));
  let mode = 'success';
  let cleaned = 0;
  const steps = [];
  const recordings = createRecordingService(ctx.repository, async () => assert.fail('自测不能使用正式录制会话'), {
    spawnSpec: () => ({ command: process.execPath, args: [worker, mode, join(ctx.root, 'rehearsal.log')] }),
    resolveRehearsalTarget: async () => ({ url: 'http://127.0.0.1:12345/', workerPort: 12345, framePath: null, close: () => { cleaned++; } }),
    prepareSpeech: async () => assert.fail('自测不能合成语音'),
    timings: { pingMs: 100, timeoutMs: 6000, stopMs: 250 },
  });
  t.after(() => recordings.close());
  const run = () => recordings.rehearse(ctx.id, 't-rehearsal', input, new AbortController().signal, (stepId) => steps.push(stepId));
  assert.deepEqual(await run(), { ok: true });
  assert.deepEqual(steps, ['read']);
  mode = 'wrong-result';
  const failed = await run();
  assert.equal(failed.code, 'STEP_FAILED');
  assert.equal(failed.stepId, 'read');
  assert.equal(failed.checks[0].actual, '坏值');
  mode = 'rehearsal-empty';
  assert.equal((await run()).code, 'OUTPUT_INVALID');
  mode = 'rehearsal-pointer-and-tab';
  const cleanup = await run();
  assert.equal(cleanup.code, 'REHEARSAL_TAB_OPEN');
  assert.equal(cleanup.stepId, 'read');
  assert.match(cleanup.message, /^点击前鼠标位置发生变化.*无法确认自测标签已关闭/);
  assert.equal((await recordings.rehearse(ctx.id, 't-aborted', input, AbortSignal.abort(), () => {})).code, 'TASK_CANCELLED');
  assert.equal(cleaned, 4);
  assert.deepEqual(ctx.repository.listArtifacts(ctx.id), []);
});

test('媒体探测器缺失时指出找不到 ffprobe', async (t) => {
  const original = process.env.DEMO_STUDIO_FFPROBE;
  process.env.DEMO_STUDIO_FFPROBE = worker + '.missing-ffprobe';
  t.after(() => {
    if (original === undefined) delete process.env.DEMO_STUDIO_FFPROBE;
    else process.env.DEMO_STUDIO_FFPROBE = original;
  });
  await assert.rejects(probeCapture('unused.mp4'), /找不到 ffprobe/);
});

test('录前字幕对齐语音服务的轻微重叠，并拒绝明显越界的字幕', () => {
  const srt = (firstEnd) => `1\n00:00:00,100 --> ${firstEnd}\n第一句。\n\n2\n00:00:02,225 --> 00:00:04,600\n第二句。`;
  assert.deepEqual(readCues(srt('00:00:02,275'), 4656), [
    { startMs: 100, endMs: 2225, text: '第一句。' },
    { startMs: 2225, endMs: 4600, text: '第二句。' },
  ]);
  assert.throws(() => readCues(srt('00:00:02,725'), 4656), /字幕边界无效/);
  assert.throws(() => readCues(srt('00:00:02,275'), 2000), /字幕边界无效/);
});

async function prepareProject(ctx, id = ctx.id, scoped = false) {
  const request = (method, path, body, headers) => ctx.send(method, '/api/v1/projects/' + id + path, body, headers);
  const task = runningTask(ctx.repository, id, 'source-' + id);
  const draft = makePlan(id);
  let confirmedToken;
  if (scoped) {
    const row = { id: 'r-synthetic', text: '核对测试值', system: '测试系统', demonstration: '查看测试值', outcome: '显示测试值',
      sourceRef: null, origin: 'user', question: '', excluded: false };
    confirmedToken = scopeToken(ctx.repository.getProject(id), [row]);
    ctx.repository.saveScope(id, { items: [row], confirmedToken });
    task.input = { scopeItems: [row] };
    draft.features[0].requirementId = row.id;
    ctx.repository.saveTask(task);
  }
  await createArtifactService(ctx.repository).publishArtifact(task.id, {
    kind: 'source', extension: '.zip', mime: 'application/zip', bytes: sourceZip(),
    metadata: { sourceKind: 'imported', adapterId: 'synthetic', ...(confirmedToken ? { scopeToken: confirmedToken } : {}) },
  });
  ctx.repository.saveTask({ ...task, state: 'succeeded' });
  const plan = await request('GET', '/plan');
  const saved = await request('PUT', '/plan', { draft }, { 'if-match': plan.headers.etag });
  assert.equal(saved.statusCode, 200, saved.body);
  const accepted = await request('POST', '/scripts', { requestId: 'script' });
  assert.equal(accepted.statusCode, 202, accepted.body);
  const script = await waitForTask(ctx.send, accepted.json().data.taskId);
  assert.equal(script.state, 'succeeded');
  return { request, body: { requestId: 'record', planToken: saved.json().data.editToken, scriptArtifactId: script.result.artifactId } };
}

async function setup(t, { mode = 'success', audio, probe, timings, render, acquireHostname, resolveTarget, resolveBrowser, scoped } = {}) {
  const trace = [];
  let ctx;
  const options = {
    resolveBrowser: resolveBrowser ?? (async ({ browser }) => `C:\\Browsers\\${browser === 'edge' ? 'msedge' : 'chrome'}.exe`),
    spawnSpec: () => {
      trace.push('worker');
      return { command: process.execPath, args: [worker, mode, join(ctx.root, 'worker.log')] };
    },
    resolveTarget: resolveTarget ?? (async () => ({ url: 'http://127.0.0.1:12345/', framePath: null })),
    acquireHostname,
    prepareSpeech: async ({ outputPath, text, signal }) => {
      trace.push('speech');
      await audio?.(signal);
      await writeFile(outputPath, 'synthetic audio');
      return { durationMs: 500, cues: [{ startMs: 0, endMs: 500, text }] };
    },
    probeCapture: probe ?? (async () => ({ durationMs: 950, widthPx: 1920, heightPx: 1080 })),
    timings,
  };
  ctx = await fixture(t, undefined, options, {
    render: render ?? (async ({ outputPath }) => writeFile(outputPath, '合成成片')),
    probeVideo: async () => ({ durationMs: 950, widthPx: 1920, heightPx: 1080 }),
  });
  return { ...ctx, ...await prepareProject(ctx, ctx.id, scoped), trace };
}

async function start(ctx) {
  const accepted = await ctx.request('POST', '/recordings', ctx.body);
  assert.equal(accepted.statusCode, 202, accepted.body);
  return accepted.json().data.taskId;
}

async function until(assertion) {
  for (let i = 0; i < 200; i++) {
    if (await assertion()) return;
    await delay(10);
  }
  assert.fail('等待合成录制状态超时');
}

test('录制拒绝过期方案、不匹配脚本和非工作台来源', async (t) => {
  const ctx = await setup(t);
  const begin = (body, headers) => ctx.request('POST', '/recordings', body, headers);
  assert.equal((await begin(ctx.body, { origin: 'http://127.0.0.1:1' })).statusCode, 403);
  assert.equal((await begin({ ...ctx.body, planToken: 'stale' })).json().error.code, 'PLAN_STALE');
  assert.equal((await begin({ ...ctx.body, scriptArtifactId: 'a-missing' })).json().error.code, 'SCRIPT_STALE');
  assert.deepEqual(ctx.trace, []);
});

test('现有脚本使用开录时的浏览器快照，录制过程中变更设置只影响后续任务', async (t) => {
  let ctx;
  const url = '/api/v1/recording-browser';
  const save = async (browser) => {
    const initial = await injectHttp(ctx.app, { method: 'GET', url });
    const result = await injectHttp(ctx.app, { method: 'PUT', url, payload: { browser, executablePath: null },
      headers: { 'if-match': initial.headers.etag } });
    assert.equal(result.statusCode, 200, result.body);
  };
  ctx = await setup(t, { mode: 'browser-chrome', audio: async () => save('edge') });
  await save('chrome');
  const taskId = await start(ctx);
  const finished = await waitForTask(ctx.send, taskId);
  assert.equal(finished.state, 'succeeded');
  assert.deepEqual(ctx.repository.getTask(taskId).input.recordingBrowser,
    { browser: 'chrome', executablePath: 'C:\\Browsers\\chrome.exe' });
  assert.equal((await injectHttp(ctx.app, { method: 'GET', url })).json().data.browser, 'edge');
});

test('浏览器路径失效时提示更新录制设置，且不启动语音和桌面 Worker', async (t) => {
  const ctx = await setup(t, { resolveBrowser: async () => null });
  const rejected = await ctx.request('POST', '/recordings', ctx.body);
  assert.equal(rejected.statusCode, 422, rejected.body);
  assert.equal(rejected.json().error.code, 'RECORDING_BROWSER_UNAVAILABLE');
  assert.match(rejected.json().error.message, /Microsoft Edge/);
  assert.deepEqual(ctx.trace, []);
});

test('设置域名不修改映射，录制发起后启用并在终态前恢复', async (t) => {
  const events = [];
  const ctx = await setup(t, {
    scoped: true,
    acquireHostname: async (hostname, _signal, port) => {
      events.push(['acquire', hostname, port]);
      return async () => { events.push(['restore', hostname]); };
    },
    resolveTarget: async (_projectId, _sourceId, hostname) => {
      events.push(['open', hostname]);
      return { url: 'http://' + hostname + '/', workerPort: 12345, framePath: null };
    },
  });
  const endpoint = '/api/v1/recording-address';
  const initial = await ctx.send('GET', endpoint);
  assert.equal((await ctx.send('PUT', endpoint, { hostname: 'ops-demo.test' }, { 'if-match': initial.headers.etag })).statusCode, 200);
  assert.deepEqual(events, []);
  assert.deepEqual(ctx.trace, []);
  const done = await waitForTask(ctx.send, await start(ctx));
  assert.equal(done.state, 'succeeded', JSON.stringify(done.error));
  assert.deepEqual(events, [['open', 'ops-demo.test'], ['acquire', 'ops-demo.test', 80], ['restore', 'ops-demo.test']]);
  await waitForTask(ctx.send, done.result.renderTaskId);
});

test('自定义域名加载失败时恢复临时设置并报告域名错误', async (t) => {
  const events = [];
  const ctx = await setup(t, {
    mode: 'alias-unavailable',
    acquireHostname: async () => async () => { events.push('restore'); },
    resolveTarget: async (_projectId, _sourceId, hostname) => {
      const host = hostname ?? '127.0.0.1';
      events.push('open ' + host);
      return { url: 'http://' + host + ':12345/', framePath: null, close: () => events.push('close ' + host) };
    },
  });
  const endpoint = '/api/v1/recording-address';
  const setting = await ctx.send('GET', endpoint);
  assert.equal((await ctx.send('PUT', endpoint, { hostname: 'ops-demo.test' }, { 'if-match': setting.headers.etag })).statusCode, 200);
  const taskId = await start(ctx);
  const done = await waitForTask(ctx.send, taskId);
  assert.equal(done.error.code, 'RECORDING_HOST_UNAVAILABLE');
  assert.deepEqual(events, ['open ops-demo.test', 'close ops-demo.test', 'restore']);
  assert.equal(await readFile(join(ctx.root, 'worker.log'), 'utf8'), 'prepare\n');
  assert.equal((await ctx.send('GET', endpoint)).json().data.hostname, 'ops-demo.test');
});

test('桌面准备失败也恢复临时域名映射', async (t) => {
  const events = [];
  const ctx = await setup(t, { mode: 'taskbar-hidden', acquireHostname: async () => {
    events.push('acquire');
    return async () => { events.push('restore'); };
  } });
  const url = '/api/v1/recording-address';
  const setting = await ctx.send('GET', url);
  assert.equal((await ctx.send('PUT', url, { hostname: 'ops-demo.test' }, { 'if-match': setting.headers.etag })).statusCode, 200);
  const done = await waitForTask(ctx.send, await start(ctx));
  assert.equal(done.error.code, 'TASKBAR_NOT_VISIBLE');
  assert.deepEqual(events, ['acquire', 'restore']);
});

test('旧屏幕、Network 和 CDP 设置的脚本可以录制，新清单使用当前策略', async (t) => {
  const ctx = await setup(t);
  const file = ctx.repository.getArtifactPath(ctx.id, ctx.body.scriptArtifactId);
  const zip = unzipSync(await readFile(file.path));
  const plan = JSON.parse(strFromU8(zip['plan.json']));
  plan.profile.display = 'singlePrimary';
  plan.profile.devtools = 'networkBeforeCapture';
  plan.profile.observe = 'cdpReadOnly';
  zip['plan.json'] = strToU8(JSON.stringify(plan));
  const bytes = zipSync(zip);
  const legacy = ctx.repository.getNewArtifactPath(ctx.id, 'scripts/legacy.zip');
  assert.equal(dirname(legacy), dirname(file.path));
  await writeFile(legacy, bytes);
  ctx.repository.registerArtifact({ ...file.artifact, id: 'a-legacy-script', relativePath: 'scripts/legacy.zip', bytes: bytes.length });
  ctx.body.scriptArtifactId = 'a-legacy-script';
  const done = await waitForTask(ctx.send, await start(ctx));
  assert.equal(done.state, 'succeeded', JSON.stringify(done.error));
  const manifest = await ctx.send('GET', '/api/v1/artifacts/' + done.result.captureArtifactId + '/content?projectId=' + ctx.id);
  assert.equal(manifest.json().plan.profile.display, 'edgeMonitor');
  assert.equal(manifest.json().plan.profile.devtools, 'optional');
  assert.equal(manifest.json().plan.profile.observe, 'previewReadOnly');
  await waitForTask(ctx.send, done.result.renderTaskId);
});

test('目标屏幕没有任务栏时保留具体错误且不开始采集', async (t) => {
  const ctx = await setup(t, { mode: 'taskbar-hidden' });
  const taskId = await start(ctx);
  const done = await waitForTask(ctx.send, taskId);
  assert.equal(done.error.code, 'TASKBAR_NOT_VISIBLE');
  assert.match(done.error.message, /录制浏览器所在屏幕/);
  assert.ok(!ctx.repository.listEvents(taskId).some(({ type }) => type === 'capture.started'));
});

test('语音先于 Worker，发布真实步骤、可读取的原片和完整采集清单，重试复用任务', async (t) => {
  const ctx = await setup(t);
  assert.deepEqual(ctx.trace, []);
  const taskId = await start(ctx);
  assert.equal(await start(ctx), taskId);
  const conflict = await ctx.request('POST', '/recordings', { ...ctx.body, planToken: 'other' });
  assert.equal(conflict.json().error.code, 'REQUEST_CONFLICT');
  const done = await waitForTask(ctx.send, taskId);
  assert.equal(done.state, 'succeeded', JSON.stringify(done));
  assert.deepEqual(ctx.trace, ['speech', 'worker']);
  const { rawArtifactId, captureArtifactId } = done.result;
  const renderTasks = ctx.repository.listTasks(ctx.id).filter(({ kind }) => kind === 'render');
  assert.equal(renderTasks.length, 1);
  assert.equal(done.result.renderTaskId, renderTasks[0].id);
  assert.equal(renderTasks[0].requestId, 'media:' + captureArtifactId);
  const rendered = await waitForTask(ctx.send, renderTasks[0].id);
  assert.equal(rendered.state, 'succeeded', JSON.stringify(rendered));
  assert.equal(rendered.result.captureArtifactId, captureArtifactId);
  assert.equal(ctx.repository.getProject(ctx.id).stage, 'review');
  const manifestFile = await ctx.send('GET', '/api/v1/artifacts/' + captureArtifactId + '/content?projectId=' + ctx.id);
  const manifest = manifestFile.json();
  assert.equal(manifest.complete, true);
  assert.equal(manifest.rawArtifactId, rawArtifactId);
  assert.equal(manifest.plan.profile.tts.voice, 'zh-CN-XiaoxiaoNeural');
  assert.deepEqual(manifest.events.map(({ anchor, atMs }) => [anchor, atMs]), [['start', 10], ['verified', 100], ['end', 800]]);
  assert.equal(manifest.checks[0].actual, '测试值');
  assert.equal(manifest.audio[0].durationMs, 500);
  assert.equal(manifest.events[0].rects[0].target, 'result');
  assert.equal((await ctx.send('GET', '/api/v1/artifacts/' + rawArtifactId + '/content?projectId=' + ctx.id)).statusCode, 200);
  assert.ok(ctx.repository.listEvents(taskId).some(({ type }) => type === 'step.verified'));
  assert.equal(ctx.repository.listEvents(taskId).find(({ type }) => type === 'task.succeeded').payload.renderTaskId, renderTasks[0].id);
});

test('自动后期失败仍保留成功录制及可读的原片与清单', async (t) => {
  const ctx = await setup(t, { render: async () => { throw new Error('合成后期错误'); } });
  const recording = await waitForTask(ctx.send, await start(ctx));
  assert.equal(recording.state, 'succeeded');
  const render = await waitForTask(ctx.send, recording.result.renderTaskId);
  assert.equal(render.error.code, 'RENDER_FAILED');
  assert.equal(ctx.repository.getProject(ctx.id).stage, 'media');
  assert.equal(ctx.repository.getProject(ctx.id).currentVideoId, null);
  for (const id of [recording.result.rawArtifactId, recording.result.captureArtifactId]) {
    assert.equal((await ctx.send('GET', '/api/v1/artifacts/' + id + '/content?projectId=' + ctx.id)).statusCode, 200);
  }
});

test('桌面互斥跨项目，已占用时仍先合成语音；取消确认后仅可下载部分原片', async (t) => {
  const events = [];
  const ctx = await setup(t, { mode: 'wait', acquireHostname: async () => {
    events.push('acquire');
    return async () => { events.push('restore'); };
  } });
  const endpoint = '/api/v1/recording-address';
  const setting = await ctx.send('GET', endpoint);
  assert.equal((await ctx.send('PUT', endpoint, { hostname: 'ops-demo.test' }, { 'if-match': setting.headers.etag })).statusCode, 200);
  const first = await start(ctx);
  await until(() => ctx.repository.listEvents(first).some(({ type }) => type === 'step.started'));
  const other = await ctx.send('POST', '/api/v1/projects', { title: '另一合成项目', brief: '桌面互斥测试' });
  const second = await prepareProject(ctx, other.json().data.id);
  const busy = await waitForTask(ctx.send, await start(second));
  assert.equal(busy.error.code, 'RESOURCE_BUSY');
  assert.deepEqual(ctx.trace, ['speech', 'worker', 'speech']);
  const cancel = () => ctx.send('POST', '/api/v1/tasks/' + first + '/cancel', { reason: 'test' });
  assert.equal((await cancel()).statusCode, 202);
  const done = await waitForTask(ctx.send, first);
  assert.equal(done.state, 'cancelled');
  assert.deepEqual(events, ['acquire', 'restore']);
  assert.equal((await cancel()).statusCode, 200);
  assert.equal(await readFile(join(ctx.root, 'worker.log'), 'utf8'), 'prepare\nstart\ncancel\n');
  assert.ok(!ctx.repository.listEvents(first).some(({ type }) => type === 'step.finished'));
  await assertPartial(ctx, first);
});

test('准备期间取消，Worker 收尾且从未收到 start', async (t) => {
  const ctx = await setup(t, { mode: 'prepare-wait' });
  const taskId = await start(ctx);
  await until(async () => (await readFile(join(ctx.root, 'worker.log'), 'utf8').catch(() => '')).includes('prepare'));
  await ctx.send('POST', '/api/v1/tasks/' + taskId + '/cancel', { reason: 'test' });
  assert.equal((await waitForTask(ctx.send, taskId)).state, 'cancelled');
  assert.equal(await readFile(join(ctx.root, 'worker.log'), 'utf8'), 'prepare\ncancel\n');
});

test('语音失败时未启动 Worker 或占用桌面', async (t) => {
  const ctx = await setup(t, { audio: () => { throw new Error('offline'); } });
  const task = await waitForTask(ctx.send, await start(ctx));
  assert.equal(task.error.code, 'RENDER_FAILED');
  assert.deepEqual(ctx.trace, ['speech']);
});

test('语音准备期间停止会取消合成且不启动 Worker', async (t) => {
  const ctx = await setup(t, { audio: (signal) => delay(5000, undefined, { signal }) });
  const taskId = await start(ctx);
  await until(() => ctx.trace.includes('speech'));
  const response = await ctx.send('POST', '/api/v1/tasks/' + taskId + '/cancel', { reason: 'test' });
  assert.equal(response.statusCode, 202);
  assert.equal((await waitForTask(ctx.send, taskId)).state, 'cancelled');
  assert.deepEqual(ctx.trace, ['speech']);
});

test('Worker 心跳丢失后要求收尾，任务中断且部分原片不可播放', async (t) => {
  const ctx = await setup(t, { mode: 'lost', timings: { pingMs: 20, timeoutMs: 400, stopMs: 500 } });
  const taskId = await start(ctx);
  const done = await waitForTask(ctx.send, taskId);
  assert.equal(done.state, 'interrupted', JSON.stringify(done));
  assert.equal(done.error.code, 'WORKER_TIMEOUT');
  assert.equal(await readFile(join(ctx.root, 'worker.log'), 'utf8'), 'prepare\nstart\ncancel\n');
  await assertPartial(ctx, taskId);
});

test('启动恢复等待旧 Worker 退出，只收尾部分文件且重复请求不续点', async (t) => {
  const ctx = await setup(t);
  const taskId = 't-recovery';
  const rawArtifactId = 'a-recovery-raw';
  const captureArtifactId = 'a-recovery-manifest';
  const project = ctx.repository.getProject(ctx.id);
  const createdAt = new Date().toISOString();
  const runtime = { pid: 1234, role: 'desktop', createdAt };
  ctx.repository.updateProject({ ...project, stage: 'recording' });
  ctx.repository.saveTask({ id: taskId, projectId: ctx.id, kind: 'record', state: 'running', phase: 'capture', createdAt,
    requestId: taskId, runtime, request: { operation: 'record', ...ctx.body, requestId: taskId },
    input: { plan: makePlan(ctx.id), scriptArtifactId: ctx.body.scriptArtifactId, rawArtifactId, captureArtifactId,
      manifest: { sourceArtifactId: project.currentSourceId } } });
  const output = 'capture/' + rawArtifactId + '.mp4';
  for (const [id, kind, relativePath, mime, metadata] of [
    [rawArtifactId, 'capture', output, 'video/mp4', {}],
    [captureArtifactId, 'media', 'media/' + captureArtifactId + '.json', 'application/json', { subtype: 'capture_manifest' }],
  ]) ctx.repository.registerArtifact({ id, kind, projectId: ctx.id, taskId, relativePath, mime, metadata,
    state: 'pending', bytes: 0, createdAt });
  await writeFile(ctx.repository.getNewArtifactPath(ctx.id, output) + '.partial', 'old partial');
  await ctx.app.close();
  let alive = true;
  const app = createHttpApp({ repository: ctx.repository, tasks: ctx.tasks, recordingOptions: {
    workerAlive(pid, owner) {
      assert.equal(pid, runtime.pid);
      assert.equal(owner, taskId);
      return alive;
    },
    spawnSpec() { assert.fail('恢复不应启动 Worker'); },
  } });
  try {
    const send = (method, url, payload) => injectHttp(app, { method, url, payload });
    const post = (body) => send('POST', '/api/v1/projects/' + ctx.id + '/recordings', body);
    assert.equal((await post(ctx.body)).statusCode, 409);
    assert.equal(ctx.repository.getTask(taskId).state, 'running');
    assert.equal(ctx.repository.getArtifact(rawArtifactId).state, 'pending');
    alive = false;
    assert.equal((await waitForTask(send, taskId)).state, 'interrupted');
    assert.equal(ctx.repository.getProject(ctx.id).stage, 'plan');
    assert.equal((await post({ ...ctx.body, requestId: taskId })).json().data.taskId, taskId);
    assert.equal(ctx.repository.listTasks(ctx.id).filter(({ kind }) => kind === 'record' || kind === 'render').length, 1);
    await assertPartial({ ...ctx, send }, taskId);
  } finally {
    await app.close();
  }
});

test('同一数据根只能有一个工作台实例，关闭后可重启', async (t) => {
  const ctx = await fixture(t);
  const adapter = { execute() { assert.fail('数据根检查不应启动 AI'); } };
  const start = () => createStudio({ dataRoot: ctx.root, adapter });
  const first = await start();
  try {
    await assert.rejects(start, { code: 'STUDIO_BUSY' });
  } finally {
    await first.close();
  }
  await (await start()).close();
});

for (const type of ['probe', 'wrong-result']) {
  test('无效采集不能发布完整成果 · ' + type, async (t) => {
    const ctx = await setup(t, type === 'probe' ? { probe: async () => { throw new Error('invalid video'); } } : { mode: type });
    const taskId = await start(ctx);
    const done = await waitForTask(ctx.send, taskId);
    assert.equal(done.state, 'failed');
    if (type === 'wrong-result') {
      assert.equal(done.error.code, 'STEP_FAILED');
      assert.equal(done.error.field, '/steps/0');
      assert.equal(done.error.checks[0].actual, '坏值');
    }
    await assertPartial(ctx, taskId);
  });
}

async function assertPartial(ctx, taskId) {
  const raw = ctx.repository.listArtifacts(ctx.id, 'capture').find((artifact) => artifact.taskId === taskId);
  assert.equal(raw.state, 'partial');
  assert.match(raw.relativePath, /\.partial$/);
  const path = '/api/v1/artifacts/' + raw.id + '/content?projectId=' + ctx.id;
  assert.equal((await ctx.send('GET', path)).statusCode, 404);
  assert.equal((await ctx.send('GET', path + '&download=1')).statusCode, 200);
  const capture = ctx.repository.listArtifacts(ctx.id, 'media').find((artifact) =>
    artifact.taskId === taskId && artifact.metadata.subtype === 'capture_manifest');
  assert.equal(capture.state, 'partial');
  assert.equal(JSON.parse(await readFile(ctx.repository.getArtifactPath(ctx.id, capture.id).path, 'utf8')).complete, false);
  assert.equal(ctx.repository.listTasks(ctx.id).filter(({ kind }) => kind === 'render').length, 0);
}
