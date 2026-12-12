import { useEffect, useRef, useState, type FormEvent } from 'react';
import { AppWindow, Check, MousePointer2, Play, RotateCcw, Square, Subtitles, Volume2 } from 'lucide-react';
import { ApiError, api, recordingBrowserNames, type PresentationEditorSettings, type RecordingBrowser, type SettingsValues } from './api';

type Field = {
  key: string;
  label: string;
  options?: ReadonlyArray<readonly [string, string]>;
  min?: number;
  max?: number;
  unit?: string;
  color?: boolean;
};
type Draft = Record<string, string>;

const voices = [
  ['zh-CN-XiaoxiaoNeural', '晓晓 · 女声'], ['zh-CN-XiaoyiNeural', '晓伊 · 女声'],
  ['zh-CN-YunxiNeural', '云希 · 男声'], ['zh-CN-YunjianNeural', '云健 · 男声'],
  ['zh-CN-YunyangNeural', '云扬 · 男声'], ['zh-CN-YunxiaNeural', '云夏 · 男声'],
] as const;

const groups: Array<{ label: string; icon: typeof MousePointer2; fields: Field[] }> = [
  { label: '鼠标与画面', icon: MousePointer2, fields: [
    { key: 'moveMs', label: '指针移动', min: 100, max: 10000, unit: 'ms' },
    { key: 'preClickMs', label: '点击前停留', min: 50, max: 10000, unit: 'ms' },
    { key: 'output.fps', label: '输出帧率', options: [['15', '15 帧/秒'], ['24', '24 帧/秒'], ['25', '25 帧/秒'], ['30', '30 帧/秒']] },
  ] },
  { label: '普通话旁白', icon: Volume2, fields: [
    { key: 'tts.voice', label: '普通话音色', options: voices },
  ] },
  { label: '字幕样式', icon: Subtitles, fields: [
    { key: 'subtitle.font', label: '字幕字体', options: [
      ['Microsoft YaHei', '微软雅黑'], ['Microsoft YaHei UI', '微软雅黑 UI'],
      ['SimHei', '黑体'], ['SimSun', '宋体'], ['KaiTi', '楷体'], ['DengXian', '等线'],
    ] },
    { key: 'subtitle.sizePx', label: '字幕字号', min: 12, max: 160, unit: 'px' },
    { key: 'subtitle.position', label: '字幕位置', options: [['lowerSafe', '下方安全区'], ['upperSafe', '上方安全区']] },
    { key: 'subtitle.opacity', label: '背景不透明度', min: 0, max: 100, unit: '%' },
    { key: 'subtitle.color', label: '字幕颜色', color: true },
    { key: 'subtitle.background', label: '字幕背景色', color: true },
  ] },
];
const fields = groups.flatMap((group) => group.fields);
const colors = [
  ['#FFFFFF', '白色'], ['#111111', '近黑'], ['#152240', '深蓝'], ['#164A42', '墨绿'], ['#FFF2B8', '浅黄'],
];

function readField(profile: SettingsValues, { key }: Field) {
  const [group, leaf] = key.split('.');
  const value = profile[group];
  const current = typeof value === 'object' && value !== null ? value[leaf] : value;
  if (key === 'subtitle.opacity') return String(Math.round(Number(current) * 10000) / 100);
  return String(current);
}

function writeFields(draft: Draft): SettingsValues {
  const values: SettingsValues = {};
  for (const { key, min } of fields) {
    const raw = draft[key];
    if (raw === undefined) continue;
    const [group, leaf] = key.split('.');
    const value = key === 'subtitle.opacity' ? Number(raw) / 100
      : min !== undefined || key === 'output.fps' ? Number(raw) : raw;
    if (leaf) values[group] = { ...values[group] as object, [leaf]: value };
    else values[group] = value;
  }
  return values;
}

export function PresentationSettings() {
  const [settings, setSettings] = useState<PresentationEditorSettings | null>(null);
  const [draft, setDraft] = useState<Draft>({});
  const [message, setMessage] = useState('');
  const [error, setError] = useState<{ message: string; field?: string } | null>(null);
  const [conflict, setConflict] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let alive = true;
    void api.readPresentationEditor().then((data) => {
      if (alive) setSettings(data);
    }).catch((reason: Error) => { if (alive) setError({ message: reason.message }); });
    return () => { alive = false; };
  }, []);

  async function reload() {
    setError(null);
    try {
      setSettings(await api.readPresentationEditor());
      setConflict(false);
      setMessage('');
    } catch (reason) { setError({ message: (reason as Error).message }); }
  }

  const saved: Draft = {
    ...Object.fromEntries(fields.map((field) => [field.key, settings ? readField(settings.profile, field) : ''])),
    hostname: settings?.hostname ?? '',
    browser: settings?.browser ?? 'edge',
    executablePath: settings?.executablePath ?? '',
  };
  const changes = Object.fromEntries(Object.entries(draft).filter(([key, value]) => value !== saved[key]));
  const dirty = Object.keys(changes).length > 0;
  const current = { ...saved, ...changes };
  const preview = { ...saved };
  for (const field of fields) {
    const value = changes[field.key];
    if (value === undefined || value === '') continue;
    if (field.min !== undefined && (Number(value) < field.min || Number(value) > field.max!)) continue;
    if (field.min !== undefined && field.key !== 'subtitle.opacity' && !Number.isInteger(Number(value))) continue;
    preview[field.key] = value;
  }

  function change(values: Draft) {
    setMessage('');
    if (!conflict) setError(null);
    setDraft((previous) => {
      const next = { ...previous };
      for (const [key, value] of Object.entries(values)) {
        if (value === saved[key]) delete next[key];
        else next[key] = value;
      }
      return next;
    });
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!settings || !dirty || saving || conflict) return;
    setSaving(true);
    setMessage('');
    setError(null);
    const values = writeFields(changes);
    try {
      setSettings(await api.savePresentationEditor({
        ...(Object.keys(values).length ? { values } : {}),
        ...('hostname' in changes ? { hostname: current.hostname } : {}),
        ...('browser' in changes || 'executablePath' in changes ? {
          recordingBrowser: { browser: current.browser as RecordingBrowser, executablePath: current.executablePath },
        } : {}),
      }, settings.editToken));
      setDraft({});
      setMessage('设置已保存，将用于后续录制。');
    } catch (reason) {
      setConflict(reason instanceof ApiError && reason.status === 409);
      setError({ message: (reason as Error).message, field: reason instanceof ApiError ? reason.field : undefined });
    } finally { setSaving(false); }
  }

  if (!settings) return <section className="panel presentation-settings">
    <div className="handoff-body" role={error ? 'alert' : 'status'}>
      {error?.message || '正在读取设置…'}
      {error && <button className="text-button" type="button" onClick={() => void reload()}>重新读取</button>}
    </div>
  </section>;

  return <section className="panel presentation-settings">
    <form className="presentation-layout" aria-label="演示表现设置" onSubmit={(event) => void save(event)}>
      <fieldset className="presentation-fields" aria-label="编辑设置" disabled={saving}>
        {groups.map(({ label, icon: Icon, fields }) => <section className="presentation-group" key={label}>
          <h3><Icon size={17} aria-hidden="true" />{label}</h3>
          <div className="presentation-controls">
            {fields.map((field) => <FieldControl key={field.key} field={field}
              value={current[field.key]} onChange={(value) => change({ [field.key]: value })} />)}
          </div>
        </section>)}
        <section className="presentation-group">
          <h3><AppWindow size={17} aria-hidden="true" />录制环境</h3>
          <div className="presentation-controls recording-environment-controls">
            <label className="presentation-field">
              <span id="recording-browser-choice-label">录制浏览器</span>
              <select aria-labelledby="recording-browser-choice-label" value={current.browser}
                onChange={(event) => {
                  const browser = event.currentTarget.value;
                  change({ browser, executablePath: browser === saved.browser ? saved.executablePath : '' });
                }}>
                {Object.entries(recordingBrowserNames).map(([id, name]) => <option key={id} value={id}>{name}</option>)}
              </select>
            </label>
            <label className="presentation-field">
              <span>浏览器程序路径</span>
              <input type="text" value={current.executablePath} placeholder="留空自动查找" autoComplete="off" spellCheck={false}
                maxLength={1024} aria-invalid={error?.field === 'executablePath' || undefined}
                aria-describedby={error?.field === 'executablePath' ? 'presentation-save-error' : undefined}
                onChange={(event) => change({ executablePath: event.currentTarget.value })} />
            </label>
            <label className="presentation-field">
              <span>录制展示域名</span>
              <input type="text" value={current.hostname} placeholder="留空使用默认地址" autoComplete="off" spellCheck={false}
                maxLength={253} aria-invalid={error?.field === 'hostname' || undefined}
                aria-describedby={error?.field === 'hostname' ? 'recording-hostname-hint presentation-save-error' : 'recording-hostname-hint'}
                onChange={(event) => change({ hostname: event.currentTarget.value })} />
            </label>
          </div>
          <p className="presentation-hint" id="recording-hostname-hint">开始录制时打开所选浏览器。自定义域名仅在录制期间启用，如 Windows 提示授权，请确认。</p>
        </section>
      </fieldset>
      <PresentationPreview values={preview} />
      <div className="presentation-footer">
        <div>
          {error && <p role="alert" id="presentation-save-error">{error.message}</p>}
          {conflict && <button className="text-button" type="button" onClick={() => void reload()}>读取最新设置</button>}
          <span className="presentation-message" role="status">{message || (dirty && !error ? '有未保存的修改' : '')}</span>
        </div>
        <div className="presentation-actions">
          {dirty && <button className="button secondary" type="button" disabled={saving}
            onClick={() => { setDraft({}); if (!conflict) setError(null); setMessage('已撤销未保存的修改。'); }}>撤销修改</button>}
          <button className="button primary" type="submit" disabled={!dirty || saving || conflict}>
            {saving ? '正在保存…' : '保存设置'}
          </button>
        </div>
      </div>
    </form>
  </section>;
}

function FieldControl({ field, value, onChange }: { field: Field; value: string; onChange: (value: string) => void }) {
  const { label, options, min, max, unit, key, color } = field;
  if (color) return <div className="presentation-field">
    <span>{label}</span>
    <div className="presentation-color">
      <input type="color" aria-label={`自选${label}`} value={value} onChange={(event) => onChange(event.currentTarget.value.toUpperCase())} />
      <span>{value}</span>
    </div>
    <div className="presentation-swatches" role="group" aria-label={`${label}常用色`}>
      {colors.map(([hex, name]) => <button type="button" key={hex} title={name}
        aria-label={`${label} · ${name}`} aria-pressed={value.toUpperCase() === hex}
        style={{ backgroundColor: hex }} onClick={() => onChange(hex)} />)}
    </div>
  </div>;

  return <label className={`presentation-field ${key === 'tts.voice' ? 'presentation-wide' : ''}`}>
    <span>{label}</span>
    {options ? <select value={value} onChange={(event) => onChange(event.currentTarget.value)}>
      {!options.some(([option]) => option === value) && <option value={value}>{value}</option>}
      {options.map(([option, text]) => <option key={option} value={option}>{text}</option>)}
    </select> : <span className="presentation-number">
      <input type="number" value={value} min={min} max={max} step={key === 'subtitle.opacity' ? 0.01 : 1}
        required onChange={(event) => onChange(event.currentTarget.value)} />
      <span aria-hidden="true">{unit}</span>
    </span>}
  </label>;
}

function PresentationPreview({ values }: { values: Draft }) {
  const scene = useRef<HTMLDivElement>(null);
  const cursor = useRef<HTMLSpanElement>(null);
  const progress = useRef<HTMLSpanElement>(null);
  const [replay, setReplay] = useState(0);
  const moveMs = Number(values.moveMs);
  const holdMs = Number(values.preClickMs);
  const fps = Number(values['output.fps']);
  const voice = values['tts.voice'];

  useEffect(() => {
    const frame = scene.current;
    if (!frame || !cursor.current || !progress.current) return;
    const targets = Array.from(frame.querySelectorAll<HTMLElement>('.presentation-target'));
    const resultMs = 650;
    const actionMs = moveMs + holdMs + resultMs;
    const duration = actionMs * targets.length;
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (reduced && replay === 0) return;
    let animations: Animation[] = [];
    const offset = (ms: number) => ms / duration;
    function play() {
      if (!frame || !cursor.current || !progress.current) return;
      animations.forEach((animation) => animation.cancel());
      animations = [];
      let startX = frame.clientWidth * 0.14;
      let startY = frame.clientHeight * 0.38;
      const frames = Math.max(1, Math.round(moveMs * fps / 1000));
      const motion: Keyframe[] = [];
      targets.forEach((button, action) => {
        const start = action * actionMs;
        const endX = button.offsetLeft + button.offsetWidth * 0.63;
        const endY = button.offsetTop + button.offsetHeight * 0.45;
        for (let index = 0; index <= frames; index++) {
          const ratio = index / frames;
          const smooth = ratio * ratio * (3 - 2 * ratio);
          motion.push({
            transform: `translate(${startX + (endX - startX) * smooth}px, ${startY + (endY - startY) * smooth}px)`,
            offset: offset(start + ratio * moveMs),
            easing: 'steps(1, end)',
          });
        }
        startX = endX;
        startY = endY;
        const arrived = start + moveMs;
        const click = arrived + holdMs;
        const meter = button.querySelector<HTMLElement>('.presentation-hold-fill')!;
        const check = button.querySelector<HTMLElement>('.presentation-click-check')!;
        animations.push(
          meter.animate([{ transform: 'scaleX(0)' }, { transform: 'scaleX(1)' }],
            { delay: arrived, duration: holdMs, fill: 'forwards' }),
          button.animate([
            { backgroundColor: 'var(--accent-hover)', transform: 'scale(0.95)' },
            { backgroundColor: 'var(--success)', transform: 'scale(1)' },
          ], { delay: click, duration: 180, fill: 'forwards' }),
          check.animate([{ opacity: 1 } , { opacity: 1 }], { delay: click, duration: 1, fill: 'forwards' }),
        );
      });
      motion.push({ transform: motion.at(-1)!.transform, offset: 1 });
      animations.push(
        cursor.current.animate(motion, { duration, fill: 'forwards' }),
        progress.current.animate([{ transform: 'scaleX(0)' }, { transform: 'scaleX(1)' }],
          { duration, fill: 'forwards' }),
      );
    }
    const observer = new ResizeObserver(play);
    observer.observe(frame);
    return () => { observer.disconnect(); animations.forEach((animation) => animation.cancel()); };
  }, [moveMs, holdMs, fps, replay]);

  const background = values['subtitle.background'].slice(1).match(/../g)?.map((item) => parseInt(item, 16)).join(',');
  return <aside className="presentation-preview" aria-label="实时预览">
    <header><h3>实时预览</h3>
      <div className="presentation-preview-actions">
        <button className="button secondary" type="button" onClick={() => setReplay((value) => value + 1)}>
          <RotateCcw size={15} aria-hidden="true" />重播指针
        </button>
        <SpeechSample key={voice} voice={voice} />
      </div>
    </header>
    <div className="presentation-scene" ref={scene}>
      <div className="presentation-scene-bar" aria-hidden="true"><i /><i /><i /><span>演示画面</span></div>
      <div className="presentation-scene-copy" aria-hidden="true">
        <strong>演示记录</strong><span>观察两次点击前的停留进度</span>
      </div>
      {['查看详情', '返回列表'].map((label, index) => <span key={label} className="presentation-target" data-step={index + 1} aria-hidden="true">
        <span>{label}</span>
        <span className="presentation-click-check"><Check size={12} /></span>
        <span className="presentation-hold"><span className="presentation-hold-fill" /></span>
      </span>)}
      <span ref={cursor} className="presentation-pointer" aria-hidden="true"><MousePointer2 size={22} fill="#fff" strokeWidth={2} /></span>
      <div className="presentation-caption" data-position={values['subtitle.position']}>
        <span style={{ color: values['subtitle.color'], backgroundColor: `rgba(${background},${Number(values['subtitle.opacity']) / 100})`,
          fontFamily: `${JSON.stringify(values['subtitle.font'])}, sans-serif`,
          fontSize: `${Number(values['subtitle.sizePx']) / 19.2}cqw` }}>先查看详情，再返回列表。</span>
      </div>
    </div>
    <div className="presentation-progress" aria-hidden="true"><span ref={progress} /></div>
    <div className="presentation-metrics"><span>移动 <b>{moveMs} ms</b></span><span>停留 <b>{holdMs} ms</b></span><span>{fps} 帧/秒</span></div>
  </aside>;
}

function SpeechSample({ voice }: { voice: string }) {
  const [playing, setPlaying] = useState(false);
  const [error, setError] = useState('');
  const audio = useRef<HTMLAudioElement>(null);
  const available = voices.some(([id]) => id === voice);
  useEffect(() => {
    const player = audio.current;
    return () => player?.pause();
  }, []);

  async function listen() {
    const player = audio.current;
    if (!player) return;
    setError('');
    if (!player.paused) {
      player.pause();
      player.currentTime = 0;
      return;
    }
    await player.play().catch((reason: Error) => {
      if (reason.name !== 'AbortError') setError('试听音频播放失败，请重试。');
    });
  }

  return <>
    <button className="button secondary" type="button" disabled={!available} onClick={() => void listen()}>
      {playing ? <Square size={15} aria-hidden="true" /> : <Play size={15} aria-hidden="true" />}
      {playing ? '停止试听' : '试听当前音色'}
    </button>
    {available && <audio hidden ref={audio} src={`/voice-samples/${voice}.mp3`} preload="none"
      onPlay={() => setPlaying(true)} onPause={() => setPlaying(false)} onEnded={() => setPlaying(false)} />}
    {!available && <small className="presentation-audio-message">此音色暂无本地试听。</small>}
    {error && <small className="presentation-audio-message" role="alert">{error}</small>}
  </>;
}
