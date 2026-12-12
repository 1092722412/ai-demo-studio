import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { readFile, writeFile, mkdir, rename } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { changeMockRecords, compileMockPages, mockBrowserScript, queryMockRecords } from './demo-api.mjs';

const root = fileURLToPath(new URL('.', import.meta.url));
const hostPage = '<!doctype html><html lang="zh-CN"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title></title><link rel="stylesheet" href="/host.css"></head><body><iframe aria-label="演示系统" sandbox="allow-scripts allow-forms" src="/demo"></iframe></body></html>';
const hostCss = 'html,body,iframe{display:block;width:100%;height:100%;margin:0;border:0;background:#f2f5fa}';
const legacySeedPath = '/__studio_legacy-seed.js';
const mockScriptPath = '/__studio_demo-api.js';
const legacySeedScript = `(() => {
  const fetchPage = window.fetch.bind(window);
  const token = document.querySelector('meta[name="demo-token"]').content;
  window.fetch = (input, options) => {
    const path = input === './seed/data.json' || input === '/seed/data.json' ? '/api/seed'
      : input === './seed/state.json' || input === '/seed/state.json' ? '/api/state' : null;
    if (!path || (options?.method ?? 'GET').toUpperCase() !== 'GET') return fetchPage(input, options);
    const headers = new Headers(options?.headers);
    headers.set('X-Demo-Token', token);
    return fetchPage(path, { ...options, headers });
  };
})();`;

function escape(text) {
  return text.replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
}

function send(res, status, type, data) {
  res.writeHead(status, { 'Content-Type': type + '; charset=utf-8' });
  res.end(data);
}

const json = (res, status, data) => send(res, status, 'application/json', JSON.stringify(data));

async function readBody(req) {
  const parts = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 128_000) throw new Error('试用数据超过大小限制。');
    parts.push(chunk);
  }
  return JSON.parse(Buffer.concat(parts).toString('utf8'));
}

export async function createGeneratedServer({ sourceDir = root, dataDir = join(root, '.runtime'), recording, verification } = {}) {
  const [manifest, body, css, script, seed, initial] = await Promise.all(
    ['manifest.json', 'page.html', 'style.css', 'app.js', 'seed/data.json', 'seed/state.json']
      .map((file) => readFile(join(sourceDir, file), 'utf8')),
  );
  const metadata = JSON.parse(manifest);
  const hasMockPages = metadata.mockPages !== undefined;
  const seedData = hasMockPages ? JSON.parse(seed) : null;
  const mockRoutes = hasMockPages ? compileMockPages(metadata.mockPages, seedData, JSON.parse(initial)) : new Map();
  const mockScript = hasMockPages ? mockBrowserScript(metadata.mockPages)
    : verification?.checkUiWithoutMockRoutes ? mockBrowserScript([], true) : null;
  // 旧版源码通过固定路径读取样例。转换在沙箱内完成，继续使用现有令牌校验。
  const needsLegacySeed = /seed\/(data|state)\.json/.test(script);
  const title = escape(metadata.title);
  const ui = metadata.studioUi === 1 ? await Promise.all(['demo-ui.js', 'demo-ui.css']
    .map((file) => readFile(join(sourceDir, file), 'utf8'))) : null;
  const uiPreset = metadata.uiPreset;
  const demoStyle = ui && uiPreset?.version === 1 && typeof uiPreset.styleId === 'string' && /^[a-z-]{1,40}$/.test(uiPreset.styleId)
    ? ' data-demo-style="' + uiPreset.styleId + '"' : '';
  const token = randomUUID();
  await mkdir(dataDir, { recursive: true });
  const stateFile = join(dataDir, 'state.json');
  await writeFile(stateFile, initial, { flag: 'wx' }).catch((error) => { if (error.code !== 'EEXIST') throw error; });
  let queue = Promise.resolve();
  function enqueue(action) {
    const pending = queue.then(action);
    queue = pending.catch(() => {});
    return pending;
  }
  async function saveState(data) {
    await writeFile(stateFile + '.tmp', data);
    await rename(stateFile + '.tmp', stateFile);
  }
  const handle = (alias) => async (req, res) => {
    const host = alias ?? '127.0.0.1:' + req.socket.localPort;
    const origin = 'http://' + host;
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'self'; frame-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'self' http://127.0.0.1:*");
    if (req.headers.host !== host) return json(res, 403, { error: '请使用本机预览地址。' });
    try {
      const url = new URL(req.url, origin);
      const path = url.pathname;
      if (recording && await recording.handle(req, res, origin)) return;
      if (verification && path === '/__studio_check.js' && req.method === 'GET') {
        return send(res, 200, 'text/javascript', verification.script);
      }
      if (verification && path === '/__studio_check/result' && req.method === 'POST' && req.headers.origin === 'null') {
        const result = await readBody(req).catch(() => null);
        if (result?.token !== verification.token || !Array.isArray(result.issues)) return json(res, 403, {});
        verification.report({ issues: result.issues, hasFilters: result.hasFilters === true });
        return json(res, 200, { status: 'ok' });
      }
      if (req.method === 'GET' && path === '/') {
        const page = hostPage.replace('<title></title>', () => '<title>' + title + '</title>');
        const observing = recording?.page(page, url.searchParams.get('__studio_record'), true);
        if (observing) {
          res.setHeader('Content-Security-Policy', res.getHeader('Content-Security-Policy')
            .replace("frame-ancestors 'self' http://127.0.0.1:*",
              "frame-ancestors 'none'; script-src 'self'; connect-src 'self'"));
          return send(res, 200, 'text/html', observing);
        }
        const focus = url.searchParams.get('focus');
        const destination = focus && /^[A-Za-z][A-Za-z0-9_-]{0,59}$/.test(focus)
          ? page.replace('src="/demo"', 'src="/demo#' + focus + '"') : page;
        const entry = !url.searchParams.has('__studio_record') && recording?.entry(destination, host === alias);
        if (entry) {
          res.setHeader('Content-Security-Policy', res.getHeader('Content-Security-Policy') + "; script-src 'self'");
          if (host === alias) res.statusCode = 403;
          return send(res, res.statusCode, 'text/html', entry);
        }
        if (host === alias) return json(res, 403, { error: '请从工作台打开本次录制标签。' });
        return send(res, 200, 'text/html', destination);
      }
      if (req.method === 'GET' && path === '/host.css') return send(res, 200, 'text/css', hostCss);
      if (req.method === 'GET' && path === '/api/health') return json(res, 200, { status: 'ok' });
      if (req.method === 'GET' && path === '/demo') {
        const observing = recording?.acceptsFrame(url.searchParams.get('__studio_observe'));
        // Edge 访问自定义 HTTP 域名时省略 Fetch Metadata，录制子页改用会话专属密钥。
        if (host === alias ? !observing : req.headers['sec-fetch-dest'] !== 'iframe') {
          return json(res, 403, { error: '请通过系统首页打开演示。' });
        }
        res.setHeader('Content-Security-Policy', "sandbox allow-scripts allow-forms; default-src 'none'; script-src " + origin +
          "; style-src " + origin + "; img-src data:; connect-src " + origin +
          "; frame-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'self' http://127.0.0.1:*" +
          (host === alias ? ' ' + origin : ''));
        const observer = observing ?
          '<script src="/__studio_record/recording-dom.js"></script>' : '';
        const uiAssets = ui ? '<link rel="stylesheet" href="/demo-ui.css">' : '';
        const uiScript = ui ? '<script defer src="/demo-ui.js"></script>' : '';
        const checker = verification ? '<script defer src="/__studio_check.js"></script>' : '';
        const mockClient = mockScript ? '<script defer src="' + mockScriptPath + '"></script>' : '';
        const legacySeed = needsLegacySeed ? '<script defer src="' + legacySeedPath + '"></script>' : '';
        const style = '<link rel="stylesheet" href="/style.css">';
        const document = '<!doctype html><html lang="zh-CN"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="demo-token" content="' +
          token + '"><title>' + title + '</title>' + (demoStyle ? style + uiAssets : uiAssets + style) + observer + checker + mockClient + uiScript +
          legacySeed + '<script defer src="/app.js"></script></head><body' + demoStyle + '>' + body + '</body></html>';
        return send(res, 200, 'text/html', document);
      }
      if (req.method === 'GET' && path === '/style.css') return send(res, 200, 'text/css', css);
      if (req.method === 'GET' && path === '/app.js') return send(res, 200, 'text/javascript', script);
      if (needsLegacySeed && req.method === 'GET' && path === legacySeedPath) return send(res, 200, 'text/javascript', legacySeedScript);
      if (mockScript && req.method === 'GET' && path === mockScriptPath) return send(res, 200, 'text/javascript', mockScript);
      if (ui && req.method === 'GET' && path === '/demo-ui.js') return send(res, 200, 'text/javascript', ui[0]);
      if (ui && req.method === 'GET' && path === '/demo-ui.css') return send(res, 200, 'text/css', ui[1]);
      const businessHandlers = mockRoutes.get(path);
      if (businessHandlers || path === '/api/seed' || path === '/api/state') {
        if (req.headers.origin !== 'null') return json(res, 403, { error: '请通过系统页面访问数据。' });
        res.setHeader('Access-Control-Allow-Origin', 'null');
        res.setHeader('Vary', 'Origin');
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Methods': businessHandlers ? [...businessHandlers.keys()].join(', ') : 'GET, PUT',
            'Access-Control-Allow-Headers': 'X-Demo-Token, Content-Type' });
          return res.end();
        }
        if (req.headers['x-demo-token'] !== token) return json(res, 403, { error: '当前演示会话已失效。' });
        if (businessHandlers) {
          const config = businessHandlers.get(req.method);
          if (!config) return json(res, 405, { error: '接口不支持该请求方法。' });
          if (config.source === 'empty') return json(res, 200, {});
          if (req.method === 'GET') {
            const data = config.source === 'seed' ? seedData : JSON.parse(await readFile(stateFile, 'utf8'));
            return json(res, ...queryMockRecords(config, data, url.searchParams));
          }
          let body;
          if (req.method !== 'DELETE') {
            if (req.headers['content-type'] !== 'application/json') return json(res, 415, { error: '需要 JSON 请求体。' });
            try { body = await readBody(req); }
            catch { return json(res, 400, { error: '试用数据格式或大小无效。' }); }
          }
          const result = await enqueue(async () => {
            const state = JSON.parse(await readFile(stateFile, 'utf8'));
            const change = changeMockRecords(config, state, req.method, url.searchParams, body);
            if (change[0] >= 400) return change;
            const updated = JSON.stringify(state, null, 2);
            if (Buffer.byteLength(updated) > 128_000) return [413, { error: '试用数据超过大小限制。' }];
            await saveState(updated);
            return change;
          });
          return json(res, ...result);
        }
        if (req.method === 'GET') return send(res, 200, 'application/json', path === '/api/seed' ? seed : await readFile(stateFile, 'utf8'));
        if (req.method === 'PUT' && path === '/api/state' && req.headers['content-type'] === 'application/json') {
          let value;
          try { value = await readBody(req); }
          catch { return json(res, 400, { error: '试用数据格式或大小无效。' }); }
          await enqueue(() => saveState(JSON.stringify(value, null, 2)));
          return json(res, 200, { status: 'saved' });
        }
      }
      return json(res, 404, { error: '找不到该页面。' });
    } catch (error) {
      console.error('本机演示请求失败：', error.message);
      return json(res, 500, { error: '本地演示请求失败。' });
    }
  };
  const server = createServer(handle(null));
  return Object.assign(server, { forRecording: (hostname) => createServer(handle(hostname)) });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const server = await createGeneratedServer();
  server.on('error', (error) => {
    console.error(error.code === 'EADDRINUSE' ? '端口已占用，请使用其他 DEMO_PORT。' : error.message);
    process.exitCode = 1;
  });
  server.listen(Number(process.env.DEMO_PORT || 18080), '127.0.0.1', () => {
    console.log('演示系统：http://127.0.0.1:' + server.address().port);
  });
}
