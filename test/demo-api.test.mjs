import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { checkGeneratedSystem, generationCheckBrowser } from '../server/generation-check.mjs';
import { inspectMockPages } from '../template/demo-api.mjs';
import { createGeneratedServer } from '../template/generated-server.mjs';

const empty = (name) => ({ path: '/api/v1/' + name, method: 'GET', source: 'empty' });
const query = { path: '/api/v1/port-metrics', method: 'GET', source: 'seed', collection: 'metrics', filters: ['device'] };
const save = { path: '/api/v1/saved-filters', method: 'POST', source: 'state', collection: 'filters' };
const update = { ...save, method: 'PATCH' };
const remove = { ...save, method: 'DELETE' };
const enter = ['devices', 'ports', 'metric-definitions', 'device-groups', 'port-types', 'metric-units', 'sampling-periods'].map(empty);
const action = ['traffic-summary', 'traffic-trends', 'traffic-thresholds', 'bandwidth-capacity', 'metric-availability', 'traffic-baseline'].map(empty);
const pages = [{ page: 'metrics', enter, actions: [{ button: 'query', routes: [query, ...action] },
  { button: 'save', routes: [save, update, remove] }] }];
const data = { metrics: [{ device: 'a', value: 72 }, { device: 'b', value: 24 }] };
const initial = { filters: [] };

test('业务接口声明按页面去重，少于 15 条时返回可修复问题', async () => {
  const invalid = [{ ...pages[0], enter: [...enter.slice(1), query] }];
  const issues = await checkGeneratedSystem({ mockPagesJson: JSON.stringify(invalid), title: '合成检查',
    body: '<main></main>', script: '', css: '',
    seedJson: JSON.stringify(data), stateJson: JSON.stringify(initial) }, new AbortController().signal);
  assert.equal(issues[0]?.rule, 'business-api');
  assert.match(issues[0].reason, /14.*15/);
});

test('生成校验在 Edge 核对单页和主要按钮的接口绑定', async () => {
  const [page] = pages;
  const candidate = { mockPagesJson: JSON.stringify([{ ...page, actions: [page.actions[0],
    { ...page.actions[1], inputValues: { device: 'b' } }] }]), title: '合成检查',
    body: '<main id="metrics"><button id="query">读取指标</button><form><input id="device" required><button id="save" disabled>保存</button></form></main>',
    script: `document.getElementById('query').onclick = () => setTimeout(() => DemoAPI.request('/api/v1/port-metrics', { params: { device: 'b' } }), 50);
      const device = document.getElementById('device');
      device.oninput = () => { document.getElementById('save').disabled = !device.value; };
      document.querySelector('form').onsubmit = (event) => {
        event.preventDefault();
        return DemoAPI.request('/api/v1/saved-filters', { method: 'POST', body: { device: device.value } });
      };`, css: '',
    seedJson: JSON.stringify(data), stateJson: JSON.stringify(initial) };
  const signal = new AbortController().signal;
  assert.deepEqual(await checkGeneratedSystem(candidate, signal), []);
  const issues = await checkGeneratedSystem({ ...candidate, body: candidate.body.replace('id="query"', 'id="unknown"') }, signal);
  assert.equal(issues[0]?.rule, 'business-api');
  assert.match(issues[0].reason, /query/);
});

test('新生成交付缺少接口声明时阻止发布', async () => {
  const project = { title: '合成检查', body: '<main></main>', script: '', css: '', seedJson: '{}', stateJson: '{}' };
  const issues = await checkGeneratedSystem(project, new AbortController().signal, undefined, { requireMockPages: true });
  assert.equal(issues[0]?.rule, 'business-api');
  assert.match(issues[0].reason, /mockPagesJson/);
});

test('诊断一次报告不同页面的接口冲突、数据集合和路径数量', () => {
  const { pages: runnable, issues } = inspectMockPages(JSON.stringify([
    pages[0],
    { page: 'detail', enter: [empty('port-metrics')], actions: [{ button: 'detail-read', routes: [query] }] },
    { page: 'summary', enter: [{ ...query, collection: 'absent' }], actions: [{ button: 'summary-read', routes: [null] }] },
  ]), JSON.stringify(data), JSON.stringify(initial));
  assert.equal(runnable, undefined);
  assert.ok(issues.some(({ page, check }) => page === 'detail' && check === 'route-conflict'));
  assert.ok(issues.some(({ page, check }) => page === 'detail' && check === 'route-count'));
  assert.ok(issues.some(({ page, check }) => page === 'summary' && check === 'collection'));
  assert.ok(issues.some(({ page, check }) => page === 'summary' && check === 'route'));
});

test('生成校验拒绝只有声明和阶段错位的业务请求', async () => {
  const candidate = { mockPagesJson: JSON.stringify(pages), title: '合成检查',
    body: '<main id="metrics"><button id="query">查询</button><button id="save">保存</button></main>', css: '',
    seedJson: JSON.stringify(data), stateJson: JSON.stringify(initial) };
  const signal = new AbortController().signal;
  const missing = await checkGeneratedSystem({ ...candidate, script: '/* 页面没有业务请求。 */' }, signal);
  assert.ok(missing.some(({ rule, page, reason }) => rule === 'business-api' && page === 'metrics' && /13.*15/.test(reason)), JSON.stringify(missing));
  const wrongPhase = await checkGeneratedSystem({ ...candidate, script: `
    DemoAPI.onEnter('metrics', () => DemoAPI.request('/api/v1/port-metrics', { params: { device: 'b' } }));
    document.getElementById('save').onclick = () => DemoAPI.request('/api/v1/saved-filters', { method: 'POST', body: { device: 'b' } });
  ` }, signal);
  assert.ok(wrongPhase.some(({ rule, page, reason }) => rule === 'business-api' && page === 'metrics' && /query.*port-metrics/.test(reason)), JSON.stringify(wrongPhase));
});

test('多个业务页面共享路径时，各页必须实际发出请求', async () => {
  const routes = [query, ...action, empty('traffic-units')];
  const candidate = { title: '合成多页检查', css: '', seedJson: JSON.stringify(data), stateJson: JSON.stringify(initial),
    body: `<nav><div data-studio-nav-group><button type="button" aria-expanded="false" aria-controls="views">业务</button>
      <div id="views"><button type="button" data-studio-view="metrics">指标</button>
      <button type="button" data-studio-view="summary">摘要</button></div></div></nav>
      <main><section id="metrics" data-studio-panel><button id="metrics-read">读取指标</button></section>
      <section id="summary" data-studio-panel><button id="summary-read">读取摘要</button></section></main>`,
    mockPagesJson: JSON.stringify(['metrics', 'summary'].map((page) => ({ page, enter, actions: [{ button: page + '-read', routes }] }))),
    script: `document.getElementById('metrics-read').onclick = () => DemoAPI.request('/api/v1/port-metrics');`,
  };
  const signal = new AbortController().signal;
  const issues = await checkGeneratedSystem(candidate, signal);
  assert.ok(issues.some(({ rule, page, reason }) => rule === 'business-api' && page === 'summary' && /14.*15/.test(reason)), JSON.stringify(issues));
  assert.ok(issues.every(({ page }) => page === 'summary'), JSON.stringify(issues));
});

test('本地业务 GET、空响应和 POST 共用会话保护及运行状态', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'studio-api-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await mkdir(join(directory, 'seed'));
  for (const [file, value] of Object.entries({
    'manifest.json': JSON.stringify({ title: '合成系统', mockPages: pages }),
    'page.html': '<main id="metrics"></main>', 'app.js': '', 'style.css': '',
    'seed/data.json': JSON.stringify(data), 'seed/state.json': JSON.stringify(initial),
  })) await writeFile(join(directory, file), value);
  const server = await createGeneratedServer({ sourceDir: directory, dataDir: join(directory, '.runtime') });
  const listening = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await listening;
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  const base = 'http://127.0.0.1:' + server.address().port;
  const html = await (await fetch(base + '/demo', { headers: { 'sec-fetch-dest': 'iframe' } })).text();
  const token = /name="demo-token" content="([^"]+)"/.exec(html)[1];
  const headers = { origin: 'null', 'X-Demo-Token': token };
  assert.equal((await fetch(base + query.path + '?device=b', { headers: { origin: 'null' } })).status, 403);
  assert.deepEqual(await (await fetch(base + query.path + '?device=b', { headers })).json(), { items: [data.metrics[1]] });
  assert.deepEqual(await (await fetch(base + query.path + '?device=c', { headers })).json(), { items: [] });
  assert.equal((await fetch(base + query.path + '?other=b', { headers })).status, 400);
  const emptyResponse = await fetch(base + enter[0].path, { headers });
  assert.equal(emptyResponse.status, 200);
  assert.deepEqual(await emptyResponse.json(), {});
  const writes = await Promise.all(['a', 'b'].map((device) => fetch(base + save.path, {
    method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ device }),
  })));
  assert.deepEqual(writes.map(({ status }) => status), [201, 201]);
  const state = JSON.parse(await readFile(join(directory, '.runtime/state.json'), 'utf8'));
  assert.deepEqual(state.filters.map(({ device }) => device).sort(), ['a', 'b']);
  const target = base + save.path + '?id=' + state.filters[0].id;
  const approval = await fetch(target, { method: 'PATCH', headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 'approved' }) });
  assert.equal((await approval.json()).status, 'approved');
  assert.deepEqual(await (await fetch(target, { method: 'DELETE', headers })).json(), { status: 'deleted' });
  assert.equal((await fetch(target, { method: 'DELETE', headers })).status, 404);
});

test('Edge 进页和按钮操作发出 15 条路径，补充接口失败不阻断查询和保存', { timeout: 25_000 }, async (t) => {
  const browser = generationCheckBrowser();
  assert.ok(browser, '需要 Edge 或 Chrome。');
  const directory = await mkdtemp(join(tmpdir(), 'studio-api-edge-'));
  let child;
  let server;
  t.after(async () => {
    if (child && child.exitCode === null && child.signalCode === null) {
      const closed = once(child, 'close');
      if (process.platform === 'win32') {
        await new Promise((resolve) => execFile('taskkill.exe', ['/pid', String(child.pid), '/T', '/F'],
          { windowsHide: true, timeout: 5000 }, (error) => {
            if (error) child.kill();
            resolve();
          }));
      } else child.kill();
      await closed;
    }
    if (server) await new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
  });
  const management = (name) => ({ ...empty(name), path: '/api/v1/filter-management/' + name });
  const managementEnter = ['saved-filters', 'filter-types', 'filter-owners', 'filter-scopes', 'filter-visibility',
    'filter-labels', 'filter-policies'].map(management);
  Object.assign(managementEnter[0], { source: 'state', collection: 'filters' });
  const managementAction = ['filter-summary', 'filter-counts', 'filter-audit', 'filter-presets', 'filter-layouts',
    'filter-columns', 'filter-notifications'].map(management);
  const managementSave = { ...save, path: '/api/v1/filter-management/saved-searches' };
  const queryAction = [query, ...action, empty('traffic-units')];
  const browserPages = [{
    page: 'metrics', enter: [{ ...enter[0], source: 'seed', collection: 'metrics' }, ...enter.slice(1)],
    actions: [{ button: 'query', routes: queryAction }],
  }, {
    page: 'filters', enter: managementEnter, actions: [{ button: 'save', routes: [managementSave, ...managementAction] }],
  }];
  const script = `
    const ready = Promise.withResolvers();
    const result = document.getElementById('result');
    const button = document.getElementById('query');
    button.addEventListener('click', async () => {
      const { items } = await DemoAPI.request('/api/v1/port-metrics', { params: { device: 'b' } });
      result.textContent = items[0]?.value;
      ready.resolve();
    });
    document.getElementById('save').addEventListener('click', async () => {
      await DemoAPI.request('/api/v1/filter-management/saved-searches',
        { method: 'POST', body: { device: 'b', value: Number(result.textContent) } });
    });
    DemoAPI.onEnter('metrics', async () => {
      const { items } = await DemoAPI.request('/api/v1/devices');
      if (items.length !== 2 || result.textContent) return;
      button.click();
      await ready.promise;
      if (result.textContent === '24') document.getElementById('open-filters').click();
    });
    DemoAPI.onEnter('filters', async () => {
      const { items } = await DemoAPI.request('/api/v1/filter-management/saved-filters');
      if (!items.length) document.getElementById('save').click();
    });`;
  await mkdir(join(directory, 'seed'));
  const uiScript = await readFile(new URL('../template/demo-ui.js', import.meta.url), 'utf8');
  for (const [file, value] of Object.entries({
    'manifest.json': JSON.stringify({ title: '合成接口系统', studioUi: 1, mockPages: browserPages }),
    'page.html': '<nav><button type="button" data-studio-view="metrics">指标</button>' +
      '<button type="button" id="open-filters" data-studio-view="filters">管理</button></nav><main>' +
      '<section id="metrics" data-studio-panel><button id="query">查询</button><output id="result"></output></section>' +
      '<section id="filters" data-studio-panel><button id="save">保存</button></section></main>',
    'app.js': script, 'style.css': '', 'demo-ui.js': uiScript, 'demo-ui.css': '',
    'seed/data.json': JSON.stringify(data), 'seed/state.json': JSON.stringify(initial),
  })) await writeFile(join(directory, file), value);
  server = await createGeneratedServer({ sourceDir: directory, dataDir: join(directory, '.runtime') });
  const observed = [];
  const completed = Promise.withResolvers();
  let saved = false;
  const finishWhenReady = () => {
    if (saved && new Set(observed).size === 30) completed.resolve();
  };
  const handle = server.listeners('request')[0];
  server.removeListener('request', handle);
  server.on('request', (req, res) => {
    const { pathname } = new URL(req.url, 'http://127.0.0.1');
    if (pathname.startsWith('/api/v1/') && req.method !== 'OPTIONS') {
      observed.push(pathname);
      finishWhenReady();
      if (pathname === action[0].path) {
        res.writeHead(503, { 'Access-Control-Allow-Origin': 'null' }).end();
        return;
      }
      res.once('finish', () => {
        if (res.statusCode === 201 && pathname === managementSave.path) {
          saved = true;
          finishWhenReady();
        }
      });
    }
    void handle(req, res);
  });
  const listening = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await listening;
  child = spawn(browser, ['--headless', '--no-first-run', '--disable-background-networking',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    '--user-data-dir=' + join(directory, 'profile'), 'http://127.0.0.1:' + server.address().port + '/'],
  { stdio: 'ignore', windowsHide: true });
  await Promise.race([completed.promise, once(child, 'exit').then(() => { throw new Error('浏览器提前退出。'); }),
    new Promise((_, reject) => setTimeout(() => reject(new Error('未收到保存请求：' + observed.join(', '))), 10_000).unref())]);
  for (const page of browserPages) {
    const startup = page.enter.map(({ path }) => path);
    const onClick = page.actions.flatMap(({ routes }) => routes.map(({ path }) => path));
    const pageRequests = observed.filter((path) => startup.includes(path) || onClick.includes(path));
    assert.equal(new Set(pageRequests).size, 15, page.page);
    assert.ok(pageRequests.indexOf(startup[0]) < pageRequests.indexOf(onClick[0]), pageRequests.join(', '));
  }
  const state = JSON.parse(await readFile(join(directory, '.runtime/state.json'), 'utf8'));
  assert.deepEqual(state.filters.map(({ device, value }) => ({ device, value })), [{ device: 'b', value: 24 }]);
});
