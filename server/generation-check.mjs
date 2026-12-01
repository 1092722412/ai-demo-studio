import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGeneratedServer } from '../template/generated-server.mjs';
import { readDemoUiAssets } from './demo-ui-assets.mjs';

const timeoutMs = 20_000;

export function generationCheckBrowser() {
  const configured = process.env.DEMO_STUDIO_CHECK_BROWSER;
  if (configured) return existsSync(configured) ? configured : null;
  if (process.platform === 'win32') {
    const roots = [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA].filter(Boolean);
    return ['Microsoft/Edge/Application/msedge.exe', 'Google/Chrome/Application/chrome.exe']
      .flatMap((entry) => roots.map((root) => join(root, entry))).find(existsSync) ?? null;
  }
  return ['/usr/bin/microsoft-edge', '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find(existsSync) ?? null;
}

async function stopBrowser(child, closed) {
  if (child.pid && child.exitCode === null && child.signalCode === null) {
    if (process.platform === 'win32') {
      await new Promise((resolve) => {
        execFile('taskkill.exe', ['/pid', String(child.pid), '/T', '/F'],
          { windowsHide: true, timeout: 5000 }, (error) => {
            if (error) child.kill();
            resolve();
          });
      });
    } else {
      try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill(); }
    }
  }
  await closed;
}

export async function checkGeneratedSystem(project, signal, uiPreset) {
  signal.throwIfAborted();
  const browser = generationCheckBrowser();
  if (!browser) throw new Error('找不到用于生成校验的 Edge 或 Chrome。可通过 DEMO_STUDIO_CHECK_BROWSER 指定路径。');
  const directory = await mkdtemp(join(tmpdir(), 'studio-generation-check-'));
  let server;
  let child;
  let closed;
  try {
    const token = randomUUID();
    const { promise, resolve: report } = Promise.withResolvers();
    const template = (name) => readFile(new URL('../template/' + name, import.meta.url), 'utf8');
    const [script, ui] = await Promise.all([template('check-demo-ui.js'), readDemoUiAssets(uiPreset)]);
    await mkdir(join(directory, 'seed'));
    await Promise.all(Object.entries({
      'manifest.json': JSON.stringify({ title: project.title, studioUi: 1, uiPreset }),
      'page.html': project.body,
      'style.css': project.css,
      'app.js': project.script,
      'seed/data.json': project.seedJson,
      'seed/state.json': project.stateJson,
      ...ui,
    }).map(([file, content]) => writeFile(join(directory, file), content)));
    // 浏览器执行工作台内置检查器。令牌仅在检查脚本的闭包内使用。
    const verification = { token, report, script: `(${script.trim()})((() => {
      const send = fetch.bind(window);
      const url = new URL('/__studio_check/result', location.href);
      return (issues) => { void send(url, { method: 'POST',
        body: JSON.stringify({ token: ${JSON.stringify(token)}, issues }) }).catch(() => {}); };
    })());` };
    server = await createGeneratedServer({ sourceDir: directory, dataDir: join(directory, '.runtime'), verification });
    const address = await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve(server.address()));
    });
    const timeout = AbortSignal.timeout(timeoutMs);
    const stop = AbortSignal.any([signal, timeout]);
    stop.throwIfAborted();
    const failed = Promise.withResolvers();
    const abort = () => failed.reject(stop.reason);
    stop.addEventListener('abort', abort, { once: true });
    try {
      child = spawn(browser, [
        '--headless', '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
        '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
        '--user-data-dir=' + join(directory, 'browser-profile'), '--window-size=1440,900',
        'http://127.0.0.1:' + address.port + '/',
      ], { stdio: 'ignore', windowsHide: true, detached: process.platform !== 'win32' });
      closed = new Promise((resolve) => child.once('close', resolve));
      child.once('error', () => failed.reject(new Error('用于生成校验的浏览器未能启动。')));
      child.once('exit', () => failed.reject(new Error('生成校验完成前浏览器已退出。')));
      return await Promise.race([promise, failed.promise]);
    } catch (error) {
      if (timeout.aborted && !signal.aborted) throw new Error('生成校验超时，浏览器未返回检查结果。');
      throw error;
    } finally {
      stop.removeEventListener('abort', abort);
    }
  } finally {
    try {
      if (child) await stopBrowser(child, closed);
    } finally {
      if (server?.listening) {
        await new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
      }
      await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 });
    }
  }
}
