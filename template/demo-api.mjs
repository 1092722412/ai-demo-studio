import { randomUUID } from 'node:crypto';

const identifier = /^[A-Za-z][\w-]{0,59}$/;
const routePath = /^\/api\/v1\/[a-z][a-z0-9-]*(?:\/[a-z][a-z0-9-]*)*$/;
const methods = ['GET', 'POST', 'PATCH', 'DELETE'];
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isScalar = (value) => ['string', 'number', 'boolean'].includes(typeof value);

function collectionIn(data, key) {
  return isObject(data) && Object.hasOwn(data, key) && Array.isArray(data[key]) ? data[key] : null;
}

export function parseMockPages(text, seedJson, stateJson) {
  if (text === undefined) return undefined;
  try {
    const pages = decodeMockPages(text);
    compileMockPages(pages, JSON.parse(seedJson), JSON.parse(stateJson));
    return pages;
  } catch (error) {
    if (error instanceof MockConfigError) throw error;
    throw new MockConfigError('接口声明或样例数据不是有效的 JSON。');
  }
}

export class MockConfigError extends Error {}

function decodeMockPages(text) {
  if (typeof text !== 'string' || text.length > 240_000) throw new Error();
  return JSON.parse(text);
}

export function inspectMockPages(text, seedJson, stateJson) {
  if (text === undefined) return { issues: [] };
  let pages;
  let seed;
  let state;
  try {
    pages = decodeMockPages(text);
    seed = JSON.parse(seedJson);
    state = JSON.parse(stateJson);
  } catch {
    return { issues: [{ page: '', element: '', check: 'manifest', reason: '接口声明或样例数据不是有效的 JSON。' }] };
  }
  const issues = [];
  compileMockPages(pages, seed, state, (issue) => issues.push(issue));
  return { pages: issues.length ? undefined : pages, issues };
}

export function compileMockPages(pages, seed, state, reportIssue) {
  const report = (issue) => {
    if (reportIssue) reportIssue(issue);
    else throw new MockConfigError((issue.page ? issue.page + '：' : '') + issue.reason);
  };
  if (!Array.isArray(pages) || !pages.length || pages.length > 40) {
    report({ page: '', element: '', check: 'page-list', reason: '须为每个业务页面提供接口声明。' });
    return new Map();
  }
  const byPath = new Map();
  const pageIds = new Set();
  for (const [index, entry] of pages.entries()) {
    const page = entry?.page;
    const fail = (reason, check, element = '') => report({ page: typeof page === 'string' ? page.slice(0, 60) : '', element, reason, check });
    if (typeof page !== 'string' || !identifier.test(page) || pageIds.has(page)) {
      fail('页面 ID 无效或重复。', 'page-id', '声明 ' + (index + 1));
      continue;
    }
    pageIds.add(page);
    const { enter, actions } = entry;
    if (!Array.isArray(enter) || !enter.length || !Array.isArray(actions) || !actions.length) {
      fail('进入页面和点击主要按钮两个阶段都须声明接口。', 'stages');
    }
    const buttons = new Set();
    const clickRoutes = [];
    for (const [actionIndex, action] of (Array.isArray(actions) ? actions : []).entries()) {
      if (typeof action?.button !== 'string' || !identifier.test(action.button) || buttons.has(action.button)
        || !Array.isArray(action.routes) || !action.routes.length) {
        fail('主要按钮 ID 或接口声明无效。', 'action', '操作 ' + (actionIndex + 1));
      }
      if (Array.isArray(action?.routes)) clickRoutes.push(...action.routes);
      if (typeof action?.button !== 'string' || !identifier.test(action.button)) continue;
      if (action.inputValues !== undefined && (!isObject(action.inputValues) || Object.entries(action.inputValues).some(([id, value]) =>
        !identifier.test(id) || (typeof value !== 'boolean' && (typeof value !== 'string' || value.length > 2000))))) {
        fail(action.button + ' 的校验输入须以控件 ID 对应文字、选项值或勾选状态。', 'action-input', action.button);
      }
      buttons.add(action.button);
    }
    const startupRoutes = Array.isArray(enter) ? enter : [];
    const routes = [...startupRoutes, ...clickRoutes];
    for (const [routeIndex, route] of routes.entries()) {
      const { path, method, source, collection, filters = [] } = route ?? {};
      if (typeof path !== 'string' || path.length > 160 || !routePath.test(path)
        || !methods.includes(method) || !['empty', 'seed', 'state'].includes(source)
        || (source !== 'state' && method !== 'GET')
        || !Array.isArray(filters) || filters.some((key) => typeof key !== 'string' || !identifier.test(key))
        || new Set(filters).size !== filters.length || (filters.length && (method !== 'GET' || source === 'empty'))) {
        fail('业务路径、方法或数据来源无效。路径使用 /api/v1/ 下的业务名称，参数另行传递。',
          'route', typeof path === 'string' && path.length <= 160 ? path : '接口 ' + (routeIndex + 1));
        continue;
      }
      const target = `${method} ${path}`;
      const records = source === 'empty' ? null : collectionIn(source === 'seed' ? seed : state, collection);
      if (source !== 'empty' && (typeof collection !== 'string' || !identifier.test(collection)
        || !records || records.some((record) => !isObject(record)))) {
        fail(path + ' 缺少有效的样例数据集合。', 'collection', target);
        continue;
      }
      if (method !== 'GET' && (records.some((record) => typeof record.id !== 'string' || !record.id.trim())
        || new Set(records.map((record) => record.id)).size !== records.length)) {
        fail(path + ' 的运行记录须有唯一的字符串 ID。', 'record-id', target);
      }
      const config = { source, collection: source === 'empty' ? undefined : collection, filters: [...filters].sort() };
      const handlers = byPath.get(path) ?? new Map();
      if (handlers.has(method) && JSON.stringify(handlers.get(method)) !== JSON.stringify(config)) {
        fail(path + ' 的同方法声明存在冲突。', 'route-conflict', target);
        continue;
      }
      handlers.set(method, config);
      byPath.set(path, handlers);
    }
    const count = new Set(routes.map((route) => route?.path).filter((path) => typeof path === 'string' && routePath.test(path))).size;
    if (count < 15) fail('共有 ' + count + ' 条不同业务路径，至少需要 15 条。', 'route-count');
    if (startupRoutes.some((route) => route?.method && route.method !== 'GET')) fail('进入页面只允许发起 GET 请求。', 'startup-method');
    const startup = new Set(startupRoutes.map((route) => route?.path));
    if (clickRoutes.length && clickRoutes.every((route) => startup.has(route?.path))) {
      fail('至少一条业务路径须在点击后新增。', 'click-route');
    }
  }
  return byPath;
}

export function queryMockRecords(config, data, params) {
  const entries = [...params];
  if (entries.some(([key]) => !config.filters.includes(key)) || new Set(params.keys()).size !== entries.length) {
    return [400, { error: '查询参数无效。' }];
  }
  const records = collectionIn(data, config.collection);
  if (!records || records.some((record) => !isObject(record))) return [409, { error: '运行数据缺少有效集合。' }];
  return [200, { items: records.filter((record) => entries.every(([key, value]) =>
    Object.hasOwn(record, key) && isScalar(record[key]) && String(record[key]) === value)) }];
}

export function changeMockRecords(config, state, method, params, body) {
  const items = collectionIn(state, config.collection);
  if (!items || items.some((record) => !isObject(record) || typeof record.id !== 'string')) {
    return [409, { error: '运行数据缺少有效集合。' }];
  }
  if (method === 'POST') {
    if (!isObject(body) || [...params].length || (Object.hasOwn(body, 'id') &&
      (typeof body.id !== 'string' || !body.id.trim()))) return [400, { error: '新增记录格式无效。' }];
    const record = { ...body, id: body.id ?? randomUUID() };
    if (items.some(({ id }) => id === record.id)) return [409, { error: '记录已存在。' }];
    items.push(record);
    return [201, record];
  }
  const id = params.get('id');
  if (!id || [...params].length !== 1 || (method === 'PATCH' && (!isObject(body) || Object.hasOwn(body, 'id')))) {
    return [400, { error: '记录 ID 或更新内容无效。' }];
  }
  const index = items.findIndex((record) => record.id === id);
  if (index < 0) return [404, { error: '找不到该记录。' }];
  if (method === 'DELETE') {
    items.splice(index, 1);
    return [200, { status: 'deleted' }];
  }
  items[index] = { ...items[index], ...body };
  return [200, items[index]];
}

export function mockBrowserScript(pages, allowUnconfiguredPages = false) {
  const emptyPaths = (routes) => [...new Set(routes.filter(({ source }) => source === 'empty').map(({ path }) => path))];
  const bindings = pages.map(({ page, enter, actions }) => ({
    page, enter: emptyPaths(enter), actions: actions.map(({ button, routes }) => ({ button, paths: emptyPaths(routes) })),
  }));
  return `(${initializeMockBrowser})(${JSON.stringify(bindings)}, ${allowUnconfiguredPages});`;
}

function initializeMockBrowser(bindings, allowUnconfiguredPages) {
  const token = document.querySelector('meta[name="demo-token"]').content;
  async function request(path, { method = 'GET', params, body } = {}) {
    const query = params && new URLSearchParams(params).toString();
    const headers = { 'X-Demo-Token': token };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const response = await fetch(query ? path + '?' + query : path, { method, headers, body: JSON.stringify(body) });
    if (!response.ok) throw new Error('业务请求失败（' + response.status + '）。');
    return response.json();
  }
  const pages = new Map(bindings.map((binding) => [binding.page, binding]));
  const entryHandlers = new Map();
  let current;
  window.DemoAPI = Object.freeze({ request, onEnter(page, handler) {
    const handlers = entryHandlers.get(page) ?? [];
    handlers.push(handler);
    entryHandlers.set(page, handlers);
    if (current?.page === page) queueMicrotask(handler);
  } });
  const send = (paths) => paths.forEach((path) => { void request(path).catch(() => {}); });
  const enter = (page) => {
    if (current?.page === page) return;
    current = pages.get(page) ?? (allowUnconfiguredPages && page ? { page, enter: [], actions: [] } : undefined);
    if (current) {
      send(current.enter);
      entryHandlers.get(page)?.forEach((handler) => queueMicrotask(handler));
    }
  };
  document.addEventListener('studio:page-enter', (event) => enter(event.detail));
  document.addEventListener('DOMContentLoaded', () => {
    if (current) return;
    const panel = document.querySelector('[data-studio-panel]:not([hidden])');
    enter(panel?.id ?? bindings[0]?.page ?? (allowUnconfiguredPages ? document.querySelector('main[id]')?.id : undefined));
  }, { once: true });
  document.addEventListener('click', (event) => {
    const button = event.target.closest?.('button[id], input[type="submit"][id], input[type="button"][id]');
    const action = current?.actions.find((entry) => entry.button === button?.id);
    if (action && !button.disabled && document.getElementById(current.page)?.contains(button)) send(action.paths);
  }, true);
}
