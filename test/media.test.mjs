import assert from 'node:assert/strict';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { unzipSync, strFromU8 } from 'fflate';
import { createMediaService } from '../dist-server/media.js';
import { compileTimeline } from '../dist-server/media-timeline.js';
import { mediaFixture } from '../test-support/media-fixture.mjs';
import { waitForTask } from '../test-support/plan-fixture.mjs';
import { renderHyperFrames } from '../workers/media.mjs';

test('人工字幕使用独立文案，保留原讲解音频及字幕边界', async (t) => {
  const { capture } = await mediaFixture(t);
  capture.plan.narration[0].subtitleText = '已核对测试值';
  const timeline = compileTimeline(capture, capture.plan.profile, { taskId: capture.taskId, captureArtifactId: 'a-test' });
  const voice = timeline.segments.find(({ narrationId }) => narrationId === 'line');
  assert.equal(voice.audioArtifactId, capture.audio[0].artifactId);
  assert.deepEqual(voice.cues, [{ startMs: 950, endMs: 1550, text: '已核对测试值' }]);
});

test('仅完整项目内采集清单及实际可用素材可发起渲染', async (t) => {
  const ctx = await mediaFixture(t);
  const send = (captureArtifactId) => ctx.request('POST', '/renders', { requestId: 'invalid', captureArtifactId });
  assert.equal((await send(ctx.raw.id)).statusCode, 422);
  const foreign = await ctx.send('POST', '/api/v1/projects', { title: '其他项目', brief: '合成项目' });
  assert.equal((await ctx.send('POST', '/api/v1/projects/' + foreign.json().data.id + '/renders',
    { requestId: 'invalid', captureArtifactId: ctx.manifest.id })).statusCode, 422);
  await ctx.rewrite({ ...ctx.capture, complete: false });
  assert.equal((await send(ctx.manifest.id)).statusCode, 422);
  await ctx.rewrite(ctx.capture);
  ctx.setState(ctx.raw, 'partial');
  assert.equal((await send(ctx.manifest.id)).statusCode, 422);
  ctx.setState(ctx.raw, 'available');
  const rawPath = ctx.repository.getArtifactPath(ctx.id, ctx.raw.id).path;
  await rm(rawPath);
  assert.equal((await send(ctx.manifest.id)).statusCode, 422);
  await writeFile(rawPath, '合成原片');
  await rm(ctx.repository.getArtifactPath(ctx.id, ctx.speech.id).path);
  assert.equal((await send(ctx.manifest.id)).statusCode, 422);
  await rm(ctx.repository.getArtifactPath(ctx.id, ctx.manifest.id).path);
  assert.equal((await send(ctx.manifest.id)).statusCode, 422);
});

test('编译原片绝对时间与实测标注，拒绝超窗、重叠字幕和越界锚点', async (t) => {
  const ctx = await mediaFixture(t, async ({ projectDir, outputPath }) => {
    assert.equal(await readFile(join(projectDir, 'assets', 'desktop.mp4'), 'utf8'), '合成原片');
    const html = await readFile(join(projectDir, 'index.html'), 'utf8');
    assert.match(html, /src="assets\/desktop.mp4"/);
    assert.match(html, /data-start="0.95"/);
    await writeFile(outputPath, '合成输出');
  });
  const started = await ctx.start('valid');
  assert.equal(started.statusCode, 202);
  const done = await ctx.done(started);
  assert.equal(done.state, 'succeeded');
  const manifest = (await ctx.content(done.result.renderManifestArtifactId)).json();
  assert.equal(manifest.captureArtifactId, ctx.manifest.id);
  const voice = manifest.segments.find(({ narrationId }) => narrationId === 'line');
  assert.deepEqual([voice.startMs, voice.endMs, voice.cues[0].startMs, voice.cues[0].endMs], [900, 1600, 950, 1550]);
  assert.deepEqual(manifest.segments.flatMap(({ overlays }) => overlays)[0].rectPx, { x: 80, y: 200, width: 100, height: 30 });
  for (const id of [manifest.timelineArtifactId, manifest.projectArtifactId, manifest.videoArtifactId]) {
    assert.equal((await ctx.content(id)).statusCode, 200);
  }
  const bundle = unzipSync((await ctx.content(manifest.projectArtifactId)).rawPayload);
  assert.deepEqual(Object.keys(bundle).sort(), ['README.md', 'assets/desktop.mp4', 'assets/voice-1.mp3', 'index.html', 'timeline.json']);
  assert.equal(strFromU8(bundle['assets/desktop.mp4']), '合成原片');
  assert.equal(strFromU8(bundle['assets/voice-1.mp3']), '合成语音');
  assert.match(strFromU8(bundle['index.html']), /data-no-timeline/);
  const overflow = structuredClone(ctx.capture);
  overflow.audio[0].durationMs = 1600;
  const overlap = structuredClone(ctx.capture);
  overlap.audio[0].cues.push({ startMs: 600, endMs: 700, text: '重叠' });
  const pastEnd = structuredClone(ctx.capture);
  pastEnd.events[2].atMs = 3100;
  const missingRect = structuredClone(ctx.capture);
  missingRect.events[0].rects = missingRect.events[1].rects;
  delete missingRect.events[1].rects;
  for (const [requestId, capture, code] of [
    ['overflow', overflow, 'NEEDS_RERECORD'], ['overlap', overlap, 'OUTPUT_INVALID'], ['past-end', pastEnd, 'OUTPUT_INVALID'],
    ['stale-rect', missingRect, 'OUTPUT_INVALID'],
  ]) {
    await ctx.rewrite(capture);
    const task = await ctx.done(await ctx.start(requestId));
    assert.equal(task.error.code, code);
    assert.equal(ctx.repository.getProject(ctx.id).currentVideoId, done.result.videoArtifactId);
  }
  assert.equal(await ctx.rawBytes(), '合成原片');
});

test('重渲失败和取消后的迟到文件保留当前成片及原片', async (t) => {
  let mode = 'success';
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const ctx = await mediaFixture(t, async ({ outputPath }) => {
    if (mode === 'fail') throw new Error('合成渲染失败');
    if (mode === 'late') { entered.resolve(); await release.promise; }
    await writeFile(outputPath, mode === 'empty' ? '' : '合成成片');
  });
  const first = await ctx.done(await ctx.start('first'));
  assert.equal((await ctx.request('POST', '/reviews', { videoArtifactId: first.result.videoArtifactId, decision: 'accepted' })).statusCode, 201);
  mode = 'fail';
  assert.equal((await ctx.done(await ctx.start('second'))).error.code, 'RENDER_FAILED');
  mode = 'empty';
  const badOutput = await ctx.done(await ctx.start('empty'));
  assert.equal(badOutput.error.code, 'OUTPUT_INVALID');
  assert.deepEqual(ctx.repository.listArtifacts(ctx.id).filter(({ taskId }) => taskId === badOutput.taskId)
    .map(({ state }) => state), ['missing', 'missing', 'missing', 'missing']);
  mode = 'late';
  const third = await ctx.start('third');
  assert.equal(third.statusCode, 202, third.body);
  try {
    await entered.promise;
    const taskId = third.json().data.taskId;
    assert.equal((await ctx.start('third')).json().data.taskId, taskId);
    assert.equal((await ctx.start('third', { subtitle: { color: '#112233' } })).json().error.code, 'REQUEST_CONFLICT');
    assert.equal((await ctx.request('POST', '/reviews', { videoArtifactId: first.result.videoArtifactId, decision: 'accepted' }))
      .json().error.code, 'RESOURCE_BUSY');
    assert.equal((await ctx.send('POST', '/api/v1/tasks/' + taskId + '/cancel', {})).statusCode, 202);
  } finally { release.resolve(); }
  assert.equal((await ctx.done(third)).state, 'cancelled');
  assert.equal(ctx.repository.getProject(ctx.id).currentVideoId, first.result.videoArtifactId);
  assert.equal(ctx.repository.getProject(ctx.id).stage, 'delivered');
  assert.equal(ctx.repository.listArtifacts(ctx.id, 'video').filter(({ state }) => state === 'available').length, 1);
  assert.equal(await ctx.rawBytes(), '合成原片');
});

test('重启中断运行中的后期任务，保留当前视频，并继续已登记的排队任务', async (t) => {
  const ctx = await mediaFixture(t);
  const previous = await ctx.done(await ctx.start('previous'));
  const createdAt = new Date().toISOString();
  const input = { captureArtifactId: ctx.manifest.id };
  const request = { operation: 'render', ...input };
  const running = { id: 't-interrupted-render', requestId: 'interrupted-render', projectId: ctx.id,
    kind: 'render', state: 'running', phase: 'verify_video', input, request, createdAt };
  ctx.repository.saveTask(running);
  const pending = { id: 'a-pending-video', projectId: ctx.id, taskId: running.id, kind: 'video',
    relativePath: 'media/a-pending-video.mp4', mime: 'video/mp4', bytes: 0, state: 'pending', createdAt };
  ctx.repository.registerArtifact(pending);
  await writeFile(ctx.repository.getNewArtifactPath(ctx.id, pending.relativePath), '合成迟到文件');
  const service = createMediaService(ctx.repository);
  try {
    assert.equal(ctx.repository.getTask(running.id).state, 'interrupted');
    assert.equal(ctx.repository.getArtifact(pending.id).state, 'partial');
    assert.equal(ctx.repository.getProject(ctx.id).currentVideoId, previous.result.videoArtifactId);
  } finally { await service.close(); }

  const queued = { ...running, id: 't-queued-render', requestId: 'queued-render', state: 'queued', phase: 'media_queued' };
  ctx.repository.saveTask(queued);
  const resumed = createMediaService(ctx.repository, { render: ({ outputPath }) => writeFile(outputPath, '合成新成片'),
    probeVideo: async () => ({ durationMs: 3000, widthPx: 640, heightPx: 360 }) });
  try {
    const result = await waitForTask(ctx.send, queued.id);
    assert.equal(result.state, 'succeeded', JSON.stringify(result.error));
    assert.notEqual(result.result.videoArtifactId, previous.result.videoArtifactId);
  } finally { await resumed.close(); }
});

test('媒体执行器在工程目录中调用配置的本机 CLI 入口并传递输出与帧率', async (t) => {
  const ctx = await mediaFixture(t);
  const projectDir = join(ctx.root, 'synthetic project');
  const cli = join(ctx.root, 'synthetic hyperframes.mjs');
  const outputPath = join(ctx.root, 'synthetic output.mp4');
  await mkdir(projectDir);
  await writeFile(cli, `import { writeFile } from 'node:fs/promises';
    const args = process.argv.slice(2);
    await writeFile(args[args.indexOf('--output') + 1], JSON.stringify([process.cwd(), args, process.env.HYPERFRAMES_NO_TELEMETRY,
      process.env.HYPERFRAMES_FFMPEG_PATH, process.env.HYPERFRAMES_FFPROBE_PATH]));`);
  const ffmpeg = join(ctx.root, 'ffmpeg tool');
  const ffprobe = join(ctx.root, 'ffprobe tool');
  const overrides = { DEMO_STUDIO_HYPERFRAMES: cli, DEMO_STUDIO_FFMPEG: ffmpeg, DEMO_STUDIO_FFPROBE: ffprobe };
  const previous = Object.fromEntries(Object.keys(overrides).map((key) => [key, process.env[key]]));
  Object.assign(process.env, overrides);
  try {
    await renderHyperFrames({ projectDir, outputPath, fps: 25, signal: new AbortController().signal });
    const workers = process.platform === 'win32' ? ['--workers', '1'] : [];
    assert.deepEqual(JSON.parse(await readFile(outputPath, 'utf8')), [projectDir,
      ['render', '--output', outputPath, '--format', 'mp4', '--fps', '25', ...workers], '1', ffmpeg, ffprobe]);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('后期保留明确的工具失败原因，任务记录不回显工具原始输出', async (t) => {
  const ctx = await mediaFixture(t, renderHyperFrames);
  const cli = join(ctx.root, 'failing-hyperframes.mjs');
  await writeFile(cli, `process.stdout.write('@hf-progress {"code":"assemble","pct":90}\\n');
    console.error('No space left on device: synthetic-private-path'); process.exitCode = 7;`);
  const previous = process.env.DEMO_STUDIO_HYPERFRAMES;
  process.env.DEMO_STUDIO_HYPERFRAMES = cli;
  try {
    const failed = await ctx.done(await ctx.start('media-error-detail'));
    assert.equal(failed.state, 'failed');
    assert.equal(failed.error.code, 'RENDER_DISK_FULL');
    assert.match(failed.error.message, /空间不足/);
    assert.match(failed.error.message, /合并音视频.*退出码 7/);
    assert.doesNotMatch(failed.error.message, /synthetic-private-path/);
  } finally {
    if (previous === undefined) delete process.env.DEMO_STUDIO_HYPERFRAMES;
    else process.env.DEMO_STUDIO_HYPERFRAMES = previous;
  }
});

test('Windows 渲染校验后异常退出时，只有可供工作台复检的成片才继续发布', { skip: process.platform !== 'win32' }, async (t) => {
  const ctx = await mediaFixture(t, renderHyperFrames);
  const cli = join(ctx.root, 'windows-render-exit.mjs');
  const previous = process.env.DEMO_STUDIO_HYPERFRAMES;
  process.env.DEMO_STUDIO_HYPERFRAMES = cli;
  try {
    const output = `import { writeFileSync, writeSync } from 'node:fs';
      const target = process.argv[process.argv.indexOf('--output') + 1];
      writeFileSync(target, '合成成片');`;
    const trace = `writeSync(2, '[INFO] [Render:trace] {"phase":"pipeline","status":"checkpoint","message":"artifact validated"}\\n');`;
    const exit = 'process.exit(0xc0000409);';
    await writeFile(cli, output + trace + exit);
    assert.equal((await ctx.done(await ctx.start('validated-exit'))).state, 'succeeded');
    await writeFile(cli, output + exit);
    assert.equal((await ctx.done(await ctx.start('unvalidated-exit'))).state, 'failed');
    await writeFile(cli, `import { writeSync } from 'node:fs';` + trace + exit);
    assert.equal((await ctx.done(await ctx.start('missing-output'))).state, 'failed');
  } finally {
    if (previous === undefined) delete process.env.DEMO_STUDIO_HYPERFRAMES;
    else process.env.DEMO_STUDIO_HYPERFRAMES = previous;
  }
});

test('失败渲染可使用同一原片和原设置继续，不能套用其他项目或已成功的任务', async (t) => {
  let calls = 0;
  const ctx = await mediaFixture(t, async ({ outputPath }) => {
    if (++calls === 1) throw new Error('合成：第一次渲染失败');
    await writeFile(outputPath, '合成输出');
  });
  const first = await ctx.request('POST', '/renders', { requestId: 'first-render', captureArtifactId: ctx.manifest.id,
    settingsOverride: { subtitle: { position: 'upperSafe', color: '#FFFFFF', sizePx: 42 } } });
  assert.equal(first.statusCode, 202);
  const failed = await ctx.done(first);
  assert.equal(failed.state, 'failed');
  assert.equal(failed.canRetryCaptureRender, true);
  const retry = { requestId: 'retry-render', retryRenderTaskId: failed.taskId };
  const other = (await ctx.send('POST', '/api/v1/projects', { title: '其他项目', brief: '合成项目' })).json().data.id;
  assert.equal((await ctx.send('POST', '/api/v1/projects/' + other + '/renders', retry)).statusCode, 422);
  const started = await ctx.request('POST', '/renders', retry);
  assert.equal(started.statusCode, 202);
  const done = await ctx.done(started);
  assert.equal(done.state, 'succeeded');
  assert.deepEqual(ctx.repository.getTask(done.taskId).input, ctx.repository.getTask(failed.taskId).input);
  assert.equal((await ctx.request('POST', '/renders', { requestId: 'not-again', retryRenderTaskId: done.taskId })).statusCode, 422);
  assert.equal(calls, 2);
});
