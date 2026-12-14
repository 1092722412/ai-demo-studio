import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { strFromU8, unzipSync } from 'fflate';
import { mediaFixture } from '../test-support/media-fixture.mjs';
import { createMediaStudio } from '../dist-server/media-studio.js';

function deleteProject(ctx) {
  const host = '127.0.0.1:17860';
  return ctx.app.inject({ method: 'DELETE', url: '/api/v1/projects/' + ctx.id, headers: { host, origin: 'http://' + host } });
}

test('删除项目在移走目录前关闭 Studio，关闭失败时保留项目供重试', async (t) => {
  let attempts = 0;
  const ctx = await mediaFixture(t, undefined, async ({ projectDir }) => ({
    url: 'http://127.0.0.1:12345/',
    async close() {
      await readFile(join(projectDir, 'index.html'));
      if (++attempts === 1) throw new Error('模拟进程仍占用目录');
    },
  }));
  const { videoArtifactId } = (await ctx.done(await ctx.start('initial'))).result;
  assert.equal((await ctx.request('POST', '/media-studio', { videoArtifactId })).statusCode, 200);
  assert.equal((await deleteProject(ctx)).statusCode, 409);
  assert.equal(ctx.repository.getProject(ctx.id).currentVideoId, videoArtifactId);
  assert.equal((await deleteProject(ctx)).statusCode, 204);
  assert.equal(attempts, 2);
  assert.equal(ctx.repository.getProject(ctx.id), null);
});

test('删除项目等待启动中的 Studio，收尾时拒绝再次打开', { timeout: 10000 }, async (t) => {
  const launching = Promise.withResolvers();
  const launched = Promise.withResolvers();
  const closing = Promise.withResolvers();
  const closed = Promise.withResolvers();
  let starts = 0;
  const ctx = await mediaFixture(t, undefined, async () => {
    starts++;
    launching.resolve();
    await launched.promise;
    return { url: 'http://127.0.0.1:12345/', async close() { closing.resolve(); await closed.promise; } };
  });
  const { videoArtifactId } = (await ctx.done(await ctx.start('initial'))).result;
  const open = () => ctx.request('POST', '/media-studio', { videoArtifactId });
  const opening = open();
  await launching.promise;
  const deleting = deleteProject(ctx);
  try {
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(ctx.repository.getProject(ctx.id));
    launched.resolve();
    assert.equal((await opening).statusCode, 409);
    await closing.promise;
    assert.equal((await open()).statusCode, 409);
    assert.ok(ctx.repository.getProject(ctx.id));
  } finally {
    launched.resolve();
    closed.resolve();
    await deleting;
  }
  assert.equal((await deleting).statusCode, 204);
  assert.equal(starts, 1);
  assert.equal(ctx.repository.getProject(ctx.id), null);
});

test('成片已发布但编辑器仍在关闭时，删除项目等待同一次关闭', { timeout: 10000 }, async (t) => {
  const closed = Promise.withResolvers();
  let stops = 0;
  const ctx = await mediaFixture(t, undefined, async () => ({
    url: 'http://127.0.0.1:12345/', async close() { stops++; await closed.promise; },
  }));
  try {
    const { videoArtifactId } = (await ctx.done(await ctx.start('initial'))).result;
    assert.equal((await ctx.request('POST', '/media-studio', { videoArtifactId })).statusCode, 200);
    const next = await ctx.request('POST', '/renders', { requestId: 'edited', videoArtifactId });
    assert.equal((await ctx.done(next)).state, 'succeeded');
    assert.equal(stops, 1);
    const deleting = deleteProject(ctx);
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(ctx.repository.getProject(ctx.id));
    closed.resolve();
    assert.equal((await deleting).statusCode, 204);
    assert.equal(stops, 1);
  } finally {
    closed.resolve();
  }
});

test('按项目回收不关闭其他项目的 Studio，重复关闭无副作用', async (t) => {
  const { root, repository, id } = await mediaFixture(t);
  const closed = [];
  const studio = createMediaStudio(async ({ projectDir }) => ({
    url: 'http://127.0.0.1:12345/', async close() { closed.push(projectDir); },
  }));
  const directory = repository.getProjectRoot(id);
  try {
    await studio.open(id, directory, 'http://127.0.0.1:17860');
    await studio.open('other', root, 'http://127.0.0.1:17860');
    await studio.closeProject(id);
    await studio.closeProject(id);
    assert.deepEqual(closed, [directory]);
  } finally {
    await studio.close();
  }
  assert.deepEqual(closed, [directory, root]);
});

test('从当前成片打开 Studio，保存的字幕和裁剪进入新成片及其工程', async (t) => {
  let editor;
  const ctx = await mediaFixture(t, undefined, async ({ projectDir }) => {
    editor = join(projectDir, 'index.html');
    return { url: 'http://127.0.0.1:12345/#project/draft', close: async () => {} };
  });
  const first = (await ctx.done(await ctx.start('initial'))).result;
  const open = (videoArtifactId) => ctx.request('POST', '/media-studio', { videoArtifactId });
  const render = (requestId) => ctx.request('POST', '/renders', { requestId, videoArtifactId: first.videoArtifactId });
  const opened = await open(first.videoArtifactId);
  assert.equal(opened.statusCode, 200);
  assert.match(opened.json().data.url, /^http:\/\/127\.0\.0\.1:/);
  const original = await readFile(editor, 'utf8');
  await writeFile(editor, original.replace('当前显示测试值。', '修正 &amp; 核对').replace('data-duration="0.6"', 'data-duration="0.4"'));
  const started = await render('saved-editor');
  assert.equal(started.statusCode, 202);
  assert.equal((await render('saved-editor')).json().data.taskId, started.json().data.taskId);
  const second = await ctx.done(started);
  assert.equal(second.state, 'succeeded');
  const timeline = (await ctx.content(second.result.timelineArtifactId)).json();
  assert.deepEqual(timeline.segments.flatMap(({ cues }) => cues), [{ startMs: 950, endMs: 1350, text: '修正 & 核对' }]);
  const bundle = unzipSync((await ctx.content(second.result.projectArtifactId)).rawPayload);
  assert.match(strFromU8(bundle['index.html']), /修正 &amp; 核对/);
  assert.equal(ctx.repository.getProject(ctx.id).currentVideoId, second.result.videoArtifactId);
  assert.equal((await open(first.videoArtifactId)).statusCode, 409);
  assert.equal((await open(second.result.videoArtifactId)).statusCode, 200);
  assert.match(await readFile(editor, 'utf8'), /修正 &amp; 核对/);
});

test('拒绝超出旁白范围的字幕编辑，保留当前成片', async (t) => {
  let editor;
  let saving = true;
  let paused = false;
  const ctx = await mediaFixture(t, undefined, async ({ projectDir }) => {
    editor = join(projectDir, 'index.html');
    return { url: 'http://127.0.0.1:12345/', close: async () => {}, pauseWrites() {
      if (saving) return undefined;
      assert.equal(paused, false);
      paused = true;
      return () => { paused = false; };
    } };
  });
  const { videoArtifactId } = (await ctx.done(await ctx.start('initial'))).result;
  assert.equal((await ctx.request('POST', '/media-studio', { videoArtifactId })).statusCode, 200);
  const html = await readFile(editor, 'utf8');
  const save = (requestId) => ctx.request('POST', '/renders', { requestId, videoArtifactId });
  assert.equal((await save('saving')).statusCode, 409);
  saving = false;
  await writeFile(editor, html.replace('data-duration="0.6"', 'data-duration="1.2"'));
  const response = await ctx.request('POST', '/renders', { requestId: 'out-of-range', videoArtifactId });
  assert.equal(response.statusCode, 422);
  assert.equal(paused, false);
  await writeFile(editor, html.replace('</body>', '<div id="added" data-start="0" data-duration="1">新增</div></body>'));
  assert.equal((await save('added-clip')).statusCode, 422);
  await writeFile(editor, html.replace('border-color:#FFFF00', 'border-color:#00FFFF'));
  assert.equal((await save('changed-style')).statusCode, 422);
  assert.equal(ctx.repository.getProject(ctx.id).currentVideoId, videoArtifactId);
});

test('编辑渲染失败后解锁 Studio，并保留可重试的草稿', async (t) => {
  let editor;
  let paused = false;
  let fail = false;
  let pausedAtRender = false;
  const ctx = await mediaFixture(t, async ({ outputPath }) => {
    if (fail) {
      pausedAtRender = paused;
      throw new Error('合成渲染失败');
    }
    await writeFile(outputPath, '合成输出');
  }, async ({ projectDir }) => {
    editor = join(projectDir, 'index.html');
    return { url: 'http://127.0.0.1:12345/', close: async () => {}, pauseWrites() {
      paused = true;
      return () => { paused = false; };
    } };
  });
  const { videoArtifactId } = (await ctx.done(await ctx.start('initial'))).result;
  assert.equal((await ctx.request('POST', '/media-studio', { videoArtifactId })).statusCode, 200);
  const changed = (await readFile(editor, 'utf8')).replace('当前显示测试值。', '失败后可继续编辑。');
  await writeFile(editor, changed);
  const render = (requestId) => ctx.request('POST', '/renders', { requestId, videoArtifactId });
  fail = true;
  const failed = await ctx.done(await render('fails'));
  assert.equal(failed.state, 'failed');
  assert.equal(pausedAtRender, true);
  assert.equal(ctx.repository.getProject(ctx.id).currentVideoId, videoArtifactId);
  assert.equal(paused, false);
  assert.equal(await readFile(editor, 'utf8'), changed);
  fail = false;
  const retry = await ctx.done(await render('retry'));
  assert.equal(retry.state, 'succeeded');
  assert.notEqual(retry.result.videoArtifactId, videoArtifactId);
});
