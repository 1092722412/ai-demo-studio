import { useState, type FormEvent, type RefObject } from 'react';
import { parseDemoUiPreset, type DemoUiPreset } from '../shared/demo-ui-presets.mjs';
import { api, type Project, type SettingsValues } from './api';

export type ProjectTemplate = { id: string; name: string; brief: string; uiPreset: DemoUiPreset; recording: SettingsValues };
const storageKey = 'ai-demo-studio.project-templates.v1';
const skeleton = '演示目标：\n目标用户：\n需要演示的业务步骤：\n每一步的预期可见结果：';

export function readProjectTemplates(): ProjectTemplate[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(storageKey) ?? '[]');
    if (!Array.isArray(value)) return [];
    return value.filter((item): item is ProjectTemplate => item && typeof item.id === 'string'
      && typeof item.name === 'string' && typeof item.brief === 'string' && Boolean(parseDemoUiPreset(item.uiPreset))
      && item.recording && typeof item.recording === 'object').slice(0, 30);
  } catch { return []; }
}

function snapshotRecording(effective: SettingsValues): SettingsValues {
  const { moveMs, preClickMs, tts, subtitle, output } = effective;
  return {
    moveMs: typeof moveMs === 'number' ? moveMs : 650,
    preClickMs: typeof preClickMs === 'number' ? preClickMs : 300,
    tts: typeof tts === 'object' && tts && typeof tts.voice === 'string' ? { voice: tts.voice } : {},
    subtitle: typeof subtitle === 'object' && subtitle ? { ...subtitle } : {},
    output: typeof output === 'object' && output && typeof output.fps === 'number' ? { fps: output.fps } : {},
  };
}

export function ProjectTemplateDialog({ project, dialogRef, onSaved }: {
  project: Project; dialogRef: RefObject<HTMLDialogElement | null>; onSaved: (items: ProjectTemplate[]) => void;
}) {
  const [name, setName] = useState('');
  const [brief, setBrief] = useState(skeleton);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!name.trim() || !brief.trim() || busy) return;
    setBusy(true); setError('');
    try {
      const preferred = project.sourceUiPreset ?? project.templateUiPreset;
      const [style, settings] = await Promise.all([preferred ?? api.readDemoUiPreset(), api.readSettings(project.id)]);
      const items = readProjectTemplates();
      if (items.some((item) => item.name === name.trim())) throw Error('已有同名模板，请换一个名字。');
      if (items.length >= 30) throw Error('模板已满（最多 30 个）。');
      const { paletteId, styleId } = style;
      const next = [...items, { id: crypto.randomUUID(), name: name.trim(), brief: brief.trim(),
        uiPreset: { paletteId, styleId }, recording: snapshotRecording(settings.effective) }];
      localStorage.setItem(storageKey, JSON.stringify(next));
      onSaved(next);
      setName(''); setBrief(skeleton);
      dialogRef.current?.close();
    } catch (reason) { setError(reason instanceof Error ? reason.message : '保存模板失败。'); }
    finally { setBusy(false); }
  }
  return <dialog ref={dialogRef} className="project-delete-dialog project-template-dialog" aria-labelledby="project-template-title">
    <form onSubmit={save}>
      <h2 id="project-template-title">保存项目模板</h2>
      <p>保存你填写的需求骨架、当前演示风格及旁白、字幕、帧率等录制表现。不复制对话、附件、凭据或成果。</p>
      <label>模板名称<input autoFocus value={name} onChange={(event) => setName(event.target.value)} maxLength={60} required /></label>
      <label>可复用的需求骨架<textarea rows={6} value={brief} onChange={(event) => setBrief(event.target.value)} maxLength={6000} required /></label>
      {error && <p className="notice" role="alert">{error}</p>}
      <div className="project-delete-actions">
        <button type="button" className="button secondary" onClick={() => dialogRef.current?.close()}>取消</button>
        <button type="submit" className="button primary" disabled={busy}>{busy ? '正在保存…' : '保存模板'}</button>
      </div>
    </form>
  </dialog>;
}
