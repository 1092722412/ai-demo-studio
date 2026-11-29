import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

const prefix = '/__studio_record/';
const scripts = new Map(['recording-entry.js', 'recording-host.js', 'recording-dom.js'].map((name) =>
  [prefix + name, readFileSync(new URL(name, import.meta.url))]));

async function readMessage(req) {
  if (req.headers['content-type'] !== 'application/json') throw new Error();
  const chunks = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > 64 * 1024) throw new Error();
    chunks.push(chunk);
  }
  const message = JSON.parse(Buffer.concat(chunks).toString());
  if (!message || typeof message !== 'object' || Array.isArray(message)) throw new Error();
  return message;
}

function reply(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

function safeCommand({ op, locator }) {
  if (op === 'status') return { op };
  if (op !== 'read' || !locator || !['id', 'testId', 'label', 'text', 'role', 'roleText'].includes(locator.by) ||
      typeof locator.value !== 'string' || locator.value.length > 4000) return null;
  const { by, value, role } = locator;
  if ((by === 'role' || by === 'roleText') && (typeof role !== 'string' || role.length > 120)) return null;
  return { op, locator: { by, value, ...(role ? { role } : {}) } };
}

export function createRecordingBridge() {
  let session;
  let pending;
  let waiting;

  function deliver() {
    if (!pending || pending.sent || !waiting) return;
    pending.sent = true;
    waiting(pending.command);
  }

  function close() {
    session = undefined;
    pending?.finish(null);
    waiting?.(null);
  }

  return {
    open(hostname) {
      close();
      const current = { worker: randomUUID(), browser: randomUUID(), frame: randomUUID(), hostname };
      session = current;
      return { worker: current.worker, browser: current.browser, close() { if (session === current) close(); } };
    },
    close,
    acceptsFrame(token) {
      return Boolean(session && session.frame === token);
    },
    entry(html, alias) {
      if (!session) return null;
      const script = '<script defer src="' + prefix + 'recording-entry.js"></script>';
      return alias ? '<!doctype html><html lang="zh-CN"><head><meta charset="UTF-8">' + script +
        '</head><body>请从工作台打开本次录制标签。</body></html>' : html.replace('</head>', script + '</head>');
    },
    page(html, token, isolated) {
      if (!session || token !== session.browser) return null;
      const marker = '录制 · ';
      const page = html.replace(/<title>/i, '<title data-studio-title-prefix="' + marker + '">' + marker)
        .replace(/<head(?:\s[^>]*)?>/i, (head) => head +
        (isolated ? '' : '<script defer src="' + prefix + 'recording-dom.js"></script>') +
        '<script defer src="' + prefix + 'recording-host.js"></script>');
      return isolated ? page.replace('src="/demo"', 'data-studio-recording src="/demo?__studio_observe=' + session.frame + '"') : page;
    },
    async handle(req, res, origin) {
      const path = req.url?.split('?')[0];
      if (!path?.startsWith(prefix)) return false;
      if (req.headers.host !== new URL(origin).host || !session) {
        reply(res, 403, null);
        return true;
      }
      if (req.method === 'GET' && scripts.has(path)) {
        res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(scripts.get(path));
        return true;
      }
      const active = session;
      const token = req.headers['x-studio-observer'];
      const worker = path === prefix + 'worker' && token === active.worker && new URL(origin).hostname === '127.0.0.1' &&
        !req.headers.origin && !req.headers['sec-fetch-site'];
      const sameOrigin = req.headers['sec-fetch-site'] === 'same-origin' ||
        (req.headers['sec-fetch-site'] === undefined && active.hostname === new URL(origin).hostname);
      const browser = path === prefix + 'browser' && token === active.browser && req.headers.origin === origin &&
        sameOrigin;
      if (req.method !== 'POST' || (!worker && !browser)) {
        reply(res, 403, null);
        return true;
      }
      let input;
      try { input = await readMessage(req); }
      catch { reply(res, 400, null); return true; }
      if (session !== active) {
        reply(res, 403, null);
        return true;
      }
      if (worker) {
        const command = safeCommand(input);
        if (!command || pending) {
          reply(res, command ? 409 : 400, null);
          return true;
        }
        const result = await new Promise((resolve) => {
          const finish = (value) => {
            clearTimeout(timer);
            res.off('close', onClose);
            pending = undefined;
            resolve(value);
          };
          const onClose = () => finish(null);
          const timer = setTimeout(onClose, 550);
          pending = { command: { ...command, id: randomUUID() }, finish, sent: false };
          res.once('close', onClose);
          deliver();
        });
        reply(res, 200, result);
      } else {
        if (pending?.sent && input.id === pending.command.id) pending.finish(input.result ?? null);
        if (input.done) {
          reply(res, 200, null);
          return true;
        }
        const command = await new Promise((resolve) => {
          waiting?.(null);
          const finish = (value) => {
            clearTimeout(timer);
            res.off('close', onClose);
            waiting = undefined;
            resolve(value);
          };
          const onClose = () => finish(null);
          const timer = setTimeout(onClose, 900);
          waiting = finish;
          res.once('close', onClose);
          deliver();
        });
        reply(res, 200, command);
      }
      return true;
    },
  };
}
