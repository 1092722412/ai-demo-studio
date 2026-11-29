import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { createRecordingBridge } from '../template/recording-bridge.mjs';

test('录制观察只在当前预览的本机任务与录制标签之间传递，撤销后失效', async () => {
  const bridge = createRecordingBridge();
  const server = createServer((req, res) => bridge.handle(req, res, origin));
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const session = bridge.open();
  const other = createRecordingBridge().open();
  const browser = { origin, 'sec-fetch-site': 'same-origin', 'x-studio-observer': session.browser };
  const worker = { 'x-studio-observer': session.worker };
  const send = (endpoint, headers, body = {}) => fetch(origin + '/__studio_record/' + endpoint, {
    method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  try {
    assert.equal(bridge.page('<head></head>', other.browser, true), null);
    assert.match(bridge.page('<head></head>', session.browser, true), /recording-host\.js/);
    assert.equal((await send('browser', { ...browser, origin: 'null' })).status, 403);
    assert.equal((await send('worker', { 'x-studio-observer': session.browser })).status, 403);
    assert.equal((await send('worker', worker, { op: 'click' })).status, 400);
    const locator = { by: 'id', value: 'device' };
    const request = send('worker', worker, { op: 'read', locator });
    const command = await (await send('browser', browser)).json();
    assert.deepEqual(command.locator, locator);
    const result = { count: 1, state: { value: 'one' } };
    assert.equal((await send('browser', browser, { id: command.id, result, done: true })).status, 200);
    assert.deepEqual(await (await request).json(), result);
    session.close();
    assert.equal((await send('worker', worker, { op: 'status' })).status, 403);
    assert.equal(bridge.page('<head></head>', session.browser, false), null);
  } finally {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  }
});
