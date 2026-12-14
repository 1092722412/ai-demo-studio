import { readFileSync } from 'node:fs';
import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { CaptureManifest, RenderManifest } from './media-timeline.js';
import { PlanError } from './plans.js';

const template = readFileSync(new URL('../template/media/index.html', import.meta.url), 'utf8');

type MediaClip = { startMs: number; endMs: number };

export function eachMediaClip(manifest: RenderManifest, durationMs: number,
  visit: (id: string, type: 'desktop' | 'voice' | 'caption' | 'box' | 'card', clip: MediaClip, text?: { text: string }) => void) {
  let index = 0;
  visit('clip-' + index++, 'desktop', { startMs: 0, endMs: durationMs });
  for (const segment of manifest.segments) {
    if (segment.audioArtifactId) visit('clip-' + index++, 'voice', segment);
    for (const cue of segment.cues) visit('clip-' + index++, 'caption', cue, cue);
    for (const overlay of segment.overlays) {
      visit('clip-' + index++, overlay.type, overlay, overlay.type === 'card' ? overlay : undefined);
    }
  }
}

export function mediaCanvas(capture: CaptureManifest) {
  return { widthPx: capture.widthPx + capture.widthPx % 2, heightPx: capture.heightPx + capture.heightPx % 2 };
}

function escape(value: string) {
  return value.replace(/[&<>"']/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]!);
}

export async function writeMediaProject(projectDir: string, capture: CaptureManifest, manifest: RenderManifest,
  paths: ReadonlyMap<string, string>, signal: AbortSignal) {
  await mkdir(projectDir);
  await mkdir(join(projectDir, 'assets'));
  const files = ['index.html', 'timeline.json', 'README.md', 'assets/desktop.mp4'];
  await copyFile(paths.get(capture.rawArtifactId)!, join(projectDir, 'assets/desktop.mp4'));
  const { widthPx, heightPx } = mediaCanvas(capture);
  const scale = Math.min(widthPx / capture.widthPx, heightPx / capture.heightPx);
  const left = (widthPx - capture.widthPx * scale) / 2;
  const top = (heightPx - capture.heightPx * scale) / 2;
  const { subtitle } = manifest.profile;
  const time = (ms: number) => ms / 1000;
  const times = (startMs: number, endMs: number) => `data-start="${time(startMs)}" data-duration="${time(endMs - startMs)}"`;
  const clipTypes = ['desktop', 'voice', 'caption', 'box', 'card'] as const;
  const clipLabels = { desktop: '原始录屏', voice: '旁白', caption: '字幕', box: '操作标框', card: '提示卡片' };
  const lanes = clipTypes.map(() => [] as number[]);
  const clip = (type: typeof clipTypes[number], startMs: number, endMs: number) => {
    const group = clipTypes.indexOf(type);
    const tracks = lanes[group]!;
    const reusable = tracks.findIndex((end) => end <= startMs);
    const index = reusable < 0 ? tracks.length : reusable;
    tracks[index] = endMs;
    return `id="clip-${clipIndex++}" data-timeline-label="${clipLabels[type]}" data-track-index="${index * clipTypes.length + group}" ${times(startMs, endMs)}`;
  };
  let clipIndex = 0;
  const tags = [`<video class="clip desktop" ${clip('desktop', 0, capture.durationMs)} src="assets/desktop.mp4" data-volume="0" muted playsinline></video>`];
  const voices: MediaClip[] = [];
  const visuals: MediaClip[] = [];
  const zCaption = capture.plan.layers.find(({ type }) => type === 'captions')!.z;
  const visual = new Map<string, Array<{ x: number; y: number; width: number; height: number }>>();
  for (const event of capture.events) {
    const rects = visual.get(event.stepId) ?? [];
    rects.push(...(event.rects ?? []).map(({ rectPx }) => rectPx));
    visual.set(event.stepId, rects);
  }
  const placedText: Array<{ startMs: number; endMs: number; top: number; bottom: number }> = [];
  // 标注和字幕先尝试所选安全带；有实测目标占用时尝试另一条安全带。
  function textStyle(stepId: string, position: string, size: number, z: number, value: string, startMs: number, endMs: number) {
    const horizontal = widthPx * 0.08;
    const upper = heightPx * 0.05;
    const lower = heightPx * 0.88;
    const lineWidth = widthPx - 2 * horizontal - size;
    const perLine = Math.max(1, Math.floor(lineWidth / size));
    const lines = value.split('\n').reduce((count, line) => count + Math.max(1, Math.ceil([...line].length / perLine)), 0);
    const height = (1.25 * lines + 0.5) * size;
    const rects = (visual.get(stepId) ?? []).filter((rect) =>
      left + (rect.x + rect.width) * scale > horizontal && left + rect.x * scale < widthPx - horizontal);
    const blocked = [
      ...rects.map((rect) => ({ top: top + rect.y * scale, bottom: top + (rect.y + rect.height) * scale })),
      ...placedText.filter((item) => item.startMs < endMs && item.endMs > startMs),
    ];
    const safe = (y: number) => blocked.every((rect) => rect.top >= y + height || rect.bottom <= y);
    const choices = position === 'upperSafe' ? [upper, lower - height] : [lower - height, upper];
    choices.push(...blocked.map((rect) => position === 'upperSafe' ? rect.bottom : rect.top - height));
    const y = choices.find((candidate) => candidate >= upper && candidate + height <= lower && safe(candidate));
    if (y === undefined) throw new PlanError('OUTPUT_INVALID',
      '步骤 ' + stepId + ' 的字幕或卡片无法避开操作区域，请减小字号后重渲。', 422, '/segments');
    placedText.push({ startMs, endMs, top: y, bottom: y + height });
    return `left:${horizontal}px;right:${horizontal}px;top:${y}px;font-size:${size}px;z-index:${z}`;
  }
  const background = subtitle.background.slice(1).match(/../g)!.map((item) => parseInt(item, 16));
  // 把字体名作为单个 CSS 字符串值输出，文本及属性另做 HTML 转义。
  const font = '"' + [...subtitle.font].map((character) => '\\' + character.codePointAt(0)!.toString(16) + ' ').join('') + '"';
  let voiceIndex = 0;
  for (const segment of manifest.segments) {
    signal.throwIfAborted();
    if (segment.audioArtifactId) {
      voices.push({ startMs: segment.startMs, endMs: segment.endMs });
      const name = 'assets/voice-' + (++voiceIndex) + '.mp3';
      await copyFile(paths.get(segment.audioArtifactId)!, join(projectDir, name));
      files.push(name);
      tags.push(`<audio class="clip" ${clip('voice', segment.startMs, segment.endMs)} src="${name}" data-volume="1"></audio>`);
    }
    for (const cue of segment.cues) {
      visuals.push({ startMs: cue.startMs, endMs: cue.endMs });
      const style = textStyle(segment.stepId, subtitle.position, subtitle.sizePx, zCaption, cue.text, cue.startMs, cue.endMs) +
        `;color:${subtitle.color};background:rgba(${background.join(',')},${subtitle.opacity});font-family:${font},sans-serif`;
      tags.push(`<div class="clip text" ${clip('caption', cue.startMs, cue.endMs)} style="${escape(style)}">${escape(cue.text)}</div>`);
    }
    for (const overlay of segment.overlays) {
      visuals.push({ startMs: overlay.startMs, endMs: overlay.endMs });
      const attributes = clip(overlay.type, overlay.startMs, overlay.endMs);
      if (overlay.type === 'card') {
        const style = textStyle(segment.stepId, overlay.position, Math.min(36, subtitle.sizePx), overlay.z,
          overlay.text, overlay.startMs, overlay.endMs);
        tags.push(`<div class="clip text card" ${attributes} style="${style}">${escape(overlay.text)}</div>`);
      } else {
        const { x, y, width, height } = overlay.rectPx;
        const style = `left:${left + x * scale}px;top:${top + y * scale}px;width:${width * scale}px;height:${height * scale}px;` +
          `z-index:${overlay.z};border-color:${overlay.color}`;
        tags.push(`<div class="clip box" ${attributes} style="${style}"></div>`);
      }
    }
  }
  const canvas = `data-duration="${time(capture.durationMs)}" data-fps="${manifest.profile.output.fps}" data-width="${widthPx}" ` +
    `data-height="${heightPx}" style="width:${widthPx}px;height:${heightPx}px"`;
  const page = (clips: string[]) => template.replace('{{canvas}}', () => canvas).replace('{{clips}}', () => clips.join('\n    '));
  const html = page(tags);
  const timeline = JSON.stringify({ durationMs: capture.durationMs, widthPx, heightPx, segments: manifest.segments }, null, 2);
  await writeFile(join(projectDir, 'index.html'), html);
  await writeFile(join(projectDir, 'timeline.json'), timeline);
  await writeFile(join(projectDir, 'README.md'), '解压整个工程，在解压目录运行已安装的 HyperFrames CLI 的 preview 或 render 命令。素材位于 assets。\n');
  // 只复用工作台生成并转义过的静态图层，不读取编辑器或外部工程中的 HTML。
  const composition = widthPx === capture.widthPx && heightPx === capture.heightPx ? {
    widthPx, heightPx, durationMs: capture.durationMs, voices, visuals,
    html: page(tags.filter((tag) => tag.startsWith('<div '))),
  } : null;
  return { files, timeline, composition };
}
