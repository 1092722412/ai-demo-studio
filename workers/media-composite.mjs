import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { browserProtocol } from '../server/script-browser-check.mjs';
import { stopBrowser } from '../server/generation-check.mjs';

// 以输出帧的采样时刻判断可见性。相邻片段共用边界，结束帧不再显示上一段。
export function layerRanges(visuals, fps, total) {
  const frame = (ms) => Math.ceil(ms * fps / 1000 - 1e-7);
  const changes = new Map([[0, []]]);
  function change(at, index, visible) {
    if (at >= total) return;
    if (!changes.has(at)) changes.set(at, []);
    changes.get(at).push({ index, visible });
  }
  visuals.forEach(({ startMs, endMs }, index) => {
    const start = frame(startMs), end = frame(endMs);
    if (start >= end) return;
    change(start, index, true);
    change(end, index, false);
  });
  const active = new Set();
  const times = [...changes.keys()].sort((a, b) => a - b);
  return times.map((start, i) => {
    for (const { index, visible } of changes.get(start)) {
      if (visible) active.add(index);
      else active.delete(index);
    }
    return { frames: (times[i + 1] ?? total) - start, visible: [...active].sort((a, b) => a - b) };
  });
}

async function drawLayers(browser, dir, ranges, { composition, fps, signal, onProgress }) {
  const { widthPx: width, heightPx: height, html, visuals } = composition;
  signal.throwIfAborted();
  const profile = await mkdtemp(join(tmpdir(), 'studio-layers-'));
  let child, protocol;
  try {
    const edge = basename(browser).toLowerCase() === 'msedge.exe' ? ['--edge-skip-compat-layer-relaunch'] : [];
    child = spawn(browser, ['--headless', '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
      '--host-resolver-rules=MAP * ~NOTFOUND', '--no-proxy-server', '--user-data-dir=' + profile,
      '--remote-debugging-pipe', ...edge, 'about:blank'],
    { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'], windowsHide: true, detached: process.platform !== 'win32' });
    protocol = browserProtocol(child, signal);
    const { targetId } = await protocol.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await protocol.send('Target.attachToTarget', { targetId, flatten: true });
    const send = (method, params) => protocol.send(method, params, sessionId);
    const evaluate = async (expression) => {
      const result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (result.exceptionDetails) throw new Error('图层布局失败。');
      return result.result.value;
    };
    await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
    await send('Emulation.setDefaultBackgroundColorOverride', { color: { r: 0, g: 0, b: 0, a: 0 } });
    const { frameTree } = await send('Page.getFrameTree');
    await send('Page.setDocumentContent', { frameId: frameTree.frame.id, html });
    const count = await evaluate(`(async () => {
      for (const el of document.querySelectorAll('html, body, [data-composition-id]')) el.style.background = 'transparent';
      window.layers = [...document.querySelectorAll('.clip')];
      await document.fonts.ready;
      return layers.length;
    })()`);
    if (count !== visuals.length) throw new Error('图层数量不匹配。');
    const images = new Map();
    const list = ['ffconcat version 1.0'];
    for (const [i, { visible, frames }] of ranges.entries()) {
      signal.throwIfAborted();
      const key = visible.join(',');
      if (!images.has(key)) {
        await evaluate(`layers.forEach((el, i) => { el.hidden = ![${key}].includes(i); })`);
        const { data } = await send('Page.captureScreenshot', { format: 'png', optimizeForSpeed: true });
        const name = 'layer-' + images.size + '.png';
        await writeFile(join(dir, name), Buffer.from(data, 'base64'));
        images.set(key, name);
      }
      list.push('file ' + images.get(key), 'option framerate ' + fps, 'duration ' + (frames / fps).toFixed(9));
      onProgress?.('layers', Math.round(15 * (i + 1) / ranges.length));
    }
    await writeFile(join(dir, 'layers.ffconcat'), list.join('\n') + '\n');
  } finally {
    try {
      if (protocol) {
        await protocol.send('Browser.close').catch(() => {});
        // 先让浏览器正常退出，避免 Windows 在关闭过程中重复结束进程树。
        if (!signal.aborted) await Promise.race([protocol.closed, delay(1000, undefined, { ref: false })]);
        await stopBrowser(child, protocol.closed);
      }
    } finally {
      await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 });
    }
  }
}

// 旁白按采集时间顺序互不重叠。以采样点补齐每段前后的静音，避免 MP3 填充或舍入造成累计偏移。
function audioTrack(voices, firstInput, durationMs) {
  const sample = (ms) => Math.round(ms * 48);
  const filters = [];
  let cursor = 0;
  for (const [i, voice] of voices.entries()) {
    const start = sample(voice.startMs), end = sample(voice.endMs);
    if (start < cursor || start >= end) throw new Error('旁白时间无效。');
    filters.push(`[${i + firstInput}:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,` +
      `atrim=end_sample=${end - start},asetpts=PTS-STARTPTS,adelay=${start - cursor}S:all=1,apad=whole_len=${end - cursor}[v${i}]`);
    cursor = end;
  }
  const source = voices.length
    ? voices.map((_, i) => '[v' + i + ']').join('') + `concat=n=${voices.length}:v=0:a=1,apad`
    : 'anullsrc=r=48000:cl=stereo';
  filters.push(source + ',atrim=end_sample=' + sample(durationMs) + '[audio]');
  return filters.join(';\n');
}

export async function composeMedia(input, browser, ffmpeg, run) {
  const { projectDir, outputPath, composition, fps, signal, onProgress } = input;
  signal.throwIfAborted();
  const { durationMs, visuals, voices } = composition;
  const total = Math.ceil(durationMs * fps / 1000 - 1e-7);
  const dir = join(projectDir, 'layers');
  const candidate = join(dir, 'composite.mp4');
  await mkdir(dir);
  try {
    const args = ['-nostdin', '-v', 'error', '-xerror', '-nostats', '-progress', 'pipe:1', '-filter_complex_threads', '2',
      '-threads', '2', '-i', 'assets/desktop.mp4'];
    let video = `[0:v]fps=fps=${fps}:start_time=0:round=up:eof_action=pass`;
    if (visuals.length) {
      onProgress?.('layers', 0);
      await drawLayers(browser, dir, layerRanges(visuals, fps, total), input);
      // 清单仅包含本任务生成的数字文件名和帧时长。透明 PNG 保持至下一次图层变化。
      args.push('-threads', '1', '-f', 'concat', '-safe', '0', '-protocol_whitelist', 'file', '-i', 'layers/layers.ffconcat');
      video += '[base];[1:v]format=yuva420p[ink];[base][ink]overlay=eof_action=repeat:format=yuv420';
    }
    for (let i = 1; i <= voices.length; i++) args.push('-i', 'assets/voice-' + i + '.mp3');
    const filters = video + '[video];\n' + audioTrack(voices, visuals.length ? 2 : 1, durationMs);
    await writeFile(join(dir, 'filters.txt'), filters);
    args.push('-filter_complex_script', 'layers/filters.txt', '-map', '[video]', '-map', '[audio]',
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '16', '-pix_fmt', 'yuv420p', '-threads:v', '4',
      '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', candidate);
    onProgress?.('composite', 15);
    await run(ffmpeg, args, projectDir, candidate, signal, onProgress, total);
    signal.throwIfAborted();
    await rename(candidate, outputPath);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}
