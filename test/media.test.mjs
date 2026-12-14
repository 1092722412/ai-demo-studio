import assert from 'node:assert/strict';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { unzipSync, strFromU8 } from 'fflate';
import { createMediaService } from '../dist-server/media.js';
import { compileTimeline } from '../dist-server/media-timeline.js';
import { mediaFixture } from '../test-support/media-fixture.mjs';
import { waitForTask } from '../test-support/plan-fixture.mjs';
import { renderHyperFrames, renderMedia } from '../workers/media.mjs';
import { composeMedia, layerRanges } from '../workers/media-composite.mjs';

test('长片只在图层切换时绘制，保留空白、重叠和相邻字幕的逐帧边界', () => {
  const ranges = layerRanges([
    { startMs: 900, endMs: 2400 }, { startMs: 950, endMs: 1550 },
    { startMs: 1550, endMs: 1800 }, { startMs: 1801, endMs: 1802 },
  ], 30, 16860);
  assert.deepEqual(ranges, [
    { frames: 27, visible: [] }, { frames: 2, visible: [0] },
    { frames: 18, visible: [0, 1] }, { frames: 7, visible: [0, 2] },
    { frames: 18, visible: [0] }, { frames: 16788, visible: [] },
  ]);
});

test('合成按绝对采样点放置旁白，无讲解时补静音，停止后不遗留图层文件', async (t) => {
  const { root } = await mediaFixture(t);
  const controller = new AbortController();
  const input = { projectDir: root, outputPath: join(root, 'video.mp4'), signal: controller.signal,
    fps: 25, composition: { visuals: [], voices: [], durationMs: 3000 } };
  const filters = () => readFile(join(root, 'layers', 'filters.txt'), 'utf8');
  await composeMedia(input, null, 'ffmpeg', async (command, args, cwd, output) => {
    assert.match(await filters(), /anullsrc=.*atrim=end_sample=144000/);
    await writeFile(output, '首版成片');
  });
  input.composition.voices = [{ startMs: 100, endMs: 550 }, { startMs: 900, endMs: 1600 }];
  await assert.rejects(composeMedia(input, null, 'ffmpeg', async (command, args, cwd, output, signal, progress, frames) => {
    assert.equal(frames, 75);
    assert.deepEqual(args.filter((arg) => arg.endsWith('.mp3')), ['assets/voice-1.mp3', 'assets/voice-2.mp3']);
    const graph = await filters();
    assert.match(graph, /atrim=end_sample=21600,.*adelay=4800S:all=1,apad=whole_len=26400/);
    assert.match(graph, /atrim=end_sample=33600,.*adelay=16800S:all=1,apad=whole_len=50400/);
    await writeFile(output, '未完成');
    controller.abort();
    signal.throwIfAborted();
  }), { name: 'AbortError' });
  await assert.rejects(filters(), { code: 'ENOENT' });
  assert.equal(await readFile(input.outputPath, 'utf8'), '首版成片');
});

test('快速合成不可用时回退原渲染器，取消后不回退', async (t) => {
  const { root } = await mediaFixture(t);
  const controller = new AbortController();
  const stages = [];
  const input = { projectDir: root, outputPath: join(root, 'video.mp4'), signal: controller.signal,
    fps: 30, composition: { durationMs: 3000, visuals: [], voices: [] }, onProgress: (stage) => stages.push(stage) };
  const previous = process.env.DEMO_STUDIO_FFMPEG;
  const cli = process.env.DEMO_STUDIO_HYPERFRAMES;
  try {
    delete process.env.DEMO_STUDIO_HYPERFRAMES;
    process.env.DEMO_STUDIO_FFMPEG = join(root, 'missing-ffmpeg');
    await renderMedia(input, async (options) => {
      assert.equal(options, input);
      stages.push('original');
    });
    assert.deepEqual(stages, ['composite', 'fallback', 'original']);
    controller.abort();
    await assert.rejects(renderMedia(input, assert.fail), { name: 'AbortError' });
  } finally {
    if (previous === undefined) delete process.env.DEMO_STUDIO_FFMPEG;
    else process.env.DEMO_STUDIO_FFMPEG = previous;
    if (cli !== undefined) process.env.DEMO_STUDIO_HYPERFRAMES = cli;
  }
});

test('人工字幕使用独立文案，保留原讲解音频及字幕边界', async (t) => {
  const { capture } = await mediaFixture(t);
  capture.plan.narration[0].subtitleText = '已核对测试值';
  const timeline = compileTimeline(capture, capture.plan.profile, { taskId: capture.taskId, captureArtifactId: 'a-test' });
  const voice = timeline.segments.find(({ narrationId }) => narrationId === 'line');
  assert.equal(voice.audioArtifactId, capture.audio[0].artifactId);
  assert.deepEqual(voice.cues, [{ startMs: 950, endMs: 1550, text: '已核对测试值' }]);
});

test('结果提前返回时顺延旁白与字幕，实测验证和标框时刻保持不变', async (t) => {
  const { capture } = await mediaFixture(t);
  capture.plan.narration.push({ id: 'intro', stepId: 'read', anchor: 'start', text: '先查看页面。' });
  capture.audio.push({ narrationId: 'intro', artifactId: 'a-intro', durationMs: 1100,
    cues: [{ startMs: 0, endMs: 1100, text: '先查看页面。' }] });
  const compile = () => compileTimeline(capture, capture.plan.profile, { taskId: capture.taskId, captureArtifactId: 'a-test' });
  const { segments } = compile();
  const voices = segments.filter(({ narrationId }) => narrationId);
  assert.deepEqual(voices.map(({ narrationId, startMs, endMs }) => [narrationId, startMs, endMs]),
    [['intro', 250, 1350], ['line', 1350, 2050]]);
  assert.deepEqual(voices[1].cues, [{ startMs: 1400, endMs: 2000, text: '当前显示测试值。' }]);
  assert.deepEqual(capture.events.map(({ atMs }) => atMs), [250, 900, 2400]);
  assert.equal(segments.flatMap(({ overlays }) => overlays)[0].startMs, 900);
  capture.events[2].atMs = 2049;
  assert.throws(compile, { code: 'NEEDS_RERECORD' });
});

test('结果返回较慢时等待实测验证，每个锚点按方案顺序完整播放多段旁白', async (t) => {
  const { capture } = await mediaFixture(t);
  capture.events[1].atMs = 1500;
  for (const [id, anchor, durationMs] of [['intro', 'start', 600], ['detail', 'start', 500], ['end', 'verified', 200]]) {
    capture.plan.narration.push({ id, stepId: 'read', anchor, text: '查看页面。' });
    capture.audio.unshift({ narrationId: id, artifactId: 'a-' + id, durationMs,
      cues: [{ startMs: 0, endMs: durationMs, text: '查看页面。' }] });
  }
  const { segments } = compileTimeline(capture, capture.plan.profile, { taskId: capture.taskId, captureArtifactId: 'a-test' });
  assert.deepEqual(segments.filter(({ narrationId }) => narrationId).map(({ narrationId, startMs, endMs }) =>
    [narrationId, startMs, endMs]), [['intro', 250, 850], ['detail', 850, 1350], ['line', 1500, 2200], ['end', 2200, 2400]]);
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
  const ctx = await mediaFixture(t, async ({ projectDir, outputPath, composition }) => {
    assert.equal(await readFile(join(projectDir, 'assets', 'desktop.mp4'), 'utf8'), '合成原片');
    const html = await readFile(join(projectDir, 'index.html'), 'utf8');
    assert.match(html, /src="assets\/desktop.mp4"/);
    assert.match(html, /data-start="0.95"/);
    assert.doesNotMatch(composition.html, /<(audio|video|script)\b/);
    assert.deepEqual(composition.html.match(/<div class="clip[^>]+>/g), html.match(/<div class="clip[^>]+>/g));
    assert.deepEqual(composition.visuals, [{ startMs: 900, endMs: 2400 }, { startMs: 950, endMs: 1550 }]);
    assert.deepEqual(composition.voices, [{ startMs: 900, endMs: 1600 }]);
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

test('渲染超过原来的三十分钟仍可完成，手动停止仍能终止进程', async (t) => {
  const { root } = await mediaFixture(t);
  const cli = join(root, 'long-render.mjs');
  const outputPath = join(root, 'render.mp4');
  await writeFile(cli, `import { existsSync, writeFileSync } from 'node:fs';
    import { setTimeout as delay } from 'node:timers/promises';
    writeFileSync('started', '1');
    while (!existsSync('finish')) await delay(10);
    writeFileSync('render.mp4', '合成成片');`);
  const previous = process.env.DEMO_STUDIO_HYPERFRAMES;
  process.env.DEMO_STUDIO_HYPERFRAMES = cli;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    for (const cancel of [false, true]) {
      const controller = new AbortController();
      const result = renderHyperFrames({ projectDir: root, outputPath, fps: 25, signal: controller.signal })
        .catch((error) => error);
      try {
        for (let i = 0; i < 200 && !(await readFile(join(root, 'started')).catch(() => null)); i++) await delay(10);
        assert.equal(await readFile(join(root, 'started'), 'utf8'), '1');
        t.mock.timers.tick(24 * 60 * 60 * 1000);
        if (cancel) {
          controller.abort();
          assert.equal(await result, controller.signal.reason);
        } else {
          await writeFile(join(root, 'finish'), '1');
          assert.equal(await result, undefined);
          assert.equal(await readFile(outputPath, 'utf8'), '合成成片');
          await rm(join(root, 'finish'));
          await rm(join(root, 'started'));
        }
      } finally {
        controller.abort();
        await result;
      }
    }
  } finally {
    t.mock.timers.reset();
    if (previous === undefined) delete process.env.DEMO_STUDIO_HYPERFRAMES;
    else process.env.DEMO_STUDIO_HYPERFRAMES = previous;
  }
});

test('后期保留明确的工具失败原因，任务记录不回显工具原始输出', async (t) => {
  const ctx = await mediaFixture(t, renderHyperFrames);
  const cli = join(ctx.root, 'failing-hyperframes.mjs');
  await writeFile(cli, `process.stdout.write('@hf-progress invalid\\n@hf-progress {"code":"capture","pct":42}\\n');
    process.stdout.write('@hf-progress {"code":"capture","pct":42}\\n@hf-progress {"code":"synthetic-private-path","pct":55}\\n');
    process.stdout.write('@hf-progress {"code":"assemble","pct":90}\\n');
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
    const events = ctx.repository.listEvents(failed.taskId);
    assert.deepEqual(events.map((event) => event.payload.label).filter((label) => label?.includes('%')),
      ['渲染画面 · 42%', '合并音视频 · 90%']);
    assert.doesNotMatch(JSON.stringify(events), /synthetic-private-path/);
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
