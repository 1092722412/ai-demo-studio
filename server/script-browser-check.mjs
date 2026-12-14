import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { scheduleNarration } from '../dist-server/narration.js';
import { generationCheckBrowser, stopBrowser } from './generation-check.mjs';

const keys = {
  tab: ['Tab', 9], enter: ['Enter', 13], home: ['Home', 36], end: ['End', 35],
  up: ['ArrowUp', 38], down: ['ArrowDown', 40], esc: ['Escape', 27],
};

const punctuation = "`-=[]\\;',./";
const shiftedPunctuation = '~_+{}|:"<>?';
const punctuationCodes = [192, 189, 187, 219, 221, 220, 186, 222, 188, 190, 191];

class ObservationTimeout extends Error {
  constructor(stepId, target) {
    super('浏览器预检未收到页面观察响应，请重试预检。');
    this.stepId = stepId;
    this.target = target;
  }
}

function asciiKey(char) {
  // Chromium 的 Windows 键码与字符编码不同，例如句点不是 Delete 键。
  const index = punctuation.indexOf(char);
  if (index >= 0) return [char, punctuationCodes[index], 0, char];
  const shifted = shiftedPunctuation.indexOf(char);
  if (shifted >= 0) return [char, punctuationCodes[shifted], 8, char];
  const digit = '!@#$%^&*()'.indexOf(char);
  if (digit >= 0) return [char, 48 + (digit + 1) % 10, 8, char];
  return [char, char.toUpperCase().charCodeAt(0), /^[A-Z]$/.test(char) ? 8 : 0, char];
}

export function browserProtocol(child, signal) {
  const commands = new Map();
  let buffer = '';
  let nextId = 0;
  const [writer, reader] = child.stdio.slice(3);
  const rejectPending = (error) => {
    for (const { reject } of commands.values()) reject(error);
    commands.clear();
  };
  for (const emitter of [child, reader, writer]) emitter.on('error', rejectPending);
  const closed = new Promise((resolve) => child.once('close', () => {
    rejectPending(new Error('后台浏览器已退出。'));
    resolve();
  }));
  reader.setEncoding('utf8');
  reader.on('data', (chunk) => {
    buffer += chunk;
    let end;
    while ((end = buffer.indexOf('\0')) !== -1) {
      const { id, result, error } = JSON.parse(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
      const command = commands.get(id);
      if (!command) continue;
      if (error) command.reject(new Error('后台浏览器指令未完成。'));
      else command.resolve(result);
    }
  });
  return {
    closed,
    async send(method, params = {}, sessionId) {
      signal.throwIfAborted();
      const id = ++nextId;
      const { promise, resolve, reject } = Promise.withResolvers();
      const timeout = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
      const abort = () => reject(timeout.reason);
      timeout.addEventListener('abort', abort, { once: true });
      commands.set(id, { resolve, reject });
      try {
        writer.write(JSON.stringify({ id, method, params, sessionId }) + '\0', (error) => {
          if (error) reject(error);
        });
        return await promise;
      } finally {
        timeout.removeEventListener('abort', abort);
        commands.delete(id);
      }
    },
  };
}

async function until(check, duration, signal) {
  const end = performance.now() + duration;
  do {
    signal.throwIfAborted();
    const value = await check();
    if (value) return value;
    if (performance.now() >= end) return null;
    await delay(45, undefined, { signal });
  } while (true);
}

function positionProblem(view) {
  if (view.count === 0) return '找不到目标';
  if (view.count !== 1) return '定位匹配 ' + view.count + ' 个目标';
  if (!view.visible) return '目标不可见';
  if (view.state.disabled) return '目标已禁用';
  if (!view.state.hit) return '目标被遮挡或超出视口';
  return '';
}

function checked(check, view) {
  const { op, expected } = check;
  let actual = null;
  if (op === 'count') actual = view?.count ?? null;
  else if (op === 'visible' && view?.count <= 1) actual = Boolean(view.visible);
  else if (view?.count === 1) actual = view.state[op === 'contains' ? 'text' : op];
  const passed = op === 'contains' ? typeof actual === 'string' && actual.includes(expected) : actual === expected;
  return { ...check, actual: typeof actual === 'string' ? actual.slice(0, 1000) : actual, passed };
}

function stepPacing(plan) {
  const rate = Math.max(0.25, 1 + (Number.parseInt(plan.profile?.tts?.rate ?? '', 10) || 0) / 100);
  return plan.steps.slice(0, -1).map((step) => {
    const lines = (plan.narration ?? []).filter(({ stepId }) => stepId === step.id).map(({ anchor, text }) => ({
      anchor, durationMs: Math.ceil([...text.replace(/\s/gu, '')].length * 250 / rate),
    }));
    // 对齐桌面 step_end_ms 的停留和收尾时间。实际旁白时长在正式录制准备时取得。
    return (started, verified) => {
      const { endMs } = scheduleNarration(lines, started, verified, (line) => line.durationMs);
      return Math.max(endMs, verified + (step.holdMs ?? 0)) + 500;
    };
  });
}

async function runPlan(send, target, plan, pacing, signal, onStep) {
  const locators = new Map(plan.elements.map(({ id, ...locator }) => [id, locator]));
  const endpoint = new URL('/__studio_record/worker', target.url);
  let currentStep;
  async function readOnce(targetId) {
    const locator = locators.get(targetId);
    const timeout = AbortSignal.timeout(1200);
    let response;
    try {
      response = await fetch(endpoint, {
        method: 'POST', redirect: 'error', signal: AbortSignal.any([signal, timeout]),
        headers: { 'Content-Type': 'application/json', 'X-Studio-Observer': target.observer.worker },
        body: JSON.stringify(locator ? { op: 'read', locator } : { op: 'status' }),
      });
    } catch (error) {
      signal.throwIfAborted();
      if (timeout.aborted) return null;
      throw error;
    }
    if (response.status === 409) {
      await response.body?.cancel();
      return null;
    }
    if (!response.ok) throw new Error('浏览器预检观察会话不可用。');
    return response.json();
  }
  async function read(targetId, timeoutMs = currentStep.timeoutMs) {
    // 只重试观察。页面短暂没有响应时，不能再次点击或保存。
    const view = await until(() => readOnce(targetId), timeoutMs, signal);
    if (!view) throw new ObservationTimeout(currentStep.id, targetId);
    return view;
  }
  function waitForFocus(targetId) {
    const timeoutMs = Math.min(currentStep.timeoutMs, 1500);
    return until(async () => (await read(targetId, timeoutMs)).state?.focused === true, timeoutMs, signal);
  }
  async function checkMarkers(step, anchor) {
    const targets = new Set((plan.layers ?? []).filter((layer) => layer.type === 'box' && layer.stepId === step.id &&
      layer.anchor === anchor).map(({ target }) => target));
    const failures = [];
    for (const targetId of targets) {
      const view = await read(targetId);
      if (view.count !== 1 || !view.visible || !view.state?.hit) {
        const missing = view.count === 0 || (view.count === 1 && !view.visible);
        failures.push({ target: targetId, op: 'annotation', expected: '标注目标可定位',
          actual: missing ? '目标不可见' : '标注目标不可见、被遮挡或不唯一', passed: false });
      }
    }
    return failures.length ? { ok: false, code: 'STEP_FAILED', stepId: step.id, message: '标注位置校验失败。', checks: failures } : null;
  }
  async function key(key, code, modifiers = 0, text) {
    const options = { key, windowsVirtualKeyCode: code, modifiers };
    await send('Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', ...options, text });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', ...options });
  }
  const location = new URL(target.url);
  location.hash = new URLSearchParams({ __studio_record: target.observer.browser, entry: plan.source.entryFragment }).toString();
  const navigation = await send('Page.navigate', { url: location.href });
  if (navigation.errorText || !await until(() => readOnce(), 9000, signal)) {
    return { ok: false, code: 'PREFLIGHT_UNAVAILABLE', message: '后台预检无法打开演示系统。' };
  }
  for (const [index, step] of plan.steps.entries()) {
    currentStep = step;
    onStep?.(step.id);
    const startMarkers = await checkMarkers(step, 'start');
    if (startMarkers) return startMarkers;
    const started = performance.now();
    for (const action of step.actions) {
      const failure = (message, details) => ({ ok: false, code: 'STEP_FAILED', stepId: step.id, message,
        checks: [{ target: action.target, op: action.op, expected: '可执行', actual: message, ...details, passed: false }] });
      let view = await read(action.target);
      if (action.op === 'observe') continue;
      if (action.op === 'press') {
        if (view.state?.focused !== true && !await waitForFocus(action.target)) return failure('目标未获得键盘焦点');
        await key(...keys[action.key]);
        continue;
      }
      const problem = positionProblem(view);
      if (problem) return failure(problem);
      if (action.op === 'refresh') {
        await send('Page.reload');
        if (!await until(async () => {
          const refreshed = await readOnce();
          return refreshed && refreshed.document !== view.document;
        }, step.timeoutMs, signal)) return failure('页面刷新后尚未就绪');
        continue;
      }
      if (action.op === 'replaceAscii' && !view.state.editable) return failure('目标不可编辑');
      const { x, y, width, height } = view.box;
      const point = { x: x + width / 2, y: y + height / 2 };
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
      const moved = await read(action.target);
      const afterMove = positionProblem(moved);
      if (afterMove) return failure(afterMove);
      if (Object.keys(view.box).some((field) => Math.abs(moved.box[field] - view.box[field]) > 1)) return failure('控件在点击前移动');
      view = moved;
      if (action.op === 'scroll') {
        await send('Input.dispatchMouseEvent', { type: 'mouseWheel', ...point, deltaX: 0, deltaY: -action.notches * 120 });
        continue;
      }
      if (action.op === 'click' || !view.state.focused) {
        await send('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', clickCount: 1 });
        await send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button: 'left', clickCount: 1 });
      }
      if (action.op === 'replaceAscii') {
        if (!await waitForFocus(action.target)) return failure('目标未获得键盘焦点');
        await key('a', 65, 2);
        for (const char of action.text) await key(...asciiKey(char));
        let actual;
        if (!await until(async () => {
          actual = (await read(action.target, 750)).state?.value ?? null;
          return actual === action.text;
        }, 750, signal)) {
          return failure('输入后的字段值与脚本不一致', { op: 'value', expected: action.text, actual });
        }
      }
    }
    let results = [];
    if (!await until(async () => {
      results = [];
      for (const check of step.checks) results.push(checked(check, await read(check.target)));
      return results.every(({ passed }) => passed);
    }, step.timeoutMs, signal)) {
      const requests = target.takeFailedRequests?.() ?? [];
      const message = requests.length ? '页面结果与预期不一致。检测到接口失败 ' + requests.join('、') + '。' : '页面结果与预期不一致。';
      return { ok: false, code: 'STEP_FAILED', stepId: step.id, message, checks: results };
    }
    const verifiedMarkers = await checkMarkers(step, 'verified');
    if (verifiedMarkers) return verifiedMarkers;
    target.takeFailedRequests?.();
    const pace = pacing[index];
    if (pace) {
      const verified = performance.now();
      const end = pace(started, verified);
      await delay(Math.max(0, end - verified), undefined, { signal });
    }
  }
  return { ok: true };
}

export async function checkScriptInBrowser(target, { plan, preparation }, signal, onStep) {
  signal.throwIfAborted();
  const browser = generationCheckBrowser();
  if (!browser) return { ok: false, code: 'PREFLIGHT_UNAVAILABLE', message: '找不到用于脚本预检的 Edge 或 Chrome。' };
  const location = new URL(target.url);
  if (location.protocol !== 'http:' || location.hostname !== '127.0.0.1' || Number(location.port) !== target.workerPort || !target.observer) {
    return { ok: false, code: 'PREFLIGHT_UNAVAILABLE', message: '脚本预检需要隔离的本机预览。' };
  }
  if (preparation.strategy !== 'keep') {
    try {
      const state = preparation.strategy === 'seed' ? JSON.parse(await readFile(target.data.seedPath, 'utf8')) : preparation.state;
      const encoded = JSON.stringify(state);
      if (!state || typeof state !== 'object' || Buffer.byteLength(encoded) > 128_000) throw new Error();
      await writeFile(target.data.statePath, encoded);
    } catch {
      return { ok: false, code: 'DATA_PREPARATION_FAILED', message: '后台预检无法准备临时演示数据。' };
    }
  }
  signal.throwIfAborted();
  const profile = await mkdtemp(join(tmpdir(), 'studio-script-check-'));
  const pacing = stepPacing(plan);
  const pacingBudget = pacing.reduce((sum, pace) => sum + pace(0, 0), 0);
  const stop = AbortSignal.any([signal, AbortSignal.timeout(180_000 + pacingBudget)]);
  let child;
  let protocol;
  try {
    // Windows 上 Edge 的兼容层会重新启动进程，导致调试管道丢失。
    const edgeFlags = process.platform === 'win32' && basename(browser).toLowerCase() === 'msedge.exe'
      ? ['--edge-skip-compat-layer-relaunch'] : [];
    child = spawn(browser, [
      '--headless', '--no-first-run', '--no-default-browser-check', '--disable-background-networking', '--no-proxy-server',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--window-size=1440,900',
      '--user-data-dir=' + profile, '--remote-debugging-pipe', ...edgeFlags, 'about:blank',
    ], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'], windowsHide: true, detached: process.platform !== 'win32' });
    protocol = browserProtocol(child, stop);
    const { targetId } = await protocol.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await protocol.send('Target.attachToTarget', { targetId, flatten: true });
    const send = (method, params) => protocol.send(method, params, sessionId);
    await send('Page.bringToFront');
    await send('Emulation.setFocusEmulationEnabled', { enabled: true });
    return await runPlan(send, target, plan, pacing, stop, onStep);
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof ObservationTimeout) {
      return { ok: false, code: 'PREFLIGHT_UNAVAILABLE', message: error.message, stepId: error.stepId,
        checks: [{ target: error.target, op: 'observe', expected: '页面返回控件状态', actual: '观察响应超时', passed: false }] };
    }
    return { ok: false, code: 'PREFLIGHT_UNAVAILABLE', message: stop.aborted
      ? '后台浏览器预检超时。' : '后台浏览器或观察会话中断，请重试预检。' };
  } finally {
    try { if (child && protocol) await stopBrowser(child, protocol.closed); }
    finally { await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 }); }
  }
}
