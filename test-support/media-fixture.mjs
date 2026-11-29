import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createArtifactService } from '../dist-server/artifacts.js';
import { fixture, makePlan, runningTask, sourceZip, waitForTask } from './plan-fixture.mjs';

export async function mediaFixture(t, render = async ({ outputPath }) => writeFile(outputPath, '合成成片'), openStudio) {
  const ctx = await fixture(t, undefined, undefined, undefined, {
    render, openStudio, probeVideo: async () => ({ durationMs: 3000, widthPx: 640, heightPx: 360 }),
  });
  const { repository, id, send, request } = ctx;
  const task = runningTask(repository, id, 't-synthetic-record', 'record');
  const artifacts = createArtifactService(repository);
  const publish = (kind, extension, mime, bytes, metadata) => artifacts.publishArtifact(task.id, {
    kind, extension, mime, bytes: typeof bytes === 'string' ? Buffer.from(bytes) : bytes, metadata,
  });
  const source = await publish('source', '.zip', 'application/zip', sourceZip(), { sourceKind: 'imported', adapterId: 'synthetic' });
  const script = await publish('script', '.zip', 'application/zip', sourceZip());
  const raw = await publish('capture', '.mp4', 'video/mp4', '合成原片');
  const speech = await publish('media', '.mp3', 'audio/mpeg', '合成语音', { subtype: 'recording_speech', narrationId: 'line' });
  const plan = makePlan(id);
  plan.layers.push({ id: 'result-box', type: 'box', stepId: 'read', anchor: 'verified', target: 'result', color: '#FFFF00', z: 2 });
  const capture = { kind: 'capture', projectId: id, taskId: task.id, sourceArtifactId: source.id, scriptArtifactId: script.id,
    rawArtifactId: raw.id, complete: true, durationMs: 3000, widthPx: 640, heightPx: 360, plan,
    timebase: { unit: 'ms', origin: 'firstVideoFrame', syncSamples: [{ monotonicMs: 100, videoMs: 0 }, { monotonicMs: 3100, videoMs: 3000 }] },
    events: [{ stepId: 'read', anchor: 'start', atMs: 250 }, {
      stepId: 'read', anchor: 'verified', atMs: 900, rects: [{ target: 'result', rectPx: { x: 80, y: 200, width: 100, height: 30 } }],
    }, { stepId: 'read', anchor: 'end', atMs: 2400 }],
    checks: [{ ...plan.steps[0].checks[0], stepId: 'read', actual: '实际测试值', passed: true }],
    audio: [{ narrationId: 'line', artifactId: speech.id, durationMs: 700, cues: [{ startMs: 50, endMs: 650, text: '当前显示测试值。' }] }],
  };
  const manifest = await publish('media', '.json', 'application/json', JSON.stringify(capture), { subtype: 'capture_manifest' });
  const finishRecord = { ...task, state: 'succeeded', endedAt: new Date().toISOString(), result: {
    captureArtifactId: manifest.id, rawArtifactId: raw.id,
  } };
  repository.saveTask(finishRecord);
  const currentPlan = await request('GET', '/plan');
  await request('PUT', '/plan', { draft: plan }, { 'if-match': currentPlan.headers.etag });
  function changeIndex(sql, ...args) {
    const database = new DatabaseSync(join(ctx.root, 'studio.sqlite'));
    try { database.prepare(sql).run(...args); } finally { database.close(); }
  }
  const rewrite = async (contents) => {
    const bytes = Buffer.from(JSON.stringify(contents));
    await writeFile(repository.getArtifactPath(id, manifest.id).path, bytes);
    changeIndex('UPDATE artifact SET bytes = ? WHERE id = ?', bytes.length, manifest.id);
  };
  const start = (requestId, settingsOverride) => request('POST', '/renders', { requestId, captureArtifactId: manifest.id, settingsOverride });
  const done = (response) => waitForTask(send, response.json().data.taskId);
  const content = (artifactId) => send('GET', '/api/v1/artifacts/' + artifactId + '/content?projectId=' + id);
  return { ...ctx, source, script, raw, speech, capture, manifest, start, done, content, rewrite,
    setState: (artifact, state) => changeIndex('UPDATE artifact SET state = ? WHERE id = ?', state, artifact.id),
    rawBytes: () => readFile(repository.getArtifactPath(id, raw.id).path, 'utf8') };
}
