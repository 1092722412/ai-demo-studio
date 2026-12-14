import { createReadStream, existsSync } from 'node:fs';
import { execFile, spawn } from 'node:child_process';
import { open, readFile, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Zip, ZipPassThrough } from 'fflate';

// 素材已由服务解析到工程目录，压缩时逐块写入，避免把完整录屏载入内存。
export async function archiveMediaProject(outputPath, projectDir, files, signal) {
  const info = await Promise.all(files.map((name) => stat(resolve(projectDir, name))));
  if (files.length > 65535 || info.reduce((sum, entry) => sum + entry.size, 0) >= 0xff000000) {
    throw new Error('HyperFrames 工程超过 ZIP 容量上限。');
  }
  const output = await open(outputPath, 'wx');
  let pending = [];
  const zip = new Zip((error, chunk) => {
    if (error) throw error;
    pending.push(chunk);
  });
  async function flush() {
    const chunks = pending;
    pending = [];
    for (const chunk of chunks) await output.writeFile(chunk);
  }
  try {
    for (const name of files) {
      signal.throwIfAborted();
      const entry = new ZipPassThrough(name);
      zip.add(entry);
      for await (const chunk of createReadStream(resolve(projectDir, name), { signal })) {
        entry.push(chunk);
        await flush();
      }
      entry.push(new Uint8Array(), true);
      await flush();
    }
    zip.end();
    await flush();
  } finally {
    zip.terminate();
    await output.close();
  }
}

function run(command, args, cwd, outputPath, signal, onProgress, totalFrames) {
  signal.throwIfAborted();
  return new Promise((done, reject) => {
    const windows = process.platform === 'win32';
    const child = spawn(command, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, detached: !windows,
      env: { ...process.env, ...mediaToolPaths(), ...mediaBrowserPath(), HYPERFRAMES_RENDER_DETACHED: '0',
        HYPERFRAMES_NO_TELEMETRY: '1', DO_NOT_TRACK: '1' } });
    let stop = Promise.resolve();
    let renderStage;
    let encoded = 0;
    let progressLine = '';
    let stderr = '';
    let artifactValidated = false;
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      const lines = (progressLine + chunk).split('\n');
      progressLine = lines.pop().slice(-4096);
      for (const line of lines) {
        if (totalFrames && line.startsWith('frame=') && !signal.aborted) {
          encoded = Number(line.slice(6));
          if (Number.isSafeInteger(encoded)) onProgress?.('composite', Math.min(99, 15 + Math.floor(84 * encoded / totalFrames)));
          continue;
        }
        if (!line.startsWith('@hf-progress ') || signal.aborted) continue;
        let progress;
        try { progress = JSON.parse(line.slice('@hf-progress '.length)); }
        catch { continue; }
        if (typeof progress?.code !== 'string' || !/^[a-z_]{1,40}$/.test(progress.code)) continue;
        renderStage = progress.code;
        if (Number.isFinite(progress.pct) && progress.pct >= 0 && progress.pct <= 100) {
          onProgress?.(renderStage, Math.round(progress.pct));
        }
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      const output = stderr + chunk;
      artifactValidated ||= /^\[INFO\] \[Render:trace\] \{[^\r\n]*"phase":"pipeline","status":"checkpoint"[^\r\n]*"message":"artifact validated"/m.test(output);
      stderr = output.slice(-8192);
    });
    function cancel() {
      if (!child.pid) return;
      if (windows) {
        stop = new Promise((finish) => {
          execFile('taskkill.exe', ['/pid', String(child.pid), '/T', '/F'],
            { windowsHide: true, timeout: 5000 }, (error) => {
              if (error) child.kill();
              finish();
            });
        });
      } else {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill(); }
      }
    }
    // 长视频可能长时间停留在同一阶段，只在工作台明确要求取消时停止进程。
    signal.addEventListener('abort', cancel, { once: true });
    child.once('error', reject);
    child.once('close', async (code, signalName) => {
      signal.removeEventListener('abort', cancel);
      await stop;
      if (signal.aborted) { reject(signal.reason); return; }
      // Windows 下 HyperFrames 可能在验证并写完成片后异常退出，交由工作台独立复检。
      if (windows && (code >>> 0) === 0xc0000409 && artifactValidated) {
        const output = await stat(outputPath).catch(() => null);
        if (output?.isFile() && output.size > 0) { done(); return; }
      }
      const missingFrames = totalFrames && (!Number.isSafeInteger(encoded) || encoded < 1 || Math.abs(encoded - totalFrames) > 1);
      if (code !== 0 || missingFrames) {
        const failure = /ENOSPC|no space left|not enough space on the disk|disk full/i.test(stderr) ? 'RENDER_DISK_FULL'
          : /Target closed|Session closed|browser.*(?:crash|disconnect)|Failed to launch the browser|ProtocolError/i.test(stderr) ? 'RENDER_BROWSER_FAILED'
          : /ffmpeg.*(?:error|failed|not found|ENOENT)|(?:encoder|encode|extraction) failed/i.test(stderr) ? 'RENDER_FFMPEG_FAILED'
          : 'RENDER_TOOL_FAILED';
        reject(Object.assign(new Error('HyperFrames 未完成渲染。'), { code: failure, renderStage, exitCode: code, signalName }));
      }
      else done();
    });
  });
}

export function mediaToolPaths() {
  const executable = (name, configured) => {
    const local = fileURLToPath(new URL('../.runtime/ffmpeg/bin/' + name + (process.platform === 'win32' ? '.exe' : ''), import.meta.url));
    return configured || (existsSync(local) ? local : undefined);
  };
  const ffmpeg = executable('ffmpeg', process.env.DEMO_STUDIO_FFMPEG || process.env.HYPERFRAMES_FFMPEG_PATH);
  const ffprobe = executable('ffprobe', process.env.DEMO_STUDIO_FFPROBE || process.env.HYPERFRAMES_FFPROBE_PATH);
  return { ...(ffmpeg ? { HYPERFRAMES_FFMPEG_PATH: ffmpeg } : {}), ...(ffprobe ? { HYPERFRAMES_FFPROBE_PATH: ffprobe } : {}) };
}

export function mediaBrowserPath() {
  const env = process.env;
  if (process.platform !== 'win32' || env.HYPERFRAMES_BROWSER_PATH || env.PRODUCER_HEADLESS_SHELL_PATH || env.PUPPETEER_EXECUTABLE_PATH) return {};
  const roots = [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA].filter(Boolean);
  for (const browser of ['Google/Chrome/Application/chrome.exe', 'Microsoft/Edge/Application/msedge.exe']) {
    const installed = roots.map((directory) => join(directory, browser)).find((path) => existsSync(path));
    if (installed) return { HYPERFRAMES_BROWSER_PATH: installed };
  }
  return {};
}

export async function hyperframesEntry() {
  const configured = process.env.DEMO_STUDIO_HYPERFRAMES;
  if (configured) return resolve(configured);
  const workspacePackage = new URL('../node_modules/hyperframes/package.json', import.meta.url);
  const packageFile = existsSync(workspacePackage) ? workspacePackage
    : new URL('../.runtime/hyperframes/node_modules/hyperframes/package.json', import.meta.url);
  const { bin } = JSON.parse(await readFile(packageFile, 'utf8'));
  return fileURLToPath(new URL(typeof bin === 'string' ? bin : bin.hyperframes, packageFile));
}

export async function renderHyperFrames({ projectDir, outputPath, fps, signal, onProgress }) {
  let cliPath;
  try {
    cliPath = await hyperframesEntry();
    if (!(await stat(cliPath)).isFile()) throw new Error('CLI 入口无效。');
  } catch (cause) {
    throw Object.assign(new Error('HyperFrames CLI 入口不可用。'), { code: 'HYPERFRAMES_UNAVAILABLE', cause });
  }
  const workers = process.platform === 'win32' ? ['--workers', '1'] : [];
  await run(process.execPath, [cliPath, 'render', '--output', outputPath, '--format', 'mp4', '--fps', String(fps), ...workers], projectDir, outputPath, signal, onProgress);
}

export async function renderMedia(input, fallback = renderHyperFrames) {
  const { composition, signal, onProgress } = input;
  const { HYPERFRAMES_FFMPEG_PATH: ffmpeg } = mediaToolPaths();
  const browser = process.env.HYPERFRAMES_BROWSER_PATH || process.env.PRODUCER_HEADLESS_SHELL_PATH ||
    process.env.PUPPETEER_EXECUTABLE_PATH || mediaBrowserPath().HYPERFRAMES_BROWSER_PATH;
  if (composition && ffmpeg && (browser || !composition.visuals.length) && !process.env.DEMO_STUDIO_HYPERFRAMES) {
    try {
      const { composeMedia } = await import('./media-composite.mjs');
      await composeMedia(input, browser, ffmpeg, run);
      return;
    } catch (error) {
      signal.throwIfAborted();
      if (['ENOSPC', 'RENDER_DISK_FULL'].includes(error?.code)) throw error;
      onProgress?.('fallback', 0);
    }
  }
  await fallback(input);
}
