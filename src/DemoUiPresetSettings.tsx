import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { LayoutTemplate } from 'lucide-react';
import { catalog, demoUiPaletteCss, demoUiPresetLabel, type DemoUiPreset } from '../shared/demo-ui-presets.mjs';
import { api, ApiError, type SavedDemoUiPreset } from './api';
import './demo-ui-settings.css';

function selectionOf({ paletteId, styleId }: DemoUiPreset): DemoUiPreset { return { paletteId, styleId }; }

export function DemoUiPresetSettings() {
  const formName = useId();
  const preview = useRef<HTMLIFrameElement>(null);
  const [saved, setSaved] = useState<SavedDemoUiPreset>();
  const [draft, setDraft] = useState<DemoUiPreset>(catalog.defaults);
  const [saving, setSaving] = useState(false);
  const [loading, setLoading] = useState(true);
  const [stale, setStale] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const paletteCss = useMemo(() => demoUiPaletteCss(draft.paletteId), [draft.paletteId]);
  const dirty = Boolean(saved && (saved.paletteId !== draft.paletteId || saved.styleId !== draft.styleId));

  useEffect(() => {
    const controller = new AbortController();
    void api.readDemoUiPreset().then((value) => {
      if (controller.signal.aborted) return;
      setSaved(value);
      setDraft(selectionOf(value));
    }).catch((cause: Error) => {
      if (!controller.signal.aborted) setError(cause.message);
    }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, []);

  useEffect(() => {
    preview.current?.contentWindow?.postMessage({ type: 'demo-ui-palette', css: paletteCss }, '*');
  }, [paletteCss]);

  function choose(values: Partial<DemoUiPreset>) {
    setDraft((current) => ({ ...current, ...values }));
    setNotice('');
  }

  async function reload() {
    setLoading(true);
    try {
      const value = await api.readDemoUiPreset();
      setSaved(value);
      setError('');
      setStale(false);
      if (!saved) setDraft(selectionOf(value));
    } catch (cause) { setError(cause instanceof Error ? cause.message : '读取默认风格失败。'); }
    finally { setLoading(false); }
  }

  async function save() {
    if (!saved || !dirty || saving || stale) return;
    setSaving(true);
    setError('');
    setNotice('');
    try {
      const next = await api.saveDemoUiPreset(draft, saved.editToken);
      setSaved(next);
      setNotice('默认风格已保存。');
    } catch (cause) {
      if (cause instanceof ApiError && cause.code === 'EDIT_CONFLICT') {
        setStale(true);
        setError('默认风格已在其他位置修改。请读取当前默认值，再保存你的选择。');
      } else setError(cause instanceof Error ? cause.message : '保存默认风格失败。');
    } finally { setSaving(false); }
  }

  const savedLabel = demoUiPresetLabel(saved);
  return <section className="panel demo-ui-settings" aria-labelledby="demo-ui-title">
    <header className="presentation-heading">
      <span className="presentation-icon"><LayoutTemplate size={23} aria-hidden="true" /></span>
      <h2 id="demo-ui-title">演示系统风格</h2>
    </header>
    <div className="demo-ui-settings-layout">
      <section className="demo-ui-preview" aria-labelledby="demo-ui-preview-title">
        <header><h3 id="demo-ui-preview-title">交互预览</h3><small>示例数据</small></header>
        <iframe ref={preview} title="演示系统交互预览" sandbox="allow-scripts" src={`/demo-ui-preview?style=${encodeURIComponent(draft.styleId)}`}
          onLoad={() => preview.current?.contentWindow?.postMessage({ type: 'demo-ui-palette', css: paletteCss }, '*')} />
      </section>
      <div className="demo-ui-choices">
        <fieldset disabled={loading || saving}>
          <legend>配色</legend>
          <div className="demo-ui-palette-choices">
            {catalog.palettes.map(({ id, label, colors }) => <label className="demo-ui-option demo-ui-palette" key={id}>
              <input type="radio" name={`${formName}-palette`} checked={draft.paletteId === id} onChange={() => choose({ paletteId: id })} />
              <span className="demo-ui-swatch" style={{ backgroundColor: colors.accent, borderColor: colors.line }} aria-hidden="true" />
              <span>{label}</span>
            </label>)}
          </div>
        </fieldset>
        <fieldset disabled={loading || saving}>
          <legend>页面风格</legend>
          <div className="demo-ui-style-choices">
            {(['side', 'top'] as const).map((navigation) => <div key={navigation} className="demo-ui-style-group">
              <h3>{navigation === 'side' ? '左侧导航' : '顶部导航'}</h3>
              {catalog.styles.filter((style) => style.navigation === navigation).map(({ id, label, description }) => (
                <label className="demo-ui-option demo-ui-style" key={id} title={description}>
                  <input type="radio" name={`${formName}-style`} checked={draft.styleId === id}
                    aria-describedby={`${formName}-${id}`} onChange={() => choose({ styleId: id })} />
                  <span className="demo-ui-thumbnail" data-layout={id} data-navigation={navigation} aria-hidden="true">
                    <i /><b><span /><span /><span /><span /></b>
                  </span>
                  <span>{label}</span><span hidden id={`${formName}-${id}`}>{description}</span>
                </label>
              ))}
            </div>)}
          </div>
        </fieldset>
        <footer className="demo-ui-setting-footer">
          <div><strong>{savedLabel ? `当前默认　${savedLabel}` : '当前默认'}</strong><small>用于尚未生成源码的项目。</small></div>
          {saved && !stale ? <button type="button" className="button primary" onClick={() => void save()} disabled={!dirty || saving}>保存默认风格</button>
            : <button type="button" className="button secondary" onClick={() => void reload()} disabled={loading}>重新读取</button>}
        </footer>
        {error && <p className="demo-ui-setting-error" role="alert">{error}</p>}
        {notice && <p className="demo-ui-setting-notice" role="status">{notice}</p>}
      </div>
    </div>
  </section>;
}
