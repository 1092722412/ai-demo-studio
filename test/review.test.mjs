import assert from 'node:assert/strict';
import test from 'node:test';
import { mediaFixture } from '../test-support/media-fixture.mjs';

test('时间点评论及通过绑定成片，纯样式重渲回到待审并保留五类入口', async (t) => {
  const ctx = await mediaFixture(t);
  const first = (await ctx.done(await ctx.start('first'))).result;
  const review = (videoArtifactId, decision, timeMs, comment = '') =>
    ctx.request('POST', '/reviews', { videoArtifactId, decision, timeMs, comment });
  assert.equal((await review(first.videoArtifactId, 'comment', 3150, '越界')).statusCode, 422);
  assert.equal((await review(first.videoArtifactId, 'comment', 1200, '核对标注')).statusCode, 201);
  assert.equal((await review(first.videoArtifactId, 'accepted')).statusCode, 201);
  assert.equal(ctx.repository.getProject(ctx.id).stage, 'delivered');
  assert.equal((await review(first.videoArtifactId, 'changes_requested', 1200, '调整颜色')).statusCode, 201);
  assert.equal(ctx.repository.getProject(ctx.id).stage, 'review');
  assert.equal((await review(first.videoArtifactId, 'accepted')).statusCode, 201);
  const second = (await ctx.done(await ctx.start('style', { subtitle: { color: '#00FFFF' }, layerStyles: {
    'result-box': { color: '#FF0000' },
  } }))).result;
  assert.notEqual(first.videoArtifactId, second.videoArtifactId);
  assert.equal(ctx.repository.getProject(ctx.id).stage, 'review');
  assert.equal((await review(first.videoArtifactId, 'accepted')).statusCode, 409);
  assert.equal((await review(first.videoArtifactId, 'comment', 950, '旧片记录')).statusCode, 201);
  const comments = (await ctx.request('GET', '/reviews?videoArtifactId=' + first.videoArtifactId)).json().data;
  assert.ok(comments.some(({ timeMs, comment }) => timeMs === 1200 && comment === '核对标注'));
  const manifest = (await ctx.content(second.renderManifestArtifactId)).json();
  assert.equal(manifest.profile.subtitle.color, '#00FFFF');
  assert.equal(manifest.segments.flatMap(({ overlays }) => overlays)[0].color, '#FF0000');
  const listed = (await ctx.request('GET', '/artifacts')).json().data;
  for (const [kind, id] of [['source', ctx.source.id], ['script', ctx.script.id], ['capture', ctx.raw.id], ['video', second.videoArtifactId]]) {
    assert.ok(listed.some((item) => item.kind === kind && item.id === id && item.state === 'available'));
    assert.equal((await ctx.content(id)).statusCode, 200);
  }
  assert.equal((await ctx.request('GET', '/plan')).statusCode, 200);
  const plan = await ctx.request('GET', '/plan?download=1');
  assert.equal(plan.statusCode, 200, plan.body);
  assert.equal(plan.json().projectId, ctx.id);
  assert.equal((await ctx.content(first.videoArtifactId)).statusCode, 200);
});
