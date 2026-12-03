import { useEffect, useRef, useState } from 'react';
import { Check, ChevronLeft, ChevronRight, CircleCheck, Clapperboard, FileText, List, MousePointer2, Pause, Play, RotateCcw, SquarePen, UserRound } from 'lucide-react';
import type { ProjectScope, ScopeRow } from './api';
import './storyboard.css';

type Scene = NonNullable<ScopeRow['scene']>;
type Props = {
  scope: ProjectScope;
  busy: boolean;
  visible: boolean;
  onFeedback: (item: ScopeRow, text: string) => Promise<boolean>;
  onReview?: (itemId: string) => void;
};

const templates = {
  list: { label: '业务列表', icon: List },
  form: { label: '业务表单', icon: SquarePen },
  detail: { label: '业务详情', icon: FileText },
};
const phases = ['起始状态', '执行操作', '结果呈现'];
const reviewFields = [
  ['text', '需求条目'], ['system', '系统功能'], ['demonstration', '演示方式'],
  ['outcome', '预期可见结果'], ['question', '待确认问题'],
] as const;
const formatTime = (ms: number) => {
  const tenths = Math.floor(ms / 100);
  return `${Math.floor(tenths / 600)}:${String(Math.floor(tenths / 10) % 60).padStart(2, '0')}.${tenths % 10}`;
};

function BusinessScene({ scene, phase, outcome }: { scene: Scene; phase: number; outcome: string }) {
  const { label, icon: Icon } = templates[scene.template];
  const fields = scene.fields.map((field) => ({
    ...field,
    value: phase === 2 ? field.after : field.before,
    changed: phase > 0 && field.before !== field.after,
  }));
  return <div className={`story-screen story-phase-${phase}`} aria-label="本幕业务画面">
    <div className="story-appbar">
      <span><Icon size={16} aria-hidden="true" />{label}</span>
      <span><UserRound size={14} aria-hidden="true" />{scene.role}</span>
    </div>
    <div className="story-sheet">
      <h3>{scene.title}</h3>
      {scene.template === 'list' ? <div className="story-table-scroll" tabIndex={0} aria-label="业务记录">
        <table className="story-table"><thead><tr>{fields.map((field, index) =>
          <th key={index} scope="col">{field.label}</th>)}</tr></thead>
          <tbody><tr>{fields.map((field, index) =>
            <td key={index} className={field.changed ? 'story-changed' : undefined}>{field.value || '—'}</td>)}</tr></tbody>
        </table>
      </div> : <dl className={`story-fields story-${scene.template}`}>
        {fields.map((field, index) => <div key={index}>
          <dt>{field.label}</dt><dd className={field.changed ? 'story-changed' : undefined}>{field.value || '—'}</dd>
        </div>)}
      </dl>}
      <div className="story-action-row"><span className="story-action">
        {phase === 2 ? <Check size={15} /> : <MousePointer2 size={15} />}{scene.action}
      </span></div>
    </div>
    {phase === 2 && outcome && <div className="story-result"><CircleCheck size={16} />{outcome}</div>}
  </div>;
}

function ScenePlayer({ scene, outcome, paused, visible, onEnd, onPlay, onReplay, onPrevious, onNext }: {
  scene: Scene; outcome: string; paused: boolean; visible: boolean; onEnd: () => void; onPlay: (ended: boolean) => void;
  onReplay: () => void; onPrevious?: () => void; onNext?: () => void;
}) {
  const stage = useRef<HTMLDivElement>(null);
  const position = useRef(0);
  const [elapsed, setElapsed] = useState(0);
  const [inView, setInView] = useState(false);
  const [tabVisible, setTabVisible] = useState(!document.hidden);
  const duration = scene.durationMs;
  const running = !paused && visible && tabVisible && inView;
  const phase = elapsed < duration * .3 ? 0 : elapsed < duration * .66 ? 1 : 2;

  useEffect(() => {
    const observer = new IntersectionObserver(([entry]) => setInView(entry.isIntersecting));
    observer.observe(stage.current!);
    const updateVisibility = () => setTabVisible(!document.hidden);
    document.addEventListener('visibilitychange', updateVisibility);
    return () => {
      observer.disconnect();
      document.removeEventListener('visibilitychange', updateVisibility);
    };
  }, []);

  useEffect(() => {
    if (!running) return;
    const start = performance.now() - position.current;
    const timer = window.setInterval(() => {
      if (document.hidden) return;
      position.current = Math.min(duration, performance.now() - start);
      setElapsed(position.current);
      if (position.current >= duration) window.clearInterval(timer);
    }, 100);
    return () => window.clearInterval(timer);
  }, [running, duration]);

  useEffect(() => {
    if (running && elapsed >= duration) onEnd();
  }, [duration, elapsed, running, onEnd]);

  return <div className="story-player">
    <div ref={stage}><BusinessScene scene={scene} phase={phase} outcome={outcome} /></div>
    <div className="story-position">
      <span>{phases[phase]}</span><progress aria-label="本幕播放进度" max={duration} value={elapsed} />
      <small>{formatTime(elapsed)} / {formatTime(duration)}</small>
    </div>
    <div className="story-controls">
      <button type="button" className="button secondary" disabled={!onPrevious} onClick={onPrevious}><ChevronLeft size={15} />上一幕</button>
      <button type="button" className="button primary" onClick={() => onPlay(elapsed >= duration)}>
        {paused ? <Play size={15} /> : <Pause size={15} />}{paused ? '播放' : '暂停'}
      </button>
      <button type="button" className="button secondary" disabled={!onNext} onClick={onNext}>下一幕<ChevronRight size={15} /></button>
      <button type="button" className="text-button" onClick={onReplay}><RotateCcw size={15} />重播本幕</button>
    </div>
  </div>;
}

export function StoryboardPanel({ scope, busy, visible, onFeedback, onReview }: Props) {
  const rows = scope.items.filter((row): row is ScopeRow & { id: string } => Boolean(row.id) && !row.excluded);
  const first = Math.max(0, rows.findIndex((item) => item.scene));
  const [player, setPlayer] = useState<{ id?: string; single: boolean; paused: boolean; run: number }>({
    single: false, paused: false, run: 0,
  });
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [sending, setSending] = useState('');
  const [failed, setFailed] = useState('');
  const [submitted, setSubmitted] = useState<ScopeRow | null>(null);
  const [review, setReview] = useState<{ id: string; token?: string; fields: Array<{ label: string; value: string }> } | null>(null);
  const chapters = useRef<HTMLElement>(null);
  const selected = rows.findIndex((row) => row.id === player.id);
  const index = selected < 0 ? first : selected;
  const row = rows[index];
  const id = row?.id;
  const scene = row?.scene;
  const feedback = id ? drafts[id] ?? '' : '';
  const updated = review && review.id === id && review.token === row?.sceneToken ? review.fields : [];
  const revisedRow = submitted ? rows.find((item) => item.id === submitted.id) : undefined;

  useEffect(() => {
    if (!submitted || submitted === revisedRow) return;
    if (revisedRow) {
      const fields = reviewFields.flatMap(([field, label]) =>
        revisedRow[field] === submitted[field] ? [] : [{ label, value: revisedRow[field] }]);
      setReview({ id: revisedRow.id, token: revisedRow.sceneToken, fields });
    }
    setSubmitted(null);
  }, [revisedRow, submitted]);

  useEffect(() => {
    const list = chapters.current;
    const active = list?.querySelector<HTMLElement>('[aria-current]');
    if (!visible || !list || !active) return;
    const bounds = list.getBoundingClientRect();
    const item = active.getBoundingClientRect();
    if (item.right > bounds.right) list.scrollLeft += item.right - bounds.right + 8;
    else if (item.left < bounds.left) list.scrollLeft -= bounds.left - item.left + 8;
  }, [id, visible]);

  function select(next: number) {
    setPlayer({ id: rows[next].id, single: false, paused: false, run: player.run + 1 });
  }

  async function submit() {
    if (!row || busy || sending) return;
    const text = feedback.trim() || (!scene ? '根据关联需求生成本幕样片。' : '');
    if (!text) return;
    setSending(row.id);
    setFailed('');
    setSubmitted(null);
    setReview(null);
    setPlayer((current) => ({ ...current, id: row.id, paused: true }));
    try {
      if (await onFeedback(row, text)) {
        setDrafts((current) => ({ ...current, [row.id]: '' }));
        setSubmitted(row);
        setPlayer((current) => current.id === row.id ? { ...current, single: true, paused: false, run: current.run + 1 } : current);
      } else setFailed(row.id);
    } catch {
      setFailed(row.id);
    } finally {
      setSending('');
    }
  }

  const earlier = index > 0 ? () => select(index - 1) : undefined;
  const later = index < rows.length - 1 ? () => select(index + 1) : undefined;
  const nextPlayable = rows.findIndex((item, i) => i > index && item.scene);
  return <section className="panel storyboard" hidden={!visible} aria-label="需求样片">
    <div className="panel-head"><h2><Clapperboard size={19} />需求样片</h2><small>共 {rows.length} 幕</small></div>
    {!row ? <p className="story-empty">需求分析完成后，这里可按条目播放样片。</p> : <>
      <nav ref={chapters} className="story-chapters" aria-label="样片分幕">
        {rows.map((item, i) => <button type="button" key={item.id} aria-current={id === item.id ? 'step' : undefined}
          onClick={() => select(i)}><span>{String(i + 1).padStart(2, '0')}</span>
          <strong>{item.scene?.title || item.text}</strong>{!item.scene && <small>待生成</small>}</button>)}
      </nav>
      {scene ? <ScenePlayer key={`${id}-${row.sceneToken ?? JSON.stringify(scene)}-${player.run}`}
        scene={scene} outcome={row.outcome} visible={visible} paused={player.paused} onPrevious={earlier} onNext={later}
        onEnd={() => {
          if (!player.single && nextPlayable >= 0) select(nextPlayable);
          else setPlayer((current) => ({ ...current, paused: true }));
        }}
        onPlay={(ended) => {
          if (ended) select(nextPlayable >= 0 ? nextPlayable : first);
          else setPlayer((current) => ({ ...current, paused: !current.paused }));
        }}
        onReplay={() => setPlayer((current) => ({ ...current, single: true, paused: false, run: current.run + 1 }))} />
      : <div className="story-player">
          <div className="story-missing"><Clapperboard size={28} /><strong>本幕样片待生成</strong></div>
          <div className="story-controls">
            <button type="button" className="button secondary" disabled={!earlier} onClick={earlier}><ChevronLeft size={15} />上一幕</button>
            <button type="button" className="button secondary" disabled={!later} onClick={later}>下一幕<ChevronRight size={15} /></button>
          </div>
        </div>}
      <div className="story-context">
        <dl><dt>关联需求</dt><dd>{row.text}</dd>
          {scene?.assumption && <><dt>当前假设</dt><dd>{scene.assumption}</dd></>}
        </dl>
        {updated.length > 0 && <div className="story-review">
          <details open><summary>本次修改更新了 {updated.length} 项需求内容</summary>
            <dl>{updated.map(({ label, value }) => <div key={label}><dt>{label}</dt>
              <dd>{value || '已清空'}</dd></div>)}</dl>
          </details>
          {onReview ? <button type="button" className="text-button" onClick={() => onReview(row.id)}>回到确认范围核对</button>
          : <span>请回到确认范围核对。</span>}
        </div>}
        <form onSubmit={(event) => { event.preventDefault(); void submit(); }}>
          <label>本幕修改意见<textarea rows={2} maxLength={2000} value={feedback} readOnly={sending === row.id}
            placeholder="写下需要调整的角色、操作或结果"
            onFocus={() => setPlayer((current) => ({ ...current, paused: true }))}
            onChange={(event) => setDrafts((current) => ({ ...current, [row.id]: event.target.value }))} /></label>
          <div className="story-submit">
            {failed === row.id && <span role="alert">本幕未更新，可重新提交。</span>}
            <button type="submit" className="button secondary" disabled={busy || Boolean(sending) || Boolean(scene && !feedback.trim())}>
              {sending === row.id ? '正在生成本幕…' : scene ? '按意见修改本幕' : '生成本幕'}
            </button>
          </div>
        </form>
      </div>
    </>}
  </section>;
}
