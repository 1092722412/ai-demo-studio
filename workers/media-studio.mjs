import { execFile, spawn } from 'node:child_process';
import { randomInt } from 'node:crypto';
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import { createInterface } from 'node:readline';
import { hyperframesEntry, mediaBrowserPath, mediaToolPaths } from './media.mjs';

const hopHeaders = ['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer',
  'transfer-encoding', 'upgrade'];

function forwardHeaders(headers) {
  const forwarded = { ...headers };
  const nominated = String(forwarded.connection ?? '').toLowerCase().split(',').map((part) => part.trim());
  for (const name of [...hopHeaders, ...nominated]) delete forwarded[name];
  return forwarded;
}

function proxyStudio(upstream, parentOrigin, writes) {
  return createServer((incoming, reply) => {
    const host = '127.0.0.1:' + reply.socket.localPort;
    const ownOrigin = 'http://' + host;
    const path = incoming.url ?? '';
    const writing = !['GET', 'HEAD'].includes(incoming.method);
    if (incoming.headers.host !== host || !path.startsWith('/') || path.startsWith('//') || path.includes('\\') ||
        (writing && incoming.headers.origin !== ownOrigin)) {
      reply.writeHead(403).end();
      return;
    }
    if (writing && writes.paused) {
      reply.writeHead(409, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: '工作台正在渲染此工程。' }));
      return;
    }
    const pathname = new URL(path, ownOrigin).pathname;
    if (pathname.startsWith('/api/share') || pathname.startsWith('/api/open-in-desktop') ||
        /^\/api\/projects\/[^/]+\/render(?:\/|$)/.test(pathname)) {
      reply.writeHead(404).end();
      return;
    }
    const headers = forwardHeaders(incoming.headers);
    headers.host = upstream.host;
    delete headers.cookie;
    if (headers.origin === ownOrigin) headers.origin = upstream.origin;
    if (headers.referer?.startsWith(ownOrigin + '/')) headers.referer = upstream.origin + headers.referer.slice(ownOrigin.length);
    const forwarded = request({ hostname: upstream.hostname, port: upstream.port, path, headers, method: incoming.method }, (result) => {
      const responseHeaders = forwardHeaders(result.headers);
      delete responseHeaders['set-cookie'];
      const shell = pathname === '/' || pathname === '/index.html';
      if (shell && result.statusCode === 200 && responseHeaders['content-type']?.startsWith('text/html')) {
        // 只允许启动此草稿的工作台外层嵌入，素材与内层合成页面保留原有边界。
        const directives = String(responseHeaders['content-security-policy'] ?? '').split(';').map((part) => part.trim())
          .filter((part) => part && !/^frame-ancestors\b/i.test(part));
        responseHeaders['content-security-policy'] = [...directives, "frame-ancestors 'self' " + parentOrigin].join('; ');
        delete responseHeaders['x-frame-options'];
        responseHeaders['cache-control'] = 'no-store';
      } else {
        responseHeaders['cross-origin-resource-policy'] = 'same-origin';
      }
      if (responseHeaders.location?.startsWith(upstream.origin + '/')) {
        responseHeaders.location = ownOrigin + responseHeaders.location.slice(upstream.origin.length);
      }
      reply.writeHead(result.statusCode ?? 502, responseHeaders);
      result.on('error', () => reply.destroy());
      result.pipe(reply);
    });
    if (writing) {
      writes.active++;
      forwarded.once('close', () => { writes.active--; });
    }
    forwarded.on('error', () => {
      if (reply.headersSent) reply.destroy();
      else reply.writeHead(502).end();
    });
    reply.on('close', () => forwarded.destroy());
    incoming.pipe(forwarded);
  });
}

async function stopProcess(child, closed) {
  if (child.exitCode !== null || child.signalCode !== null || !child.pid) return;
  if (process.platform === 'win32') {
    await new Promise((resolve) => {
      execFile('taskkill.exe', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 5000 }, (error) => {
        if (error) child.kill();
        resolve();
      });
    });
  } else {
    try { process.kill(-child.pid, 'SIGTERM'); } catch { child.kill(); }
  }
  await closed;
}

export async function openHyperFramesStudio({ projectDir, parentOrigin }) {
  if (!/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(parentOrigin)) throw new Error('工作台来源无效。');
  const entry = await hyperframesEntry();
  const port = String(randomInt(20000, 50000));
  const child = spawn(process.execPath, [entry, 'preview', '--foreground', '--no-open', '--force-new', '--port', port, '--json'], {
    cwd: projectDir, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, detached: process.platform !== 'win32',
    env: { ...process.env, ...mediaToolPaths(), ...mediaBrowserPath(), PWD: projectDir, HYPERFRAMES_PLUGIN_CWD: '',
      HYPERFRAMES_PREVIEW_HOST: '127.0.0.1', HYPERFRAMES_NO_TELEMETRY: '1', DO_NOT_TRACK: '1' },
  });
  let proxy;
  let stopped = false;
  const writes = { active: 0, paused: false };
  const closed = new Promise((resolve) => child.once('close', resolve));
  async function closeProxy() {
    if (!proxy?.listening) return;
    const done = new Promise((resolve) => proxy.close(resolve));
    proxy.closeAllConnections();
    await done;
  }
  async function close() {
    if (stopped) return;
    stopped = true;
    await closeProxy();
    await stopProcess(child, closed);
  }
  void closed.then(closeProxy);
  try {
    const studioUrl = await new Promise((resolve, reject) => {
      function fail(error) {
        clearTimeout(timer);
        reject(error);
      }
      const timer = setTimeout(() => fail(new Error('HyperFrames Studio 启动超时。')), 15000);
      const lines = createInterface({ input: child.stdout });
      lines.on('line', (line) => {
        try {
          const message = JSON.parse(line);
          const url = new URL(message.result?.studioUrl);
          if (message.ok && url.protocol === 'http:' && url.hostname === '127.0.0.1' && url.port &&
              url.hash.startsWith('#project/')) {
            clearTimeout(timer);
            resolve(url);
          }
        } catch {
          // CLI 的非生命周期输出不参与启动判断。
        }
      });
      child.once('error', fail);
      void closed.then(() => fail(new Error('HyperFrames Studio 已退出。')));
      timer.unref();
      // 继续消费 CLI 的输出，避免子进程写满管道。
      lines.once('close', () => fail(new Error('HyperFrames Studio 启动输出已关闭。')));
    });
    proxy = proxyStudio(studioUrl, parentOrigin, writes);
    proxy.listen(0, '127.0.0.1');
    await once(proxy, 'listening');
    if (child.exitCode !== null || child.signalCode !== null) throw new Error('HyperFrames Studio 已退出。');
    const url = 'http://127.0.0.1:' + proxy.address().port + studioUrl.hash;
    return { url, close, alive: () => proxy.listening && child.exitCode === null && child.signalCode === null,
      pauseWrites() {
        if (writes.active || writes.paused) return undefined;
        writes.paused = true;
        return () => { writes.paused = false; };
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}
