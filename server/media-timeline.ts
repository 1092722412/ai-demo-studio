import { isDeepStrictEqual } from 'node:util';
import { checkCaptureManifest, checkRenderManifest, planObject, PlanError, validatePlan } from './plans.js';
import { checkSpeech, type Cue, type PreparedSpeech } from './recording-media.js';
import { validateSettings, type EffectiveProfile } from './settings.js';

type Anchor = 'start' | 'verified' | 'end';
type Rect = { x: number; y: number; width: number; height: number };
type Position = 'upperSafe' | 'lowerSafe';
type Layer = { id: string; z: number } & (
  { type: 'desktop' | 'captions' | 'voice' } |
  { type: 'box'; stepId: string; anchor: 'start' | 'verified'; target: string; color: string } |
  { type: 'card'; stepId: string; anchor: 'start' | 'verified'; text: string; position: Position }
);
type Event = { stepId: string; anchor: Anchor; atMs: number; rects?: { target: string; rectPx: Rect }[] };
type Clip = PreparedSpeech & { narrationId: string; artifactId: string };
type Check = { target: string; op: string; expected: string | boolean | number };
export type CaptureManifest = {
  kind: 'capture'; complete: true; projectId: string; taskId: string; rawArtifactId: string;
  sourceArtifactId: string; scriptArtifactId: string; durationMs: number; widthPx: number; heightPx: number;
  timebase: { syncSamples: { monotonicMs: number; videoMs: number }[] };
  plan: {
    projectId: string; profile: EffectiveProfile; steps: { id: string; checks: Check[] }[]; layers: Layer[];
    narration: { id: string; stepId: string; anchor: 'start' | 'verified'; text: string; subtitleText?: string }[];
    elements: { id: string }[];
  };
  events: Event[]; audio: Clip[]; checks: (Check & { stepId: string; passed: boolean; actual: string | boolean | number | null })[];
};
type Overlay = { startMs: number; endMs: number; z: number } & (
  { type: 'box'; target: string; rectPx: Rect; color: string } |
  { type: 'card'; text: string; position: Position }
);
type Segment = { stepId: string; startMs: number; endMs: number; cues: Cue[]; overlays: Overlay[];
  narrationId?: string; audioArtifactId?: string };
export type RenderManifest = {
  kind: 'media'; projectId: string; taskId: string; captureArtifactId: string; rawArtifactId: string;
  profile: EffectiveProfile; segments: Segment[];
  timelineArtifactId: string | null; projectArtifactId: string | null; videoArtifactId: string | null;
};
type LayerStyle = { color?: string; position?: Position };

export function captureDocument(value: unknown): CaptureManifest {
  if (planObject(value)?.complete !== true || !checkCaptureManifest(value)) {
    throw new PlanError('CAPTURE_INVALID', '请选择完整且格式有效的采集清单。', 422, 'captureArtifactId');
  }
  return value as CaptureManifest;
}

export function renderStyles(capture: CaptureManifest, override: unknown) {
  const profile = capture.plan.profile;
  const styles = new Map<string, LayerStyle>();
  const input = override === undefined ? {} : planObject(override);
  if (!input || Object.keys(input).some((key) => key !== 'subtitle' && key !== 'layerStyles')) {
    throw new PlanError('VALIDATION_FAILED', '重渲可调整字幕、标框颜色和卡片位置。', 422, 'settingsOverride');
  }
  const subtitle = input.subtitle === undefined ? {} : planObject(input.subtitle);
  if (!subtitle || Object.values(subtitle).some((value) => value === null)) {
    throw new PlanError('VALIDATION_FAILED', '字幕样式无效。', 422, 'settingsOverride.subtitle');
  }
  validateSettings({ subtitle });
  const layers = input.layerStyles === undefined ? {} : planObject(input.layerStyles);
  if (!layers) throw new PlanError('VALIDATION_FAILED', '标注样式无效。', 422, 'settingsOverride.layerStyles');
  for (const [id, value] of Object.entries(layers)) {
    const layer = capture.plan.layers.find((candidate) => candidate.id === id);
    const style = planObject(value);
    const keys = style ? Object.keys(style) : [];
    if (layer?.type === 'box' && keys.length === 1 && typeof style?.color === 'string' && /^#[0-9a-f]{6}$/i.test(style.color)) {
      styles.set(id, { color: style.color });
    } else if (layer?.type === 'card' && keys.length === 1 && (style?.position === 'upperSafe' || style?.position === 'lowerSafe')) {
      styles.set(id, { position: style.position });
    } else {
      throw new PlanError('VALIDATION_FAILED', '请为现有标框设置颜色，或为现有卡片设置位置。', 422, 'settingsOverride.layerStyles.' + id);
    }
  }
  return { profile: { ...profile, subtitle: { ...profile.subtitle, ...subtitle } }, styles };
}

export function compileTimeline(capture: CaptureManifest, profile: EffectiveProfile, ids: {
  captureArtifactId: string; taskId: string;
}, styles: ReadonlyMap<string, LayerStyle> = new Map()): RenderManifest {
  const { durationMs, widthPx, heightPx, plan, events, audio } = capture;
  function invalid(message: string, field: string): never { throw new PlanError('OUTPUT_INVALID', message, 422, field); }
  const issues = validatePlan(plan);
  if (issues.length || plan.projectId !== capture.projectId) invalid('采集的方案快照无效。', issues[0]?.path ?? '/plan/projectId');
  const samples = capture.timebase.syncSamples;
  if (samples[0]?.videoMs !== 0 || samples.some((sample, i) => sample.videoMs > durationMs ||
    (i > 0 && (sample.videoMs <= samples[i - 1]!.videoMs || sample.monotonicMs <= samples[i - 1]!.monotonicMs)))) {
    invalid('采集的原片时间基准无效。', '/timebase');
  }
  const clips = new Map(audio.map((clip) => [clip.narrationId, clip]));
  if (clips.size !== audio.length || new Set(audio.map(({ artifactId }) => artifactId)).size !== audio.length ||
      clips.size !== plan.narration.length || plan.narration.some(({ id }) => !clips.has(id))) {
    invalid('讲解与音频成果须一一对应。', '/audio');
  }
  const expected = plan.steps.flatMap((step) => step.checks.map((check) => ({ ...check, stepId: step.id })));
  if (expected.length !== capture.checks.length || expected.some((check, index) => {
    const { actual, passed, ...record } = capture.checks[index]!;
    const matched = check.op === 'contains' ? typeof actual === 'string' && actual.includes(String(check.expected))
      : isDeepStrictEqual(check.expected, actual);
    return !passed || !matched || !isDeepStrictEqual(check, record);
  })) invalid('采集的步骤实测缺失或与方案不符。', '/checks');
  if (events.length !== plan.steps.length * 3) invalid('步骤锚点记录缺失。', '/events');

  const segments: Segment[] = [];
  let previousEnd = 0;
  let audioEnd = 0;
  for (const [i, step] of plan.steps.entries()) {
    const anchors = ['start', 'verified', 'end'] as const;
    const [start, verified, end] = events.slice(i * 3, i * 3 + 3) as [Event, Event, Event];
    const field = '/events/' + (i * 3);
    if ([start, verified, end].some((event, index) => event.stepId !== step.id || event.anchor !== anchors[index] ||
      (event.rects ?? []).some(({ target, rectPx }) => !plan.elements.some(({ id }) => id === target) ||
        rectPx.x + rectPx.width > widthPx || rectPx.y + rectPx.height > heightPx) ||
      new Set(event.rects?.map(({ target }) => target)).size !== (event.rects?.length ?? 0)) ||
      start.atMs < previousEnd || verified.atMs < start.atMs || verified.atMs > end.atMs ||
      start.atMs >= end.atMs || end.atMs > samples.at(-1)!.videoMs) invalid('步骤锚点或物理矩形超出原片边界。', field);
    previousEnd = end.atMs;

    for (const anchor of ['start', 'verified'] as const) {
      const trigger = anchor === 'start' ? start : verified;
      let cursor = trigger.atMs;
      const windowEnd = anchor === 'start' && plan.narration.some((line) => line.stepId === step.id && line.anchor === 'verified')
        ? verified.atMs : end.atMs;
      for (const line of plan.narration.filter((entry) => entry.stepId === step.id && entry.anchor === anchor)) {
        const clip = clips.get(line.id)!;
        try { checkSpeech(clip); } catch { invalid('字幕重叠或超出对应音频的时间边界。', '/audio/' + audio.indexOf(clip)); }
        const clipEnd = cursor + clip.durationMs;
        if (cursor < audioEnd || clipEnd > windowEnd + 1e-7) {
          throw new PlanError('NEEDS_RERECORD', '步骤 ' + step.id + ' 的原片展示时间容不下讲解，请重新准备并人工录制。',
            422, '/plan/narration/' + plan.narration.indexOf(line));
        }
        const cues = line.subtitleText ? [
          { text: line.subtitleText, startMs: clip.cues[0]!.startMs, endMs: clip.cues.at(-1)!.endMs },
        ] : clip.cues;
        segments.push({ stepId: step.id, narrationId: line.id, audioArtifactId: clip.artifactId,
          startMs: cursor, endMs: Math.min(clipEnd, windowEnd), overlays: [],
          cues: cues.map((cue) => ({ ...cue, startMs: cursor + cue.startMs, endMs: Math.min(cursor + cue.endMs, windowEnd) })) });
        audioEnd = cursor = Math.min(clipEnd, windowEnd);
      }
    }

    const overlays: Overlay[] = [];
    for (const [index, layer] of plan.layers.entries()) {
      if ((layer.type !== 'box' && layer.type !== 'card') || layer.stepId !== step.id) continue;
      const trigger = layer.anchor === 'start' ? start : verified;
      const endMs = layer.type === 'box' && layer.anchor === 'start' ? verified.atMs : end.atMs;
      const span = { startMs: trigger.atMs, endMs, z: layer.z };
      const layerField = '/plan/layers/' + index;
      if (span.startMs >= span.endMs) invalid('标注没有可用展示时间。', layerField);
      const style = styles.get(layer.id);
      if (layer.type === 'box') {
        const rectPx = trigger.rects?.find(({ target }) => target === layer.target)?.rectPx;
        if (!rectPx) invalid('标框缺少本步骤触发时的实测矩形。', layerField);
        overlays.push({ type: 'box', ...span, target: layer.target, rectPx: rectPx!, color: style?.color ?? layer.color });
      } else {
        overlays.push({ type: 'card', ...span, text: layer.text, position: style?.position ?? layer.position });
      }
    }
    segments.push({ stepId: step.id, startMs: start.atMs, endMs: end.atMs, cues: [], overlays });
  }
  segments.sort((a, b) => a.startMs - b.startMs);
  const manifest: RenderManifest = { kind: 'media', projectId: capture.projectId, ...ids,
    rawArtifactId: capture.rawArtifactId, profile, segments, timelineArtifactId: null, projectArtifactId: null, videoArtifactId: null };
  if (!checkRenderManifest(manifest)) invalid('媒体时间轴不符合交接格式。', '/segments');
  return manifest;
}
