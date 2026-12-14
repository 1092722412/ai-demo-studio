import type { StudioRepository } from './store/repository.js';
import { normalizeRecordingHostname, recordingAddressScope, savedRecordingHostname } from './recording-address.js';
import { parseRecordingBrowser, recordingBrowserScope, resolveRecordingBrowser, savedRecordingBrowser } from './recording-browser.js';
import { parseDemoUiPreset } from '../shared/demo-ui-presets.mjs';
import { demoUiPresetScope, projectTemplateScope, savedDemoUiPreset } from './demo-ui-presets.js';

const defaults = {
  moveMs: 650, preClickMs: 300,
  tts: { voice: 'zh-CN-XiaoxiaoNeural', rate: '+0%', pitch: '+0Hz', volume: '+0%' },
  subtitle: { position: 'lowerSafe', font: 'Microsoft YaHei', sizePx: 42, color: '#FFFFFF', background: '#111111', opacity: 0.82 },
  output: { fps: 30, scale: 'nativeContain', video: 'h264', audio: 'aac' },
};
const forced = { display: 'edgeMonitor', devtools: 'optional', capture: 'fullDesktopWithTaskbar', input: 'pyautogui', observe: 'previewReadOnly' } as const;
export type EffectiveProfile = typeof defaults & typeof forced;

const presentationScope = 'presentation-presets';
export const newProjectConnectionScope = 'new-project-connection';

// 沿用原设置行。只有从未设置工作台连接的旧库才读取项目绑定，显式清空后不能回退到旧账号。
export function workspaceConnectionId(repository: StudioRepository, legacyId: string | null = null): string | null {
  const values = repository.getSettings(newProjectConnectionScope)?.values;
  if (!values || typeof values !== 'object' || !('connectionId' in values)) return legacyId;
  return typeof values.connectionId === 'string' ? values.connectionId : null;
}
const legacyPresetDefaults = [
  {},
  { moveMs: 1050, preClickMs: 450, tts: { voice: 'zh-CN-YunxiNeural' },
    subtitle: { sizePx: 50, background: '#152240', opacity: 0.9 } },
  { moveMs: 380, preClickMs: 180, tts: { voice: 'zh-CN-XiaoyiNeural' },
    subtitle: { sizePx: 38, color: '#FFF2B8', background: '#25203E', opacity: 0.76 } },
  { moveMs: 800, preClickMs: 350, tts: { voice: 'zh-CN-YunjianNeural' },
    subtitle: { position: 'upperSafe', font: 'SimHei', sizePx: 46, background: '#0C2830', opacity: 0.85 }, output: { fps: 25 } },
];
type PresentationRecord = { profile?: Record<string, unknown>; activeId?: number; overrides?: Record<string, Record<string, unknown>> };

function savedPresentationProfile(values: unknown): EffectiveProfile | undefined {
  const record = values as PresentationRecord | undefined;
  if (record?.profile) return resolveProfile(record.profile);
  if (!record?.activeId) return;
  const profile = resolveProfile(legacyPresetDefaults[record.activeId - 1], record.overrides?.[record.activeId]);
  return { ...profile, tts: { ...defaults.tts, voice: profile.tts.voice } };
}

export function currentProfile(repository: StudioRepository, projectId: string): EffectiveProfile {
  const template = repository.getSettings(projectTemplateScope(projectId))?.values as { recording?: unknown } | undefined;
  if (template?.recording) return resolveProfile(template.recording);
  return savedPresentationProfile(repository.getSettings(presentationScope)?.values)
    ?? resolveProfile(repository.getSettings('global')?.values, repository.getSettings('project:' + projectId)?.values);
}

export function resolveProfile(global: unknown = {}, project: unknown = {}): EffectiveProfile {
  const merged = deepMerge(deepMerge(defaults, applyPatch({}, validateSettings(global))), applyPatch({}, validateSettings(project)));
  return { ...merged, ...forced } as EffectiveProfile;
}

export function validateSettings(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new SettingsError('VALIDATION_FAILED', '配置必须是对象。');
  const result: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (key === 'moveMs' || key === 'preClickMs') {
      if (item !== null && !integerIn(item, key === 'moveMs' ? 100 : 50, 10000)) invalid(key);
      result[key] = item;
    } else if (key === 'tts' || key === 'subtitle' || key === 'output') {
      if (!item || typeof item !== 'object' || Array.isArray(item)) invalid(key);
      const allowed = key === 'tts' ? ['voice', 'rate', 'pitch', 'volume'] : key === 'subtitle'
        ? ['position', 'font', 'sizePx', 'color', 'background', 'opacity'] : ['fps', 'scale', 'video', 'audio'];
      const nested: Record<string, unknown> = {};
      for (const [leaf, leafValue] of Object.entries(item as Record<string, unknown>)) {
        if (!allowed.includes(leaf)) invalid(`${key}.${leaf}`);
        if (leafValue !== null && !validLeaf(leaf, leafValue)) invalid(`${key}.${leaf}`);
        nested[leaf] = leafValue;
      }
      result[key] = nested;
    } else invalid(key);
  }
  return result;
}

export function createSettingsService(repository: StudioRepository, resolveBrowser = resolveRecordingBrowser) {
  function readNewProjectConnection() {
    const { editToken } = repository.ensureSettings(newProjectConnectionScope);
    return { connectionId: workspaceConnectionId(repository), editToken };
  }
  function readRecordingAddress() {
    const { values, editToken } = repository.ensureSettings(recordingAddressScope);
    return { hostname: savedRecordingHostname(values), editToken };
  }
  function readRecordingBrowser() {
    const { values, editToken } = repository.ensureSettings(recordingBrowserScope);
    return { ...savedRecordingBrowser(values), editToken };
  }
  function readDemoUiPreset() {
    const { values, editToken } = repository.ensureSettings(demoUiPresetScope);
    return { ...savedDemoUiPreset(values), editToken };
  }
  function readPresentation() {
    const { values, editToken } = repository.ensureSettings(presentationScope);
    const profile = savedPresentationProfile(values) ?? resolveProfile(repository.getSettings('global')?.values);
    return { profile, editToken };
  }

  function readEditorState() {
    const presentation = readPresentation();
    const address = readRecordingAddress();
    const browser = readRecordingBrowser();
    const editToken = [presentation.editToken, address.editToken, browser.editToken, repository.ensureSettings('global').editToken].join('.');
    return { presentation, address, browser, editToken };
  }

  function readPresentationEditor() {
    const { presentation, address, browser, editToken } = readEditorState();
    return { profile: presentation.profile, hostname: address.hostname, browser: browser.browser,
      executablePath: browser.executablePath, editToken };
  }

  function addressValues(hostname: unknown) {
    const normalized = normalizeRecordingHostname(hostname);
    if (normalized === undefined) throw new SettingsError('VALIDATION_FAILED', '请输入域名，例如 ops-demo.test，无需填写协议、端口或路径。', 422, 'hostname');
    return normalized ? { hostname: normalized } : {};
  }

  async function browserValues(values: unknown) {
    const selection = parseRecordingBrowser(values);
    if (!selection || Object.keys(values as object).length !== 2) {
      throw new SettingsError('VALIDATION_FAILED', '请选择 Edge 或 Chrome，并填写对应 exe 的本机完整路径或留空。', 422, 'executablePath');
    }
    if (selection.executablePath && !await resolveBrowser(selection)) {
      throw new SettingsError('VALIDATION_FAILED', '指定路径未找到所选浏览器的有效签名程序，请检查安装位置。', 422, 'executablePath');
    }
    return selection;
  }

  function presentationValues(current: EffectiveProfile, values: unknown) {
    const patch = validateSettings(values);
    const extraVoiceField = Object.keys(patch.tts ?? {}).find((field) => field !== 'voice');
    if (extraVoiceField) invalid(`tts.${extraVoiceField}`);
    const { moveMs, preClickMs, tts, subtitle, output } = current;
    return { profile: applyPatch({ moveMs, preClickMs, tts, subtitle, output }, patch) };
  }

  function saveValues(scope: string, values: Record<string, unknown>, ifMatch: string) {
    const saved = repository.compareAndSaveSettings({ scope, expectedEditToken: ifMatch.replace(/^"([^"\s]+)"$/, '$1'),
      values, updatedAt: new Date().toISOString() });
    if (!saved.saved) throw new SettingsError('EDIT_CONFLICT', '配置已被其他操作修改，请重新读取。', 409);
  }

  return {
    readNewProjectConnection,
    saveNewProjectConnection(connectionId: unknown, ifMatch: string | null) {
      if (!ifMatch) throw new SettingsError('EDIT_PRECONDITION_REQUIRED', '保存配置必须提供 If-Match。', 428);
      const current = workspaceConnectionId(repository);
      // 尚未统一选择的旧库也可能有按项目绑定的任务，显式清空同样会改变其后续选择。
      if ((!current || current !== connectionId) && repository.hasActiveConnectionTask()) {
        throw new SettingsError('RESOURCE_BUSY', '有任务正在使用当前 AI 连接，请在任务结束后切换。', 409);
      }
      if (connectionId !== null) {
        const connection = typeof connectionId === 'string' ? repository.getConnection(connectionId) : null;
        if (!connection?.enabled || !canUseConnection(connection)) {
          throw new SettingsError('VALIDATION_FAILED', '请选择已启用的 AI 连接。', 422);
        }
      }
      saveValues(newProjectConnectionScope, { connectionId }, ifMatch);
      return readNewProjectConnection();
    },
    readDemoUiPreset,
    writeDemoUiPreset(values: Record<string, unknown>, ifMatch: string | null) {
      if (!ifMatch) throw new SettingsError('EDIT_PRECONDITION_REQUIRED', '保存配置必须提供 If-Match。', 428);
      const preset = parseDemoUiPreset(values);
      if (!preset || Object.keys(values).length !== 2) invalid('paletteId / styleId');
      repository.ensureSettings(demoUiPresetScope);
      saveValues(demoUiPresetScope, preset, ifMatch);
      return readDemoUiPreset();
    },
    readRecordingAddress,
    readRecordingBrowser,
    async saveRecordingBrowser(values: Record<string, unknown>, ifMatch: string | null) {
      if (!ifMatch) throw new SettingsError('EDIT_PRECONDITION_REQUIRED', '保存配置必须提供 If-Match。', 428);
      const selection = await browserValues(values);
      repository.ensureSettings(recordingBrowserScope);
      saveValues(recordingBrowserScope, selection, ifMatch);
      return readRecordingBrowser();
    },
    saveRecordingAddress(hostname: unknown, ifMatch: string | null) {
      if (!ifMatch) throw new SettingsError('EDIT_PRECONDITION_REQUIRED', '保存配置必须提供 If-Match。', 428);
      const values = addressValues(hostname);
      repository.ensureSettings(recordingAddressScope);
      saveValues(recordingAddressScope, values, ifMatch);
      return readRecordingAddress();
    },
    readPresentation,
    savePresentation(values: unknown, ifMatch: string | null) {
      if (!ifMatch) throw new SettingsError('EDIT_PRECONDITION_REQUIRED', '保存配置必须提供 If-Match。', 428);
      saveValues(presentationScope, presentationValues(readPresentation().profile, values), ifMatch);
      return readPresentation();
    },
    readPresentationEditor,
    async savePresentationEditor(body: Record<string, unknown>, ifMatch: string | null) {
      if (!ifMatch) throw new SettingsError('EDIT_PRECONDITION_REQUIRED', '保存配置必须提供 If-Match。', 428);
      const fields = Object.keys(body);
      if (!fields.length || fields.some((field) => !['values', 'hostname', 'recordingBrowser'].includes(field))) invalid('演示表现');
      const base = readEditorState();
      const token = ifMatch.replace(/^"([^"\s]+)"$/, '$1');
      const requireCurrent = (current: string) => {
        if (current !== token) throw new SettingsError('EDIT_CONFLICT', '配置已被其他操作修改，请重新读取。', 409);
      };
      requireCurrent(base.editToken);
      const profile = 'values' in body ? presentationValues(base.presentation.profile, body.values) : undefined;
      const address = 'hostname' in body ? addressValues(body.hostname) : undefined;
      const browser = 'recordingBrowser' in body ? await browserValues(body.recordingBrowser) : undefined;
      return repository.transaction(() => {
        requireCurrent(readEditorState().editToken);
        if (profile) saveValues(presentationScope, profile, base.presentation.editToken);
        if (address) saveValues(recordingAddressScope, address, base.address.editToken);
        if (browser) saveValues(recordingBrowserScope, browser, base.browser.editToken);
        return readPresentationEditor();
      });
    },
    read(scope: string) {
      const record = repository.ensureSettings(scope);
      const global = scope === 'global' ? record : repository.ensureSettings('global');
      const projectValues = scope === 'global' ? {} : record.values;
      const presentation = scope === 'global' ? undefined : savedPresentationProfile(repository.getSettings(presentationScope)?.values);
      const projectId = scope.startsWith('project:') ? scope.slice('project:'.length) : null;
      const fromTemplate = projectId && repository.getSettings(projectTemplateScope(projectId));
      const effective = projectId ? currentProfile(repository, projectId) : resolveProfile(global.values, projectValues);
      const sources: Record<string, string> = {};
      for (const [key, value] of Object.entries(effective)) {
        if (!(key in defaults)) { sources[key] = 'system'; continue; }
        for (const leaf of value && typeof value === 'object' ? Object.keys(value) : ['']) {
          const field = leaf ? `${key}.${leaf}` : key;
          sources[field] = fromTemplate ? 'template' : presentation ? 'presentation' : hasValue(projectValues, key, leaf) ? 'project' : hasValue(global.values, key, leaf) ? 'global' : 'default';
        }
      }
      return { scope, values: record.values, effective, sources, editToken: record.editToken, updatedAt: record.updatedAt };
    },
    save(scope: string, values: unknown, ifMatch: string | null) {
      if (!ifMatch) throw new SettingsError('EDIT_PRECONDITION_REQUIRED', '保存配置必须提供 If-Match。', 428);
      const record = repository.ensureSettings(scope);
      const patch = validateSettings(values);
      const merged = applyPatch(record.values as Record<string, unknown>, patch);
      saveValues(scope, merged, ifMatch);
      return this.read(scope);
    },
  };
}

export class SettingsError extends Error {
  constructor(readonly code: string, message: string, readonly statusCode = code === 'EDIT_CONFLICT' ? 409 : 422, readonly field?: string) { super(message); }
}

function applyPatch(current: Record<string, unknown>, patch: Record<string, unknown>): Record<string, unknown> {
  const result = structuredClone(current);
  for (const [key, value] of Object.entries(patch)) {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const nested = applyPatch((result[key] as Record<string, unknown>) ?? {}, value as Record<string, unknown>);
      if (Object.keys(nested).length) result[key] = nested;
      else delete result[key];
    }
    else if (value === null) delete result[key];
    else result[key] = value;
  }
  return result;
}
function deepMerge(base: Record<string, unknown>, override: Record<string, unknown>): Record<string, unknown> {
  const result = structuredClone(base);
  for (const [key, value] of Object.entries(override)) result[key] = value && typeof value === 'object' && !Array.isArray(value)
    ? deepMerge((result[key] as Record<string, unknown>) ?? {}, value as Record<string, unknown>) : value;
  return result;
}
function invalid(field: string): never { throw new SettingsError('VALIDATION_FAILED', `配置字段无效：${field}。`, 422, field); }

function hasValue(values: unknown, key: string, leaf: string): boolean {
  const value = (values as Record<string, unknown>)[key];
  return leaf ? Boolean(value && (value as Record<string, unknown>)[leaf] != null) : value != null;
}

function integerIn(value: unknown, min: number, max: number): boolean {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

function validLeaf(leaf: string, value: unknown): boolean {
  switch (leaf) {
    case 'voice': return typeof value === 'string' && /^zh-CN-[A-Za-z]+Neural$/.test(value);
    case 'font': return typeof value === 'string' && value.trim().length > 0;
    case 'rate': case 'volume': return typeof value === 'string' && /^[+-]\d+%$/.test(value);
    case 'pitch': return typeof value === 'string' && /^[+-]\d+Hz$/.test(value);
    case 'color': case 'background': return typeof value === 'string' && /^#[0-9A-Fa-f]{6}$/.test(value);
    case 'position': return value === 'lowerSafe' || value === 'upperSafe';
    case 'sizePx': return integerIn(value, 12, 160);
    case 'opacity': return typeof value === 'number' && value >= 0 && value <= 1;
    case 'fps': return value === 15 || value === 24 || value === 25 || value === 30;
    case 'scale': return value === 'nativeContain';
    case 'video': return value === 'h264';
    case 'audio': return value === 'aac';
    default: return false;
  }
}
import { canUseConnection } from './ai/agent-registry.js';
