import { useEffect, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { Download, Film, FileText, FolderArchive, FolderOpen, Play, SlidersHorizontal, Video } from 'lucide-react';
import { api, ApiError, artifactContentUrl } from './api';
import { demoUiPresetLabel } from '../shared/demo-ui-presets.mjs';
import type { CaptureArtifact, MediaArtifact, Project, RenderStyle, Review, Task } from './api';

type Props = {
  project: Project;
  hidden: boolean;
  busy: boolean;
  task: Task | null;
  captures: CaptureArtifact[];
  startTask: (start: () => Promise<{ taskId: string }>) => Promise<string | undefined>;
  onReviewed: () => Promise<void>;
  hasPlan: boolean;
  scriptId?: string;
  showReview: boolean;
  showDelivery: boolean;
};

const errorText = (error: unknown) => error instanceof Error ? error.message : '后期或审片请求失败。';
const reviewLabels = { comment: '评论', accepted: '通过', changes_requested: '要求修改' };

function timeLabel(timeMs: number) {
  const seconds = Math.floor(timeMs / 1000);
  return [Math.floor(seconds / 60), seconds % 60].map((number) => String(number).padStart(2, '0')).join(':') +
    '.' + String(timeMs % 1000).padStart(3, '0');
}

export function MediaPanel({
  project, hidden, busy, task, captures, startTask, onReviewed, hasPlan, scriptId, showReview, showDelivery,
}: Props) {
  const { id, currentSourceId, currentVideoId, latestRenderTaskId, updatedAt, stage } = project;
  const [artifacts, setArtifacts] = useState<MediaArtifact[]>([]);
  const [lastRender, setLastRender] = useState<Task | null>(null);
  const [captureId, setCaptureId] = useState('');
  const [loadError, setLoadError] = useState('');
  const [loading, setLoading] = useState(true);
  const renderDone = task?.kind === 'render' && task.endedAt ? task.taskId : null;
  useEffect(() => {
    if (hidden) return;
    let alive = true;
    setLoading(true);
    setLoadError('');
    void api.listArtifacts(id).then((items) => { if (alive) setArtifacts(items); })
      .catch((error) => { if (alive) setLoadError(errorText(error)); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [id, hidden, currentVideoId, updatedAt, renderDone]);
  useEffect(() => {
    if (hidden || !latestRenderTaskId) return;
    let alive = true;
    void api.getTask(latestRenderTaskId).then((latest) => { if (alive) setLastRender(latest); })
      .catch((error) => { if (alive) setLoadError(errorText(error)); });
    return () => { alive = false; };
  }, [id, hidden, latestRenderTaskId, renderDone]);

  const available = artifacts.filter(({ state }) => state === 'available');
  const current = available.find((item) => item.id === currentVideoId && item.kind === 'video');
  const bundle = current?.taskId && available.find((item) => item.taskId === current.taskId && item.metadata?.subtype === 'hyperframes_project');
  const source = available.find((item) => item.id === currentSourceId);
  const complete = captures.filter((item) => item.state === 'available' && available.some((entry) =>
    entry.id === item.metadata?.captureArtifactId && entry.metadata?.subtype === 'capture_manifest'));
  const capture = complete.find((item) => item.metadata?.captureArtifactId === captureId) ?? complete[0];
  const raw = available.find((item) => item.id === current?.metadata?.rawArtifactId && item.kind === 'capture') ?? capture;
  const script = available.find((item) => item.id === scriptId) ?? available.find((item) => item.kind === 'script');
  const priorFailure = lastRender?.taskId !== task?.taskId && lastRender?.error;
  const link = (artifactId: string) => artifactContentUrl(id, artifactId, true);
  const renderOptions = capture?.metadata?.captureArtifactId && <>
    {complete.length > 1 && <label>原片
      <select value={capture.metadata.captureArtifactId} onChange={(event) => setCaptureId(event.target.value)}>
        {complete.map((item) => <option key={item.id} value={item.metadata?.captureArtifactId}>
          {new Date(item.createdAt).toLocaleString('zh-CN')}
        </option>)}
      </select>
    </label>}
    <RenderForm key={capture.metadata.captureArtifactId} projectId={id} captureArtifactId={capture.metadata.captureArtifactId}
      busy={busy} startTask={startTask} />
  </>;
  const playerProps = { projectId: id, hidden: hidden || !showReview, busy, startTask, rawId: raw?.id, renderOptions };
  const deliveries = [
    { title: '系统源码', label: '下载系统源码', pending: '待发布', Icon: FolderArchive, artifactId: source?.id, url: source && link(source.id) },
    { title: '演示方案', label: '下载演示方案', pending: '待保存', Icon: FileText,
      artifactId: undefined, url: hasPlan ? `/api/v1/projects/${encodeURIComponent(id)}/plan?download=1` : undefined },
    { title: '执行脚本包', label: script?.id === scriptId ? '下载执行脚本包' : '下载已有执行脚本包',
      pending: '待生成', Icon: FolderArchive, artifactId: script?.id, url: script && link(script.id) },
    { title: '原始录屏', label: '下载原始录屏', pending: '完整原片待就绪', Icon: Video, artifactId: raw?.id, url: raw && link(raw.id) },
    { title: '当前成片', label: '下载当前成片', pending: '待生成', Icon: Film, artifactId: current?.id, url: current && link(current.id) },
  ];
  if (bundle) deliveries.push({ title: 'HyperFrames 工程', label: '下载 HyperFrames 工程', pending: '',
    Icon: FolderArchive, artifactId: bundle.id, url: link(bundle.id) });

  return <>
    <div id="handoff-panel-review" role="tabpanel" aria-labelledby="handoff-tab-review" hidden={!showReview}>
      {loadError && <p className="notice" role="alert">{loadError}</p>}
      {priorFailure && <p className="notice" role="alert">上次后期制作未完成。{priorFailure.message}</p>}
      {current ? <VideoReview key={current.id} video={current} stage={stage} onReviewed={onReviewed}
        canEdit={Boolean(bundle)} {...playerProps} /> : <ReviewPlayer {...playerProps}>
        <div className="review-empty">
          <Film size={32} aria-hidden="true" />
          <p>{loading ? '正在读取成片…' : currentVideoId ? '当前成片文件暂不可用。' : '待生成成片。'}</p>
        </div>
      </ReviewPlayer>}
    </div>
    <div id="handoff-panel-delivery" role="tabpanel" aria-labelledby="handoff-tab-delivery" hidden={!showDelivery}>
      {loadError && <p className="notice" role="alert">{loadError}</p>}
      <ul className="delivery-links">{deliveries.map(({ title, label, pending, artifactId, url, Icon }) => <li className="panel" key={title}>
        <Icon size={21} aria-hidden="true" />
        <strong>{title}</strong>
        {artifactId && artifactId === source?.id && project.sourceUiPreset && <small>已发布风格　{demoUiPresetLabel(project.sourceUiPreset)}</small>}
        {url ? <DeliveryActions key={url} title={title} label={label} url={url} projectId={id} artifactId={artifactId} />
          : <small>{loading ? '读取中…' : pending}</small>}
      </li>)}</ul>
    </div>
  </>;
}

function DeliveryActions({ title, label, url, projectId, artifactId }: {
  title: string; label: string; url: string; projectId: string; artifactId?: string;
}) {
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState('');

  async function openFolder() {
    setOpening(true);
    setError('');
    try { await api.openDeliveryFolder(projectId, artifactId); }
    catch (reason) { setError(errorText(reason)); }
    finally { setOpening(false); }
  }

  return <>
    <div className="handoff-actions delivery-actions">
      <a className="button secondary" href={url} aria-label={label}><Download size={16} aria-hidden="true" />下载</a>
      <button type="button" className="button secondary" disabled={opening} aria-label={`打开${title}所在文件夹`}
        onClick={() => void openFolder()}><FolderOpen size={16} aria-hidden="true" />{opening ? '正在打开…' : '打开所在文件夹'}</button>
    </div>
    {error && <small className="delivery-error" role="alert">{error}</small>}
  </>;
}

type PlayerProps = {
  projectId: string; hidden: boolean; busy: boolean; startTask: Props['startTask']; rawId?: string; renderOptions: ReactNode;
};

function ReviewPlayer({ projectId, videoId, hidden, busy, startTask, rawId, renderOptions, status, canEdit, children }: PlayerProps & {
  videoId?: string; status?: string; canEdit?: boolean; children: ReactNode;
}) {
  const [url, setUrl] = useState('');
  const [opening, setOpening] = useState(false);
  const [visible, setVisible] = useState(false);
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [utility, setUtility] = useState<'raw' | 'render' | null>(null);
  const rawPlayer = useRef<HTMLVideoElement>(null);
  const pending = useRef('');
  const locked = busy || submitting;

  useEffect(() => {
    if (hidden || utility !== 'raw') rawPlayer.current?.pause();
  }, [hidden, utility]);

  async function open() {
    if (!videoId) return;
    setOpening(true);
    setError('');
    try {
      const { url: next } = await api.openMediaStudio(projectId, videoId);
      setUrl(next);
      setVisible(true);
    } catch (reason) {
      setError(reason instanceof ApiError && reason.status === 404 && reason.message === '未找到接口。'
        ? '当前工作台进程尚未加载时间轴接口，请重启工作台后再打开。' : errorText(reason));
    } finally {
      setOpening(false);
    }
  }

  async function render() {
    if (!videoId) return;
    const requestId = pending.current || crypto.randomUUID();
    pending.current = requestId;
    setSubmitting(true);
    setError('');
    try {
      const taskId = await startTask(() => api.startRender(projectId, { requestId, videoArtifactId: videoId }));
      if (taskId) pending.current = '';
    } catch (reason) {
      setError(errorText(reason));
    } finally {
      setSubmitting(false);
    }
  }

  return <section className="panel review-player">
    <div className="review-card-head">
      <div className="handoff-card-heading">
        <h2>当前成片</h2>
        {status && <span className={`review-status ${status === '已通过' ? 'accepted' : ''}`} role="status"><i />{status}</span>}
      </div>
      <div className="handoff-actions">
        {canEdit && <button className="button secondary" type="button" disabled={opening} aria-expanded={visible}
          onClick={() => visible ? setVisible(false) : void open()}>
          <SlidersHorizontal size={16} aria-hidden="true" />
          {opening ? '正在加载时间轴…' : visible ? '收起时间轴' : '打开时间轴与字幕'}
        </button>}
        {videoId && <a className="button secondary review-download" href={artifactContentUrl(projectId, videoId, true)} aria-label="下载当前成片">
          <Download size={18} aria-hidden="true" />
        </a>}
      </div>
    </div>
    {error && <p className="notice review-editor-error" role="alert">{error}</p>}
    <div className="media-studio" hidden={!visible}>
      <div className="handoff-actions">
        <button className="button primary" type="button" disabled={locked} onClick={() => void render()}>渲染已保存的编辑</button>
        {url && !locked && <a href={url} target="_blank" rel="noreferrer">在新标签页打开</a>}
      </div>
      <p>双击时间轴上的字幕片段可打开文字属性。拖动字幕或标注的边缘可调整时长，保存后可渲染新成片。</p>
      {locked && <p role="status">项目任务进行中，工程暂时锁定。</p>}
      {url && <iframe title="HyperFrames 工程编辑器" src={url} inert={locked}
        sandbox="allow-scripts allow-forms allow-same-origin" referrerPolicy="no-referrer" allow="fullscreen" />}
    </div>
    {children}
    {(rawId || renderOptions) && <div className="review-player-foot">
      {rawId && <button type="button" className="button secondary" aria-expanded={utility === 'raw'}
        onClick={() => setUtility(utility === 'raw' ? null : 'raw')}>
        <Play size={15} aria-hidden="true" />查看原片
      </button>}
      {renderOptions && <button type="button" className="button secondary" aria-expanded={utility === 'render'}
        onClick={() => setUtility(utility === 'render' ? null : 'render')}>使用原片重新渲染</button>}
    </div>}
    {rawId && <div className="review-utility" hidden={utility !== 'raw'}>
      <video ref={rawPlayer} controls preload="none" aria-label="审片原片" src={artifactContentUrl(projectId, rawId)} />
    </div>}
    {renderOptions && <div className="review-utility" hidden={utility !== 'render'}>{renderOptions}</div>}
  </section>;
}

function VideoReview({ video, stage, onReviewed, canEdit, ...playerProps }: PlayerProps & {
  video: MediaArtifact; stage: string; onReviewed: () => Promise<void>; canEdit: boolean;
}) {
  const { projectId, busy, hidden } = playerProps;
  const player = useRef<HTMLVideoElement>(null);
  const [reviews, setReviews] = useState<Review[]>([]);
  const [comment, setComment] = useState('');
  const [position, setPosition] = useState(0);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    let alive = true;
    void api.listReviews(projectId, video.id).then((items) => { if (alive) setReviews(items); })
      .catch((reason) => { if (alive) setError(errorText(reason)); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [projectId, video.id]);
  useEffect(() => { if (hidden) player.current?.pause(); }, [hidden]);
  const decision = reviews.find((item) => item.decision !== 'comment')?.decision;
  const status = decision === 'changes_requested' ? '待修改'
    : decision === 'accepted' || stage === 'delivered' ? '已通过' : '待审片';

  function getPosition() {
    const seconds = player.current?.currentTime ?? 0;
    return Math.max(0, Math.min(Math.round(seconds * 1000), Math.floor(video.metadata?.durationMs ?? Number.MAX_SAFE_INTEGER)));
  }
  async function review(decision: Review['decision']) {
    setSaving(true);
    setError('');
    try {
      const item = await api.saveReview(projectId, { videoArtifactId: video.id, decision, comment,
        timeMs: decision === 'accepted' ? null : getPosition() });
      setReviews((prior) => [item, ...prior.filter(({ id }) => id !== item.id)]);
      setComment('');
      if (decision !== 'comment') await onReviewed();
    } catch (reason) {
      setError(errorText(reason));
    } finally {
      setSaving(false);
    }
  }

  return <div className="review-grid">
    <ReviewPlayer {...playerProps} videoId={video.id} status={status} canEdit={canEdit}>
      <div className="review-screen">
        <video ref={player} controls preload="metadata" aria-label="当前成片" src={artifactContentUrl(projectId, video.id)}
          onTimeUpdate={() => setPosition(getPosition())} />
      </div>
    </ReviewPlayer>
    <section className="panel review-comments" aria-labelledby="review-comments-title">
      <div className="review-card-head">
        <div className="handoff-card-heading">
          <h2 id="review-comments-title">审片意见</h2>
          {!loading && <small>{reviews.length} 条</small>}
        </div>
      </div>
      {reviews.length > 0 ? <ul className="review-list">{reviews.map(({ id, timeMs, decision, comment }) => <li key={id}>
        {timeMs !== null && <button className="review-time" type="button" aria-label={`跳转到 ${timeLabel(timeMs)}`} onClick={() => {
          if (player.current) player.current.currentTime = timeMs / 1000;
        }}>{timeLabel(timeMs)}</button>}
        <div>
          {decision !== 'comment' && <strong>{reviewLabels[decision]}</strong>}
          {comment && <p>{comment}</p>}
        </div>
      </li>)}</ul> : <p className="review-list-empty">{loading ? '正在读取审片意见…' : '暂无审片意见'}</p>}
      <form className="review-compose" onSubmit={(event) => { event.preventDefault(); void review('comment'); }}>
        <div className="review-compose-fields">
          <label htmlFor="video-comment">在 <span>{timeLabel(position)}</span> 添加评论</label>
          <textarea id="video-comment" maxLength={4000} rows={3} value={comment} placeholder="输入审片意见…"
            onChange={(event) => setComment(event.target.value)} />
          {error && <p role="alert">{error}</p>}
          <button type="submit" className="button secondary" disabled={saving || !comment.trim()}>添加评论</button>
        </div>
        <div className="review-decisions">
          <button type="button" className="button secondary" disabled={saving || !comment.trim()}
            onClick={() => void review('changes_requested')}>要求修改</button>
          <button type="button" className="button primary" disabled={busy || saving || status === '已通过'}
            onClick={() => void review('accepted')}>通过当前成片</button>
        </div>
      </form>
    </section>
  </div>;
}

type CaptureStyles = {
  profile: { subtitle: { position: string; sizePx: number; color: string } };
  layers: ({ id: string; type: 'box'; color: string; target: string } | { id: string; type: 'card'; position: string; text: string } |
    { id: string; type: 'desktop' | 'voice' | 'captions' })[];
};

function RenderForm({ projectId, captureArtifactId, busy, startTask }: {
  projectId: string; captureArtifactId: string; busy: boolean; startTask: Props['startTask'];
}) {
  const [styles, setStyles] = useState<CaptureStyles | null>(null);
  const [error, setError] = useState('');
  const pending = useRef<{ key: string; requestId: string } | null>(null);
  useEffect(() => {
    let alive = true;
    void fetch(artifactContentUrl(projectId, captureArtifactId)).then(async (response) => {
      if (!response.ok) throw new Error('无法读取原片对应的采集清单。');
      const { plan } = await response.json() as { plan: CaptureStyles };
      if (!plan?.profile?.subtitle || !Array.isArray(plan.layers) || plan.layers.some((layer) => !layer || typeof layer.id !== 'string')) {
        throw new Error('采集清单中的样式配置无效。');
      }
      if (alive) setStyles(plan);
    }).catch((reason) => { if (alive) setError(errorText(reason)); });
    return () => { alive = false; };
  }, [projectId, captureArtifactId]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!styles) return;
    const values = new FormData(event.currentTarget);
    const subtitle = { position: String(values.get('position')), color: String(values.get('color')), sizePx: Number(values.get('size')) };
    const layerStyles: NonNullable<RenderStyle['layerStyles']> = {};
    for (const layer of styles.layers) {
      const value = String(values.get('layer-' + layer.id) ?? '');
      if (layer.type === 'box' && value !== layer.color) layerStyles[layer.id] = { color: value };
      if (layer.type === 'card' && value !== layer.position) layerStyles[layer.id] = { position: value };
    }
    const settingsOverride = { subtitle, layerStyles };
    const key = JSON.stringify(settingsOverride);
    const requestId = pending.current?.key === key ? pending.current.requestId : crypto.randomUUID();
    pending.current = { key, requestId };
    setError('');
    try {
      const taskId = await startTask(() => api.startRender(projectId, { requestId, captureArtifactId, settingsOverride }));
      if (taskId) pending.current = null;
    } catch (reason) {
      setError(errorText(reason));
    }
  }

  const positionOptions = <><option value="lowerSafe">下方安全区</option><option value="upperSafe">上方安全区</option></>;
  return <>
    {!styles && !error && <p role="status">正在读取原片的样式配置。</p>}
    {styles && <form onSubmit={(event) => void submit(event)}>
      <div className="render-styles">
        <label>字幕位置<select name="position" defaultValue={styles.profile.subtitle.position}>{positionOptions}</select></label>
        <label>字幕字号<input name="size" type="number" min="12" max="160" required defaultValue={styles.profile.subtitle.sizePx} /></label>
        <label>字幕颜色<input name="color" type="color" defaultValue={styles.profile.subtitle.color} /></label>
        {styles.layers.map((layer) => layer.type === 'box' ? <label key={layer.id}>{layer.target} 标框颜色
          <input name={'layer-' + layer.id} type="color" defaultValue={layer.color} />
        </label> : layer.type === 'card' ? <label key={layer.id}>{layer.text} 卡片位置
          <select name={'layer-' + layer.id} defaultValue={layer.position}>{positionOptions}</select>
        </label> : null)}
      </div>
      <button type="submit" className="button secondary" disabled={busy}>渲染新成片</button>
    </form>}
    {error && <p role="alert">{error}</p>}
  </>;
}
