import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { Check, Clapperboard, Globe, MousePointer2, Play, RotateCcw, Square, Subtitles, Volume2 } from 'lucide-react';
import { ApiError, api, type PresentationPresets, type SettingsValues } from './api';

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
  const [settings, setSettings] = useState<PresentationPresets | null>(null);
  const [drafts, setDrafts] = useState<Record<number, Draft>>({});
  const [selected, setSelected] = useState(1);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [conflict, setConflict] = useState(false);
  const [saving, setSaving] = useState(false);
  const tabs = useRef<Array<HTMLButtonElement | null>>([]);

  useEffect(() => {
    let alive = true;
    void api.readPresentationPresets().then((data) => {
      if (!alive) return;
      setSettings(data);
      setSelected(data.activeId ?? 1);
    }).catch((error: Error) => { if (alive) setError(error.message); });
    return () => { alive = false; };
  }, []);

  async function reload() {
    setError('');
    try {
      setSettings(await api.readPresentationPresets());
      setConflict(false);
      setMessage('已读取最新方案，可以继续核对并保存。');
    } catch (error) { setError((error as Error).message); }
  }

  const preset = settings?.presets.find(({ id }) => id === selected);
  const draft = drafts[selected] ?? {};
  const dirty = Object.keys(draft).length > 0;
  const active = settings?.activeId === selected;
  const saved = Object.fromEntries(fields.map((field) => [field.key, preset ? readField(preset.profile, field) : '']));
  const preview = { ...saved };
  for (const field of fields) {
    const value = draft[field.key];
    if (value === undefined || value === '') continue;
    if (field.min !== undefined && (Number(value) < field.min || Number(value) > field.max!)) continue;
    if (field.min !== undefined && field.key !== 'subtitle.opacity' && !Number.isInteger(Number(value))) continue;
    preview[field.key] = value;
  }

  function change(field: Field, value: string) {
    setMessage('');
    setDrafts((current) => {
      const next = { ...current[selected] };
      if (value === saved[field.key]) delete next[field.key];
      else next[field.key] = value;
      return { ...current, [selected]: next };
    });
  }

  function select(id: number) {
    setSelected(id);
    setMessage('');
  }

  function navigate(event: KeyboardEvent<HTMLButtonElement>) {
    const next = { ArrowLeft: (selected + 2) % 4 + 1, ArrowRight: selected % 4 + 1, Home: 1, End: 4 }[event.key];
    if (!next) return;
    event.preventDefault();
    select(next);
    tabs.current[next - 1]?.focus();
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!settings || saving || conflict) return;
    const activate = (event.nativeEvent as SubmitEvent).submitter?.getAttribute('value') === 'activate';
    if (!dirty && !activate) return;
    setSaving(true);
    setMessage('');
    setError('');
    try {
      setSettings(await api.savePresentationPreset(selected, dirty ? writeFields(draft) : undefined, activate, settings.editToken));
      setDrafts((current) => ({ ...current, [selected]: {} }));
      setMessage(activate ? `方案${selected}已用于后续录制。` : `方案${selected}已保存。`);
    } catch (error) {
      setConflict(error instanceof ApiError && error.status === 409);
      setError((error as Error).message);
    } finally { setSaving(false); }
  }

  return <section className="panel presentation-settings">
    <div className="presentation-heading">
      <div className="presentation-icon"><Clapperboard size={23} aria-hidden="true" /></div>
      <div><h2>演示表现</h2><p>调整指针节奏、旁白与字幕，在录制前看效果。</p></div>
      {settings && <div className="presentation-active" data-active={settings.activeId !== null} role="status">
        <span>当前使用</span>
        <strong>{settings.activeId ? `方案${settings.activeId}` : '现有配置'}</strong>
      </div>}
    </div>
    {settings && preset &&
      <div className="presentation-tabs" role="tablist" aria-label="演示表现方案">
        {settings.presets.map(({ id }) => <button key={id} type="button" role="tab"
          ref={(node) => { tabs.current[id - 1] = node; }} tabIndex={id === selected ? 0 : -1}
          id={`presentation-tab-${id}`} aria-controls="presentation-plan" aria-selected={id === selected}
          onClick={() => select(id)} onKeyDown={navigate}>
          方案{id}
          {settings.activeId === id && <Check size={14} aria-label="使用中" />}
          {Object.keys(drafts[id] ?? {}).length > 0 && <span className="presentation-dot" aria-label="有未保存修改" />}
        </button>)}
      </div>
    }
    <div className="presentation-layout">
      <div className="presentation-column">
        <RecordingAddressSettings />
        {settings && preset ? <div id="presentation-plan" role="tabpanel" aria-labelledby={`presentation-tab-${selected}`}>
          <form className="presentation-editor" onSubmit={(event) => void save(event)}>
            <fieldset className="presentation-fields" disabled={saving}>
              {groups.map(({ label, icon: Icon, fields }) => <section className="presentation-group" key={label}>
                <h3><Icon size={17} aria-hidden="true" />{label}</h3>
                <div className="presentation-controls">
                  {fields.map((field) => <FieldControl key={field.key} field={field}
                    value={draft[field.key] ?? saved[field.key]} onChange={(value) => change(field, value)} />)}
                </div>
              </section>)}
            </fieldset>
            <div className="presentation-footer">
              <div className="presentation-actions">
                <button className="button secondary" type="submit" value="save" disabled={!dirty || saving || conflict}>保存方案</button>
                <button className="button primary" type="submit" value="activate" disabled={active || saving || conflict}>用于后续录制</button>
                {dirty && <button className="text-button" type="button" disabled={saving}
                  onClick={() => { setDrafts((current) => ({ ...current, [selected]: {} })); setMessage('已撤销未保存的修改。'); }}>撤销修改</button>}
              </div>
              {error && <p role="alert">{error}</p>}
              {conflict && <button className="text-button" type="button" onClick={() => void reload()}>读取最新方案</button>}
              <span className="presentation-message" role="status">{message}</span>
            </div>
          </form>
        </div> : <div className="handoff-body" role={error ? 'alert' : 'status'}>
          {error || '正在读取方案…'}
          {error && <button className="text-button" type="button" onClick={() => void reload()}>重新读取</button>}
        </div>}
      </div>
      {settings && preset && <PresentationPreview key={selected} values={preview} />}
    </div>
  </section>;
}

function RecordingAddressSettings() {
  const [saved, setSaved] = useState<Awaited<ReturnType<typeof api.readRecordingAddress>> | null>(null);
  const [hostname, setHostname] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  useEffect(() => {
    let alive = true;
    void api.readRecordingAddress().then((data) => {
      if (!alive) return;
      setSaved(data);
      setHostname(data.hostname ?? '');
    }).catch((reason: Error) => { if (alive) setError(reason.message); });
    return () => { alive = false; };
  }, []);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!saved || saving) return;
    setSaving(true);
    setError('');
    setNotice('');
    try {
      const data = await api.saveRecordingAddress(hostname, saved.editToken);
      setSaved(data);
      setHostname(data.hostname ?? '');
      setNotice(data.hostname ? '已保存。开始录制时会临时启用此域名。' : '已恢复默认录制地址。');
    } catch (reason) {
      if (reason instanceof ApiError && reason.status === 409) {
        try { setSaved(await api.readRecordingAddress()); }
        catch { /* 保留本次输入，显示原始保存错误。 */ }
      }
      setError(reason instanceof Error ? reason.message : '无法保存录制地址。');
    } finally { setSaving(false); }
  }

  const changed = hostname !== (saved?.hostname ?? '');
  return <form className="presentation-group recording-address-form" aria-labelledby="recording-address-title"
    onSubmit={(event) => void save(event)}>
    <h3 id="recording-address-title"><Globe size={17} aria-hidden="true" />录制展示地址</h3>
    <div className="recording-address-row">
      <label className="presentation-field" htmlFor="recording-hostname">展示域名
        <input id="recording-hostname" value={hostname} placeholder="ops-demo.test" autoComplete="off" spellCheck={false}
          maxLength={253} disabled={!saved || saving} aria-describedby="recording-hostname-hint"
          onChange={(event) => { setHostname(event.currentTarget.value); setNotice(''); setError(''); }} />
      </label>
      <button type="submit" className="button primary" disabled={!saved || !changed || saving}>{saving ? '正在保存' : '保存域名'}</button>
    </div>
    <p id="recording-hostname-hint">所有方案共用，留空使用默认地址。点击「开始录制」后，工作台临时启用此域名。若 Windows 提示授权，请确认。录制结束后自动恢复。</p>
    {error ? <p role="alert">{error}</p> : notice && <p role="status">{notice}</p>}
  </form>;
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
