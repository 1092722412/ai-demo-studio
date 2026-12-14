import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { copyFile, mkdtemp, rename, rm, stat } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { eachMediaClip, writeMediaProject } from './media-project.js';
import type { CaptureManifest, RenderManifest } from './media-timeline.js';
import { PlanError } from './plans.js';

export type StudioLauncher = (input: { projectDir: string; parentOrigin: string }) =>
  Promise<{ url: string; close(): Promise<void>; alive?: () => boolean; pauseWrites?: () => (() => void) | undefined }>;
type StudioSession = Awaited<ReturnType<StudioLauncher>> & { directory: string; parentOrigin: string; stopping?: Promise<void> };

const worker = new URL('../workers/media-studio.mjs', import.meta.url).href;
const htmlLimit = 16 * 1024 * 1024;
const baseline = '.workbench-baseline';

function invalid(message: string): never {
  throw new PlanError('MEDIA_EDIT_INVALID', message, 422);
}

function decodeText(value: string) {
  const entities: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0' };
  return value.replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (original, entity: string) => {
    if (!entity.startsWith('#')) return entities[entity.toLowerCase()] ?? original;
    const digits = entity.slice(1);
    const code = /^x/i.test(digits) ? parseInt(digits.slice(1), 16) : Number(digits);
    return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : '\ufffd';
  });
}

function readHtml(path: string) {
  try {
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (!info?.isFile() || info.size > htmlLimit || relative(path, realpathSync(path))) throw new Error('草稿不可用');
    return readFileSync(path, 'utf8');
  } catch {
    invalid('无法读取 Studio 保存的工程，请先打开并保存当前工程。');
  }
}

function attributesKey(attrs: Map<string, string>, ignored: ReadonlySet<string>) {
  return JSON.stringify([...attrs].filter(([key]) => !ignored.has(key)).sort(([a], [b]) => a.localeCompare(b)));
}

function studioMarkup(html: string) {
  // 识别固定模板生成的片段，只把时间和纯文本写回工作台数据。
  const elements = new Map<string, { tag: string; attrs: Map<string, string>; bodyAt: number }>();
  let root = '';
  for (const match of html.matchAll(/<([a-z][\w-]*)\b((?:[^>"']|"[^"]*"|'[^']*')*)>/gi)) {
    const attrs = new Map<string, string>();
    for (const attr of match[2]!.matchAll(/\s([\w-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>\x60]+)))?/g)) {
      attrs.set(attr[1]!.toLowerCase(), decodeText(attr[2] ?? attr[3] ?? attr[4] ?? ''));
    }
    const id = attrs.get('id') ?? '';
    const tag = match[1]!.toLowerCase();
    const timed = attrs.has('data-start') || attrs.has('data-duration') || attrs.has('data-track-index');
    if (!/^clip-\d+$/.test(id)) {
      if (tag === 'div' && attrs.get('data-composition-id') === 'demo' && !root) {
        root = attributesKey(attrs, new Set(['data-hf-id']));
      } else if (timed || !['html', 'head', 'meta', 'title', 'style', 'body', 'br'].includes(tag)) {
        invalid('工程新增了工作台无法发布的片段，请在 Studio 中撤销该修改。');
      }
      continue;
    }
    if (elements.has(id)) invalid('工程存在重复片段，请在 Studio 中撤销该修改。');
    elements.set(id, { tag, attrs, bodyAt: match.index! + match[0].length });
  }
  const styles = [...html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style\s*>/gi)].map((match) => match[1]!.trim());
  return { elements, layout: JSON.stringify([root, styles]) };
}

export function readStudioEdits(directory: string, base: RenderManifest, durationMs: number): RenderManifest {
  const html = readHtml(join(directory, 'index.html'));
  const { elements, layout } = studioMarkup(html);
  const original = studioMarkup(readHtml(join(directory, baseline)));
  if (layout !== original.layout) invalid('工作台支持字幕与卡片文字及字幕、标注时段，请撤销其他画面修改。');
  const editableAttributes = new Set(['data-start', 'data-duration', 'data-end', 'data-media-start', 'data-hf-id']);

  const edited = structuredClone(base);
  eachMediaClip(edited, durationMs, (id, type, clip, text) => {
    const item = elements.get(id);
    const expectedTag = type === 'desktop' ? 'video' : type === 'voice' ? 'audio' : 'div';
    if (!item || item.tag !== expectedTag) invalid('工程缺少 ' + id + '，请在 Studio 中撤销删除或替换。');
    elements.delete(id);
    const prior = original.elements.get(id);
    if (!prior || attributesKey(item.attrs, editableAttributes) !== attributesKey(prior.attrs, editableAttributes)) {
      invalid(id + ' 修改了素材、样式或所在轨道，请在 Studio 中撤销该修改。');
    }
    const startValue = item.attrs.get('data-start') ?? '';
    const durationValue = item.attrs.get('data-duration') ?? '';
    const start = Number(startValue) * 1000;
    const length = Number(durationValue) * 1000;
    const end = start + length;
    const explicitEnd = Number(item.attrs.get('data-end') ?? end / 1000) * 1000;
    if (!startValue.trim() || !durationValue.trim() || !Number.isFinite(start) || !Number.isFinite(end) ||
        !Number.isFinite(explicitEnd) || Math.abs(end - explicitEnd) > 0.0001 || start < 0 || length <= 0 || end > durationMs + 0.0001) {
      invalid(id + ' 的起止时间超出原片范围。');
    }
    if (type === 'desktop' || type === 'voice') {
      if (Math.abs(start - clip.startMs) > 0.0001 || Math.abs(end - clip.endMs) > 0.0001 ||
          Number(item.attrs.get('data-media-start') ?? '0') !== 0) {
        invalid('原片和旁白与实际录制对齐，请撤销对其起止时间的修改。');
      }
      return;
    }
    clip.startMs = Math.abs(start - clip.startMs) < 0.0001 ? clip.startMs : Number(start.toFixed(6));
    clip.endMs = Math.abs(end - clip.endMs) < 0.0001 ? clip.endMs : Number(end.toFixed(6));
    if (text) {
      const bodyEnd = html.indexOf('</div>', item.bodyAt);
      const content = (bodyEnd < 0 ? '' : html.slice(item.bodyAt, bodyEnd)).replace(/<br\s*\/?>/gi, '\n');
      if (content.includes('<')) invalid(id + ' 仅支持纯文本字幕或卡片。');
      text.text = decodeText(content);
    }
  });
  if (elements.size) invalid('工程新增了工作台无法发布的片段，请在 Studio 中撤销该修改。');

  for (const segment of edited.segments) {
    const bounds = [...segment.cues, ...segment.overlays];
    if (bounds.some(({ startMs, endMs }) => startMs < segment.startMs || startMs >= endMs || endMs > segment.endMs)) {
      invalid('字幕须位于对应旁白内，标注须位于对应操作步骤内。');
    }
    segment.cues.sort((a, b) => a.startMs - b.startMs);
    if (segment.cues.some((cue, index) => index > 0 && cue.startMs < segment.cues[index - 1]!.endMs)) {
      invalid('字幕时间相互重叠，请调整后再渲染。');
    }
  }
  return edited;
}

export function createMediaStudio(launch?: StudioLauncher) {
  const sessions = new Map<string, StudioSession>();
  const opening = new Map<string, Promise<StudioSession>>();
  let closing = false;

  async function stop(projectId: string, session: StudioSession) {
    // 成片发布和项目删除可能相继触发关闭。进程退出前保留会话，让后来的调用等待同一结果。
    try {
      await (session.stopping ??= session.close());
      if (sessions.get(projectId) === session) sessions.delete(projectId);
    } catch {
      delete session.stopping;
      throw new PlanError('STUDIO_BUSY', '无法关闭该项目的 Studio，请关闭编辑器后重试。', 409);
    }
  }

  async function open(projectId: string, directory: string, parentOrigin: string, capture: CaptureManifest,
    manifest: RenderManifest, paths: ReadonlyMap<string, string>) {
    const prior = opening.get(projectId);
    const next = (prior?.catch(() => {}) ?? Promise.resolve()).then(async () => {
      if (closing) throw new PlanError('STUDIO_UNAVAILABLE', '工作台正在关闭。', 503);
      const session = sessions.get(projectId);
      if (session?.directory === directory && session.parentOrigin === parentOrigin && !session.stopping && session.alive?.() !== false) return session;
      if (session) await stop(projectId, session);
      if (!(await stat(directory).catch(() => null))?.isDirectory()) {
        const staging = await mkdtemp(directory + '-');
        try {
          const projectDir = join(staging, 'project');
          await writeMediaProject(projectDir, capture, manifest, paths, new AbortController().signal);
          await copyFile(join(projectDir, 'index.html'), join(projectDir, baseline));
          await rename(projectDir, directory);
        } finally {
          await rm(staging, { recursive: true, force: true });
        }
      }
      if (relative(directory, realpathSync(directory))) invalid('Studio 草稿目录不可用。');
      try {
        const start: StudioLauncher = launch ?? (await import(worker)).openHyperFramesStudio;
        const active = { ...await start({ projectDir: directory, parentOrigin }), directory, parentOrigin };
        sessions.set(projectId, active);
        return active;
      } catch {
        throw new PlanError('STUDIO_UNAVAILABLE', '无法启动本机 HyperFrames Studio，请检查已安装的 HyperFrames 后重试。', 503);
      }
    });
    opening.set(projectId, next);
    try { return { url: (await next).url }; }
    finally { if (opening.get(projectId) === next) opening.delete(projectId); }
  }

  return {
    open,
    async closeProject(projectId: string) {
      // 删除入口已禁止新打开。等待该项目排队中的最后一次启动，再取实际持有的会话。
      await opening.get(projectId)?.catch(() => {});
      const session = sessions.get(projectId);
      if (session) await stop(projectId, session);
    },
    freeze(projectId: string, directory: string) {
      if (opening.has(projectId)) throw new PlanError('STUDIO_BUSY', 'Studio 正在打开工程，请稍后再渲染。', 409);
      const candidate = sessions.get(projectId);
      const session = candidate?.directory === directory ? candidate : undefined;
      const resume = session?.pauseWrites?.();
      if (session?.pauseWrites && !resume) throw new PlanError('STUDIO_BUSY', 'Studio 正在保存工程，请稍后再渲染。', 409);
      return async (published: boolean) => {
        if (!published) {
          resume?.();
          return;
        }
        if (session && sessions.get(projectId) === session) await stop(projectId, session);
        await rm(directory, { recursive: true, force: true, maxRetries: 3 });
      };
    },
    async close() {
      closing = true;
      await Promise.allSettled(opening.values());
      await Promise.allSettled([...sessions].map(([id, session]) => stop(id, session)));
      sessions.clear();
    },
  };
}
