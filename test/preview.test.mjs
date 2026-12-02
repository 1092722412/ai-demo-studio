import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { join, sep } from 'node:path';
import { runInNewContext } from 'node:vm';
import test from 'node:test';
import { strToU8, unzipSync, zipSync } from 'fflate';
import { createArtifactService } from '../dist-server/artifacts.js';
import { createPreviewService } from '../dist-server/preview.js';
import { buildSystemSource } from '../dist-server/system-source.js';
import { fixture, runningTask } from '../test-support/plan-fixture.mjs';

function generated(title) {
  return {
    'manifest.json': JSON.stringify({ title }),
    'page.html': '<main>合成预览</main>',
    'style.css': 'main { color: black; }',
    'app.js': 'document.title = "合成预览";',
    'seed/data.json': '{}',
    'seed/state.json': '{}',
    'server.mjs': 'throw new Error("不能执行 ZIP 内的服务端代码");',
  };
}

test('旧版样例读取使用受保护的数据接口，其他 fetch 不携带演示令牌', async (t) => {
  const ctx = await fixture(t);
  await publish(ctx, { ...generated('旧版样例'), 'app.js': "fetch('./seed/data.json'); fetch('./seed/state.json');",
    'seed/data.json': '{"items":[1]}', 'seed/state.json': '{"selected":2}' });
  const origin = await openPreview(ctx.request);
  const page = await (await fetch(origin + '/demo', { headers: { 'sec-fetch-dest': 'iframe' } })).text();
  const scriptPath = page.match(/src="([^"]+legacy-seed\.js)"/)?.[1];
  assert.ok(scriptPath);
  assert.ok(page.indexOf(scriptPath) < page.indexOf('/app.js'));
  const token = page.match(/name="demo-token" content="([^"]+)"/)[1];
  const window = { fetch(path, init) {
    if (path.startsWith('/api/')) return fetch(origin + path, { ...init, headers: { ...Object.fromEntries(init.headers), origin: 'null' } });
    return { path, init };
  } };
  runInNewContext(await (await fetch(origin + scriptPath)).text(), { window, Headers,
    document: { querySelector: () => ({ content: token }) } });
  assert.deepEqual(await (await window.fetch('./seed/data.json')).json(), { items: [1] });
  assert.deepEqual(await (await window.fetch('./seed/state.json')).json(), { selected: 2 });
  const options = { method: 'POST' };
  assert.equal(window.fetch('./seed/data.json', options).init, options);
  assert.equal(window.fetch('https://example.invalid/seed/data.json').init, undefined);
  assert.equal((await fetch(origin + '/seed/data.json')).status, 404);
  assert.equal((await fetch(origin + '/api/seed', { headers: { origin: 'null' } })).status, 403);
});

async function publish({ repository, id }, entries, partial = false) {
  const task = repository.listTasks(id)[0] ?? runningTask(repository, id, 't-preview');
  const bytes = zipSync(Object.fromEntries(Object.entries(entries).map(([name, value]) => [name, strToU8(value)])));
  return createArtifactService(repository).publishArtifact(task.id, {
    kind: 'source', extension: '.zip', mime: 'application/zip', bytes, partial,
    metadata: { sourceKind: 'generated', adapterId: 'generated-local-node' },
  });
}

async function openPreview(request) {
  const response = await request('POST', '/preview', {});
  assert.equal(response.statusCode, 200, response.body);
  const { previewUrl } = response.json().data;
  assert.match(previewUrl, /^http:\/\/127\.0\.0\.1:\d+$/);
  return previewUrl;
}

for (const withMocks of [false, true]) test(
  (withMocks ? '带业务接口' : '旧版无接口声明') + '的源码在工作台预览与解压独立启动时使用同一资源',
  { timeout: 15000 }, async (t) => {
  const { id, repository, request, root } = await fixture(t);
  const mockRoute = (name) => ({ path: '/api/v1/' + name, method: 'GET', source: 'empty' });
  const mockPagesJson = JSON.stringify([{ page: 'workspace', enter: [mockRoute('device-types')],
    actions: [{ button: 'inspect', routes: ['device-summary', 'device-labels', 'device-locations', 'device-alerts',
      'device-statuses', 'device-owners', 'device-groups', 'device-trends', 'device-profiles', 'device-models',
      'device-policies', 'device-ports', 'device-health', 'device-availability'].map(mockRoute) }] }]);
  const project = { title: '合成风格交付',
    body: '<div data-demo-shell><main id="workspace"><button id="inspect">查看</button></main></div>',
    css: 'main { display: block; }', script: 'document.title = "完成";', seedJson: '{}', stateJson: '{}',
    ...(withMocks ? { mockPagesJson } : {}),
    controls: [{ id: 'workspace', label: '演示' }], acceptance: [{ operation: '打开', result: '显示演示' }] };
  const preset = { version: 1, paletteId: 'mint', styleId: 'list-detail' };
  const zip = await buildSystemSource({ kind: 'system', project, skill: { name: 'bid-demo-system', digest: 'a'.repeat(64) } }, preset);
  await createArtifactService(repository).publishArtifact(runningTask(repository, id, 't-style-preview').id, zip);
  const previewUrl = await openPreview(request);
  const unpacked = join(root, 'standalone');
  await mkdir(join(unpacked, 'seed'), { recursive: true });
  for (const [name, bytes] of Object.entries(unzipSync(zip.bytes))) await writeFile(join(unpacked, name), bytes);
  const child = spawn(process.execPath, ['server.mjs'], { cwd: unpacked, env: { ...process.env, DEMO_PORT: '0' }, windowsHide: true });
  const closed = once(child, 'close');
  try {
    const [output] = await Promise.race([once(child.stdout, 'data'), closed.then(() => { throw new Error('独立服务提前退出。'); })]);
    const standaloneUrl = String(output).match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
    assert.ok(standaloneUrl, String(output));
    for (const url of [previewUrl, standaloneUrl]) {
      const document = await fetch(url + '/demo', { headers: { 'sec-fetch-dest': 'iframe' } });
      const html = await document.text();
      assert.match(html, /<body data-demo-style="list-detail">/);
      const token = /name="demo-token" content="([^"]+)"/.exec(html)[1];
      const mock = await fetch(url + '/api/v1/device-types', { headers: { Origin: 'null', 'X-Demo-Token': token } });
      assert.equal(mock.status, withMocks ? 200 : 404);
      if (withMocks) assert.deepEqual(await mock.json(), {});
      const css = await (await fetch(url + '/demo-ui.css')).text();
      assert.equal(css, await readFile(join(unpacked, 'demo-ui.css'), 'utf8'));
      assert.match(css, /--demo-accent: #0d6b52/);
      assert.equal(await (await fetch(url + '/demo-ui.js')).text(), await readFile(join(unpacked, 'demo-ui.js'), 'utf8'));
    }
  } finally {
    child.kill();
    await closed;
  }
});

test('并发打开同一源码共用健康预览，项目与方案保持原状', async (t) => {
  const setup = await fixture(t);
  const { app, repository, id, request } = setup;
  await publish(setup, generated('合成预览一'));
  repository.updateProject({ ...repository.getProject(id), stage: 'requirements' });
  const project = repository.getProject(id);
  const plan = repository.getPlan(id);
  const endpoint = '/api/v1/projects/' + id + '/preview';
  const inject = (origin) => app.inject({ method: 'POST', url: endpoint, headers: { host: '127.0.0.1:17860', origin } });
  assert.equal((await inject('http://127.0.0.1:17861')).statusCode, 403);
  const [url, repeated] = await Promise.all([openPreview(request), openPreview(request)]);
  assert.equal(url, repeated);
  const bodyless = await inject('http://127.0.0.1:17860');
  assert.equal(bodyless.statusCode, 200, bodyless.body);
  assert.equal(bodyless.json().data.previewUrl, url);
  assert.deepEqual(await (await fetch(url + '/api/health')).json(), { status: 'ok' });
  assert.match(await (await fetch(url)).text(), /<title>合成预览一<\/title>.*sandbox="allow-scripts allow-forms"/);
  assert.equal((await fetch(url + '/demo')).status, 403);
  const document = await fetch(url + '/demo', { headers: { 'sec-fetch-dest': 'iframe' } });
  assert.match(document.headers.get('content-security-policy'), /^sandbox allow-scripts allow-forms;/);
  assert.match(await document.text(), /合成预览/);
  assert.deepEqual(repository.getProject(id), project);
  assert.deepEqual(repository.getPlan(id), plan);
});

test('录制适配器复用当前预览，观察脚本仅在本次录制页面下启用并保留沙箱', async (t) => {
  const ctx = await fixture(t);
  const source = await publish(ctx, generated('合成录制入口'));
  const previews = createPreviewService(ctx.repository);
  try {
    const { previewUrl } = await previews.open(ctx.id);
    const target = await previews.recordingTarget(ctx.id, source.id);
    assert.equal(target.url, previewUrl + '/');
    assert.equal(target.workerPort, Number(new URL(previewUrl).port));
    assert.equal(target.framePath, '/demo');
    assert.ok(target.data.statePath.startsWith(join(ctx.repository.getProjectRoot(ctx.id), 'previews') + sep));
    assert.equal(await readFile(target.data.statePath, 'utf8'), '{}');
    assert.equal(await readFile(target.data.seedPath, 'utf8'), '{}');
    const recordingUrl = target.url + '?__studio_record=' + target.observer.browser;
    const page = await fetch(recordingUrl);
    assert.match(page.headers.get('content-security-policy'), /frame-ancestors 'none'/);
    const html = await page.text();
    assert.match(html, /recording-host\.js.*sandbox="allow-scripts allow-forms" data-studio-recording/);
    const businessFrame = html.match(/<iframe\b[^>]*data-studio-recording[^>]*>/)?.[0];
    assert.match(businessFrame, /\baria-label="演示系统"/);
    assert.doesNotMatch(businessFrame, /\btitle=/);
    assert.match(html, /<title[^>]*>录制 · 合成录制入口<\/title>/);
    const cleanPage = await (await fetch(target.url)).text();
    assert.match(cleanPage, /recording-entry\.js/);
    assert.doesNotMatch(cleanPage, /recording-host\.js/);
    const [, frameUrl] = html.match(/data-studio-recording src="([^"]+)"/);
    assert.ok(!frameUrl.includes(target.observer.browser));
    const headers = { 'sec-fetch-dest': 'iframe' };
    const frame = await fetch(new URL(frameUrl, target.url), { headers });
    assert.match(frame.headers.get('content-security-policy'), /^sandbox allow-scripts allow-forms;/);
    assert.match(await frame.text(), /recording-dom\.js/);
    await target.close();
    assert.doesNotMatch(await (await fetch(recordingUrl)).text(), /recording-host\.js/);
    assert.doesNotMatch(await (await fetch(new URL(frameUrl, target.url), { headers })).text(), /recording-dom\.js/);
    await assert.rejects(previews.recordingTarget(ctx.id, 'a-stale'), { code: 'PLAN_STALE' });
    assert.equal((await previews.open(ctx.id)).previewUrl, previewUrl);
  } finally {
    await previews.close();
  }
});

test('快速自测复制保留策略的数据，每次使用独立预览并清理临时数据', async (t) => {
  const ctx = await fixture(t);
  const source = await publish(ctx, { ...generated('合成自测'), 'seed/state.json': '{"count":0}' });
  const previews = createPreviewService(ctx.repository);
  try {
    const current = await previews.recordingTarget(ctx.id, source.id);
    await writeFile(current.data.statePath, '{"count":7}');
    await current.close();
    const first = await previews.rehearsalTarget(ctx.id, source.id, 'keep');
    assert.notEqual(first.url, current.url);
    assert.notEqual(first.data.statePath, current.data.statePath);
    assert.equal(await readFile(first.data.statePath, 'utf8'), '{"count":7}');
    await writeFile(first.data.statePath, '{"count":12}');
    await first.close();
    await assert.rejects(readFile(first.data.statePath), { code: 'ENOENT' });
    const second = await previews.rehearsalTarget(ctx.id, source.id, 'seed');
    assert.equal(await readFile(second.data.statePath, 'utf8'), '{"count":0}');
    await second.close();
    assert.equal(await readFile(current.data.statePath, 'utf8'), '{"count":7}');
    assert.equal((await previews.open(ctx.id)).previewUrl + '/', current.url);
    await assert.rejects(previews.rehearsalTarget(ctx.id, 'a-stale', 'keep'), { code: 'PLAN_STALE' });
  } finally {
    await previews.close();
  }
});

test('自定义录制域名只在当前观察会话内被接受', async (t) => {
  const ctx = await fixture(t);
  const source = await publish(ctx, generated('合成录制域名'));
  let displayAddress;
  const previews = createPreviewService(ctx.repository, (server) => new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      displayAddress = 'http://127.0.0.1:' + server.address().port;
      resolve();
    });
  }));
  try {
    const { previewUrl } = await previews.open(ctx.id);
    const port = new URL(previewUrl).port;
    const hostname = 'ops-demo.test';
    const throughLoopback = (path, website = hostname, extra = {}, address = displayAddress) => new Promise((resolve, reject) => {
      const req = httpRequest(address + path, { agent: false, headers: { host: website, ...extra } }, (response) => {
        response.setEncoding('utf8');
        let body = '';
        response.on('data', (chunk) => { body += chunk; });
        response.on('end', () => resolve(new Response(body, { status: response.statusCode, headers: response.headers })));
        response.on('error', reject);
      });
      req.on('error', reject);
      req.end();
    });
    assert.equal((await throughLoopback('/', hostname, {}, previewUrl)).status, 403);
    const target = await previews.recordingTarget(ctx.id, source.id, hostname);
    assert.equal(target.url, 'http://' + hostname + '/');
    assert.equal(target.workerPort, Number(port));
    assert.equal((await throughLoopback('/', 'wrong.test')).status, 403);
    const response = await throughLoopback('/?__studio_record=' + target.observer.browser);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-security-policy'), /frame-ancestors 'none'/);
    const [, frameUrl] = (await response.text()).match(/data-studio-recording src="([^"]+)"/);
    const entry = await throughLoopback('/');
    assert.equal(entry.status, 403);
    assert.match(await entry.text(), /recording-entry\.js/);
    assert.equal((await throughLoopback('/demo', hostname, { 'sec-fetch-dest': 'iframe' })).status, 403);
    const frame = await throughLoopback(frameUrl);
    assert.equal(frame.status, 200);
    assert.match(frame.headers.get('content-security-policy'), /script-src http:\/\/ops-demo\.test;/);
    assert.match(await frame.text(), /recording-dom\.js/);
    await target.close();
    await assert.rejects(throughLoopback('/'), { code: 'ECONNREFUSED' });
    assert.equal((await fetch(previewUrl)).status, 200);
  } finally {
    await previews.close();
  }
});

test('已登记的旧格式源码沿用固定录入页面与初始记录', async (t) => {
  const setup = await fixture(t);
  await publish(setup, {
    'spec.json': JSON.stringify({ title: '旧格式合成项目', fields: [] }),
    'seed/records.json': '[{"id":"record-1","values":{}}]',
    'index.html': '<script>throw new Error("应使用固定旧模板")</script>',
  });
  const url = await openPreview(setup.request);
  const page = await fetch(url);
  assert.match(page.headers.get('content-security-policy'), /^sandbox /);
  assert.match(await page.text(), /id="record-form"/);
  assert.equal((await (await fetch(url + '/api/spec')).json()).title, '旧格式合成项目');
  assert.deepEqual(await (await fetch(url + '/api/records')).json(), [{ id: 'record-1', values: {} }]);
  const saved = await fetch(url + '/api/records', {
    method: 'POST', headers: { Origin: url, 'Content-Type': 'application/json' }, body: '{}',
  });
  assert.equal(saved.status, 201);
  await saved.json();
});

test('拒绝未发布、不可用、缺失和不受支持的当前源码', async (t) => {
  const setup = await fixture(t);
  const { repository, id, request } = setup;
  const rejected = async () => {
    const response = await request('POST', '/preview', {});
    assert.equal(response.statusCode, 422, response.body);
    assert.equal(response.json().error.code, 'SOURCE_CHECK_FAILED');
  };
  await rejected();
  await publish(setup, { 'app.js': 'void 0;' });
  await rejected();
  const partial = await publish(setup, generated('未完整发布的合成项目'), true);
  repository.updateProject({ ...repository.getProject(id), currentSourceId: partial.id });
  await rejected();
  const source = await publish(setup, generated('合成项目'));
  const other = (await setup.send('POST', '/api/v1/projects', { title: '另一个合成项目', brief: '核对成果归属' })).json().data;
  repository.updateProject({ ...repository.getProject(other.id), currentSourceId: source.id });
  const foreign = await setup.send('POST', '/api/v1/projects/' + other.id + '/preview', {});
  assert.equal(foreign.statusCode, 422, foreign.body);
  assert.equal(foreign.json().error.code, 'SOURCE_CHECK_FAILED');
  const url = await openPreview(request);
  await rm(repository.getArtifactPath(id, source.id).path);
  await rejected();
  await assert.rejects(fetch(url));
  assert.equal(repository.getProject(id).currentSourceId, source.id);
});

test('已打开的源码包被截断后回收旧预览', async (t) => {
  const setup = await fixture(t);
  const { repository, id, request } = setup;
  const source = await publish(setup, generated('将被截断的合成源码'));
  const url = await openPreview(request);
  await writeFile(repository.getArtifactPath(id, source.id).path, '截断');
  const response = await request('POST', '/preview', {});
  assert.equal(response.statusCode, 422, response.body);
  assert.equal(response.json().error.code, 'SOURCE_CHECK_FAILED');
  await assert.rejects(fetch(url));
});

test('固定模板启动失败时清理临时目录，随后可打开替换的源码', async (t) => {
  const setup = await fixture(t);
  const { repository, id, request } = setup;
  const source = await publish(setup, { ...generated('损坏的合成项目'), 'manifest.json': '{' });
  const response = await request('POST', '/preview', {});
  assert.equal(response.statusCode, 503, response.body);
  assert.equal(response.json().error.code, 'PREVIEW_UNAVAILABLE');
  assert.deepEqual(await readdir(join(repository.getProjectRoot(id), 'previews')), []);
  assert.equal(repository.getProject(id).currentSourceId, source.id);
  await publish(setup, generated('替换后可打开'));
  await openPreview(request);
});

test('健康响应不合格时回收已监听的端口，同一源码可重试', async (t) => {
  const setup = await fixture(t);
  const { repository, id, request } = setup;
  await publish(setup, generated('合成健康检查'));
  const realFetch = globalThis.fetch;
  let failedUrl;
  const health = t.mock.method(globalThis, 'fetch', async (url, options) => {
    const response = await realFetch(url, options);
    assert.equal(response.status, 200);
    await response.json();
    failedUrl = new URL(url).origin;
    return Response.json({ status: 'starting' });
  });
  const failed = await request('POST', '/preview', {});
  health.mock.restore();
  assert.equal(failed.statusCode, 503, failed.body);
  assert.ok(failedUrl);
  await assert.rejects(fetch(failedUrl));
  assert.deepEqual(await readdir(join(repository.getProjectRoot(id), 'previews')), []);
  await openPreview(request);
});

test('当前源码替换与 Fastify 关闭回收服务和临时数据，保留 ZIP', async (t) => {
  const setup = await fixture(t);
  const { app, repository, id, request } = setup;
  const previewDirectory = join(repository.getProjectRoot(id), 'previews');
  const old = await publish(setup, generated('旧合成预览'));
  const oldUrl = await openPreview(request);
  const oldPath = repository.getArtifactPath(id, old.id).path;
  const current = await publish(setup, generated('新合成预览'));
  const currentPath = repository.getArtifactPath(id, current.id).path;
  const url = await openPreview(request);
  assert.notEqual(url, oldUrl);
  assert.match(await (await fetch(url)).text(), /新合成预览/);
  await assert.rejects(fetch(oldUrl));
  assert.equal((await readdir(previewDirectory)).length, 1);
  await app.close();
  await assert.rejects(fetch(url));
  assert.deepEqual(await readdir(previewDirectory), []);
  assert.equal((await readFile(oldPath)).length, old.bytes);
  assert.equal((await readFile(currentPath)).length, current.bytes);
});

test('健康检查期间替换源码时拒绝返回旧地址并回收端口', async (t) => {
  const setup = await fixture(t);
  const { request } = setup;
  await publish(setup, generated('检测中的旧源码'));
  const realFetch = globalThis.fetch;
  const probing = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const health = t.mock.method(globalThis, 'fetch', async (url, options) => {
    probing.resolve(new URL(url).origin);
    await resume.promise;
    return realFetch(url, options);
  });
  const opening = request('POST', '/preview', {});
  const oldUrl = await Promise.race([probing.promise, opening.then((response) => {
    assert.fail('预览未进入健康检查：' + response.body);
  })]);
  try {
    await publish(setup, generated('可打开的新源码'));
  } finally {
    resume.resolve();
  }
  const stale = await opening;
  health.mock.restore();
  assert.equal(stale.statusCode, 409, stale.body);
  assert.equal(stale.json().error.code, 'RESOURCE_BUSY');
  await assert.rejects(fetch(oldUrl));
  const current = await openPreview(request);
  assert.match(await (await fetch(current)).text(), /可打开的新源码/);
});

test('工作台关闭时同时终止活动事件流和预览', async (t) => {
  const setup = await fixture(t);
  const { app, request } = setup;
  const source = await publish(setup, generated('工作台关闭时的合成预览'));
  const previewUrl = await openPreview(request);
  const studioUrl = await app.listen({ host: '127.0.0.1', port: 0 });
  const stream = await fetch(studioUrl + '/api/v1/tasks/' + source.taskId + '/events', {
    signal: AbortSignal.timeout(2000),
  });
  assert.equal(stream.status, 200);
  await app.close();
  await stream.text();
  await assert.rejects(fetch(previewUrl));
});
