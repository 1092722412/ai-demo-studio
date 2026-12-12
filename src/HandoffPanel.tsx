import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode, RefObject } from 'react';
import { api, ApiError, artifactContentUrl, isTaskActive, recordingBrowserNames } from './api';
import type { CaptureArtifact, OperationPlan, Plan, PlanDraft, Playback, Project, RecordingBrowser, ScriptArtifact, Settings, Task } from './api';
import { MediaPanel } from './MediaPanel';
import { OperationPlanPanel } from './OperationPlanPanel';
import { operationRows } from './operation-plan-editor';

const taskNames = { plan: '操作方案', script: '演示脚本', record: '录制', render: '后期制作' };
export type HandoffTab = 'production' | 'review';
export function handoffTaskName(task: Task | null) {
  if (task?.purpose === 'plan') return 'plan';
  if (task?.kind === 'script') return 'script';
  if (task?.kind === 'record') return 'record';
  if (task?.kind === 'render') return 'render';
  return null;
}

function object(value: unknown): PlanDraft | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as PlanDraft : null;
}

function text(value: unknown) {
  return typeof value === 'string' ? value : '';
}

function errorMessage(reason: unknown) {
  return reason instanceof Error ? reason.message : '录制准备请求失败。';
}

type Props = {
  project: Project;
  hidden: boolean;
  tab: HandoffTab;
  onTabChange: (tab: HandoffTab) => void;
  deliveryDrawer: RefObject<HTMLDialogElement | null>;
  deliveryOpen: boolean;
  onDeliveryClose: () => void;
  busy: boolean;
  task: Task | null;
  taskProgress?: string;
  taskError: string;
  taskControls: ReactNode;
  operationPlan: OperationPlan | null;
  onOperationPlan: (snapshot: OperationPlan) => void;
  onReloadOperationPlan: () => void;
  startTask: (start: () => Promise<{ taskId: string }>) => Promise<string | undefined>;
  onReviewed: () => Promise<void>;
  scopeJump: { id: string } | null;
  scopeTitle?: string;
  onReturnScope: () => void;
  onPlayback: (value: Playback | null) => void;
  reviewSeek: Playback | null;
};

export function HandoffPanel({
  project, hidden, tab, onTabChange: setTab, deliveryDrawer, deliveryOpen, onDeliveryClose, busy, task, taskProgress, taskError, taskControls, startTask, onReviewed,
  operationPlan, onOperationPlan, onReloadOperationPlan, scopeJump, scopeTitle, onReturnScope, onPlayback, reviewSeek,
}: Props) {
  const { id, currentSourceId, currentVideoId, updatedAt } = project;
  const [plan, setPlan] = useState<Plan | null>(null);
  const [scripts, setScripts] = useState<ScriptArtifact[]>([]);
  const [captures, setCaptures] = useState<CaptureArtifact[]>([]);
  const [effective, setEffective] = useState<Settings['effective'] | null>(null);
  const [recordingBrowser, setRecordingBrowser] = useState<RecordingBrowser | null>(null);
  const [latestRecording, setLatestRecording] = useState<Task | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [loading, setLoading] = useState(true);
  const [readError, setReadError] = useState('');
  const [actionError, setActionError] = useState<{ message: string; field?: string } | null>(null);
  const [operationDirty, setOperationDirty] = useState(false);
  const [results, setResults] = useState<Partial<Record<'script' | 'record', Task>>>({});
  const [operationEditing, setOperationEditing] = useState(false);
  const [stepJump, setStepJump] = useState<{ id: string } | null>(null);
  const [videoArrival, setVideoArrival] = useState({ id: currentVideoId, unread: false });
  const [stayedInProduction, setStayedInProduction] = useState(false);
  const [startingMedia, setStartingMedia] = useState(false);
  const workspace = useRef<HTMLElement>(null);
  const previousTab = useRef(tab);
  const recordPanel = useRef<HTMLDivElement>(null);
  const readVersion = useRef(0);
  const recordingRequest = useRef<{ requestId: string; planToken: string; scriptArtifactId: string } | null>(null);
  const taskKind = handoffTaskName(task);
  const scriptCompleted = taskKind === 'script' && task?.state === 'succeeded' ? task.taskId : undefined;
  const recordingCompleted = taskKind === 'record' && task?.endedAt ? task.taskId : undefined;
  const pending = busy;
  const operationDraft = operationPlan?.draft;
  const legacyDraft = plan?.draft && Object.keys(plan.draft).length ? plan.draft : plan?.proposal ?? null;
  const active = isTaskActive(task?.state);
  const recording = taskKind === 'record' && active;
  const rendering = taskKind === 'render' && active;
  const finishedRenderId = taskKind === 'render' && task?.state === 'succeeded' ? object(task.result)?.videoArtifactId : undefined;
  const awaitingVideo = startingMedia || recording || rendering || Boolean(finishedRenderId && finishedRenderId !== currentVideoId)
    || Boolean(taskKind === 'record' && task?.state === 'succeeded' && object(task.result)?.renderTaskId);

  useLayoutEffect(() => {
    if (tab !== previousTab.current && tab === 'production' && awaitingVideo) setStayedInProduction(true);
    previousTab.current = tab;
    if (videoArrival.id === currentVideoId) {
      if (tab === 'review' && videoArrival.unread) setVideoArrival({ id: currentVideoId, unread: false });
      return;
    }
    const unread = Boolean(currentVideoId && (hidden || (tab === 'production' && (operationDirty || operationEditing || stayedInProduction))));
    setVideoArrival({ id: currentVideoId, unread });
    setStayedInProduction(false);
    if (currentVideoId && !unread) setTab('review');
  }, [awaitingVideo, currentVideoId, hidden, operationDirty, operationEditing, setTab, stayedInProduction, tab, videoArrival]);
  const showReview = tab === 'review';

  const openScopePlan = useEffectEvent(() => {
    if (awaitingVideo) setStayedInProduction(true);
    selectTab('production');
  });
  useEffect(() => {
    if (!scopeJump) return;
    openScopePlan();
    const frame = requestAnimationFrame(() => document.getElementById('operation-plan-heading')?.scrollIntoView({ block: 'start' }));
    return () => cancelAnimationFrame(frame);
  }, [scopeJump]);

  useEffect(() => {
    if (!reviewSeek) return;
    setTab('review');
    setVideoArrival((previous) => previous.unread ? { ...previous, unread: false } : previous);
  }, [reviewSeek]);

  useLayoutEffect(() => {
    if (showReview && workspace.current) workspace.current.scrollTop = 0;
  }, [currentVideoId, showReview]);

  // 页面按项目挂载，返回工作区时重新核对服务端版本。
  useEffect(() => {
    if (hidden) return;
    const version = ++readVersion.current;
    setLoading(true);
    setReadError('');
    void Promise.all([api.getPlan(id), api.listScripts(id), api.readSettings(id), api.listCaptures(id), api.readRecordingBrowser()])
      .then(([current, artifacts, settings, raw, browserSettings]) => {
        if (version !== readVersion.current) return;
        setPlan(current);
        setScripts(artifacts);
        setEffective(settings.effective);
        setRecordingBrowser(browserSettings.browser);
        setCaptures(raw);
      }).catch((reason) => {
        if (version === readVersion.current) setReadError(errorMessage(reason));
      }).finally(() => {
        if (version === readVersion.current) setLoading(false);
      });
    return () => { readVersion.current++; };
  }, [id, hidden, updatedAt, currentSourceId, scriptCompleted, recordingCompleted, refresh]);

  useEffect(() => {
    if (hidden || !project.latestRecordingTaskId || taskKind === 'record') return;
    let alive = true;
    void api.getTask(project.latestRecordingTaskId).then((latest) => {
      if (alive && latest.projectId === id && latest.kind === 'record') setLatestRecording(latest);
    }).catch(() => {});
    return () => { alive = false; };
  }, [hidden, id, project.latestRecordingTaskId, taskKind]);

  useEffect(() => {
    if (task && (taskKind === 'script' || taskKind === 'record') && task.projectId === id && task.endedAt) {
      setResults((current) => ({ ...current, [taskKind]: task }));
    }
  }, [task, taskKind, id]);

  const latestScript = results.script;
  const scriptsReady = !loading && !readError && plan?.state === 'ready';
  const isStale = (artifact: ScriptArtifact) => operationDirty || artifact.stale || plan?.state !== 'ready'
    || !currentSourceId || plan.sourceArtifactId !== currentSourceId
    || artifact.metadata?.planToken !== plan.editToken || artifact.metadata?.sourceArtifactId !== plan.sourceArtifactId
    || Boolean(operationDraft && (operationDraft.sourceId !== currentSourceId || artifact.metadata?.operationPlanToken !== operationDraft.editToken));
  const currentScript = scriptsReady ? scripts.find((artifact) => artifact.state === 'available' && !isStale(artifact)) : undefined;
  const voice = text(object(effective?.tts)?.voice);
  const pastRecordingError = taskKind !== 'record' ? (results.record ?? latestRecording)?.error : undefined;
  const strategy = text(object(plan?.draft.data)?.resetStrategy);
  const planSteps = operationRows((operationDraft?.body ?? legacyDraft)?.steps);
  const canRecord = Boolean(currentScript && effective && !operationDirty && plan && !plan.issues.length);
  const recordedCaptures = captures.filter(({ state }) => state === 'available' || state === 'partial');

  useEffect(() => {
    if (hidden || showReview) recordPanel.current?.querySelectorAll('video').forEach((video) => video.pause());
  }, [hidden, showReview]);

  function selectTab(next: HandoffTab) {
    if (next === 'production' && next !== tab && awaitingVideo) setStayedInProduction(true);
    if (next === 'review') setVideoArrival((previous) => previous.unread ? { ...previous, unread: false } : previous);
    else onPlayback(null);
    setTab(next);
    if (next !== tab && workspace.current) {
      workspace.current.scrollTop = 0;
      if (workspace.current.getBoundingClientRect().top < 0) workspace.current.scrollIntoView({ block: 'start' });
    }
  }

  function openPlanStep(stepId: string) {
    selectTab('production');
    setStepJump({ id: stepId });
  }

  function focusTab(next: HandoffTab) {
    selectTab(next);
    document.getElementById(`handoff-tab-${next}`)?.focus();
  }

  function reload() {
    readVersion.current++;
    setLoading(true);
    setRefresh((current) => current + 1);
    onReloadOperationPlan();
  }

  function showFailure(reason: unknown) {
    setActionError({ message: errorMessage(reason), field: reason instanceof ApiError ? reason.field : undefined });
  }

  async function startMedia(request: () => Promise<{ taskId: string }>) {
    setStayedInProduction(false);
    setStartingMedia(true);
    try { return await startTask(request); } finally { setStartingMedia(false); }
  }

  async function record() {
    if (pending || !canRecord || !plan || !currentScript) return;
    setActionError(null);
    const previous = recordingRequest.current;
    const request = previous?.planToken === plan.editToken && previous.scriptArtifactId === currentScript.id ? previous
      : { requestId: crypto.randomUUID(), planToken: plan.editToken, scriptArtifactId: currentScript.id };
    recordingRequest.current = request;
    try {
      const taskId = await startMedia(() => api.startRecording(id, request));
      if (taskId) recordingRequest.current = null;
    } catch (reason) { showFailure(reason); }
  }

  return <section ref={workspace} className="handoff" aria-label="录制与审片工作区" hidden={hidden}>
    <div className="handoff-toolbar">
      <div className="handoff-actions">
        <button type="button" className="text-button" disabled={loading}
          hidden={showReview && !readError} onClick={reload}>刷新状态</button>
      </div>
    </div>
    <div className="handoff-feedback">
      {readError && <p className="notice" role="alert">{readError}</p>}
      {actionError && <div className="notice" role="alert">
        {actionError.message}{actionError.field && <FieldPath path={actionError.field} steps={planSteps} openPlanStep={openPlanStep} />}
      </div>}
      {taskKind && task && <div className="panel handoff-task handoff-actions">
        <span role="status">{taskNames[taskKind]} · {isTaskActive(task.state)
          ? task.state === 'waiting_input' ? task.phase === 'rehearsal_consent' ? '等待确认自测' : '等待人工输入' : task.state === 'cancelling' ? '正在停止' : taskProgress || '进行中'
          : task.state === 'succeeded' ? '已完成' : task.state === 'cancelled' ? '已停止' : task.state === 'interrupted' ? '已中断' : '未完成'}</span>
        {taskControls}
      </div>}
      {(task?.error || taskError) && <div className="notice" role="alert">
        {task?.error?.message ?? taskError}
        <FieldPath path={task?.error?.stepId || task?.error?.field} steps={planSteps} openPlanStep={openPlanStep} />
      </div>}
      {taskKind === 'record' && <RecordingFailureDetails error={task?.error} />}
      {videoArrival.unread && !showReview && <div className="panel handoff-task handoff-actions">
        <span role="status">新成片已就绪</span>
        <button type="button" className="button secondary" onClick={() => focusTab('review')}>查看新成片</button>
      </div>}
    </div>
    <div id="handoff-production" role="region" aria-labelledby="handoff-tab-production" tabIndex={0} hidden={showReview}>
      <OperationPlanPanel projectId={id} sourceId={currentSourceId} snapshot={operationPlan} legacy={legacyDraft}
        hidden={hidden || showReview} busy={pending} rendering={rendering} task={task} scopeJump={scopeJump?.id ?? ''} stepJump={stepJump}
        scopeTitle={scopeTitle} onReturnScope={onReturnScope} onSnapshot={onOperationPlan} onDirty={setOperationDirty}
        onEditing={setOperationEditing} startTask={startTask} renderPreparation={(generateScript) =>
        <section className="panel handoff-section handoff-preparation" aria-labelledby="handoff-preparation-heading">
          <div className="handoff-card-heading">
            <h2 id="handoff-preparation-heading">录制准备</h2>
            <span role="status">{loading ? '正在核对脚本状态…' : readError ? '暂时无法读取脚本状态'
              : currentScript ? object(currentScript.metadata)?.verification === 'browser' ? '浏览器自测通过，执行脚本已就绪' : '执行脚本已就绪'
              : scripts.length ? '当前方案需要重新生成脚本' : '待生成执行脚本'}</span>
          </div>
          <div className="handoff-actions">
            {currentScript ? <>
              <button type="button" className="button primary" onClick={() => void record()}
                disabled={pending || !canRecord}>开始录制</button>
              <a className="button secondary" href={artifactContentUrl(id, currentScript.id, true)}>下载当前脚本包</a>
            </> : !loading && generateScript}
          </div>
          {currentScript && effective && <details className="handoff-editor">
            <summary>录制设置与数据准备</summary>
            <dl className="record-settings">
              <div><dt>录制浏览器</dt><dd>{recordingBrowser ? recordingBrowserNames[recordingBrowser] : '正在读取'}</dd></div>
              <div><dt>输出帧率</dt><dd>{Number(object(effective.output)?.fps)} 帧/秒</dd></div>
              <div><dt>旁白音色</dt><dd>{voice}</dd></div>
              <div><dt>指针时长</dt><dd>移动 {effective.moveMs as number} ms，点击前停留 {effective.preClickMs as number} ms</dd></div>
              <div><dt>数据准备</dt><dd>{strategy === 'seed' ? '恢复当前源码的种子状态'
                : strategy === 'custom' ? '写入已保存的自定义状态' : '保留当前演示数据'}</dd></div>
            </dl>
          </details>}
          {currentScript && <small>录制会采集所选浏览器窗口所在的整块屏幕。请让新开的录制标签保持在前台，并显示该屏任务栏。可按 Ctrl + Alt + Shift + F10 停止。</small>}
          {latestScript?.error && taskKind !== 'script' && <p role="alert">
            {latestScript.error.message} <FieldPath path={latestScript.error.field} steps={planSteps} openPlanStep={openPlanStep} />
          </p>}
        </section>} />
      {(recordedCaptures.length > 0 || pastRecordingError || scripts.length > 0) &&
        <div ref={recordPanel} className="handoff-grid">
          {(recordedCaptures.length > 0 || pastRecordingError) && <section className="panel handoff-section">
            <h2>录制记录</h2>
            {pastRecordingError && <div role="status">
              <p>上次录制 {pastRecordingError.message}
                <FieldPath path={pastRecordingError.stepId || pastRecordingError.field} steps={planSteps} openPlanStep={openPlanStep} /></p>
              <RecordingFailureDetails error={pastRecordingError} />
            </div>}
            {recordedCaptures.length > 0 && <ul className="script-list capture-list">
              {recordedCaptures.map((artifact) => <li key={artifact.id}>
                <div className="handoff-actions">
                  <time dateTime={artifact.createdAt}>{new Date(artifact.createdAt).toLocaleString('zh-CN')}</time>
                  <a href={artifactContentUrl(id, artifact.id, true)}>{artifact.state === 'available' ? '下载原片' : '下载部分原片'}</a>
                  {artifact.metadata?.captureArtifactId && <a href={artifactContentUrl(id, artifact.metadata.captureArtifactId, true)}>下载采集清单</a>}
                </div>
                {artifact.state === 'available' && <details>
                  <summary>播放原片</summary>
                  <video controls preload="none" aria-label="录制原片" src={artifactContentUrl(id, artifact.id)} />
                </details>}
              </li>)}
            </ul>}
          </section>}
          {scripts.length > 0 && <section className="panel handoff-section">
            <h2>脚本包记录</h2>
            <ul className="script-list">{scripts.map((artifact) => <li key={artifact.id}>
              <time dateTime={artifact.createdAt}>{new Date(artifact.createdAt).toLocaleString('zh-CN')}</time>
              <span>{artifact.state === 'missing' ? '文件缺失' : artifact.state === 'partial' ? '未完成'
                : isStale(artifact) ? '已失效' : artifact.id === currentScript?.id ? '当前脚本包' : '可用'}</span>
              {artifact.state === 'available' && artifact.id !== currentScript?.id &&
                <a href={artifactContentUrl(id, artifact.id, true)}>下载历史脚本</a>}
            </li>)}</ul>
          </section>}
        </div>}
    </div>
    <MediaPanel project={project} hidden={hidden} busy={pending} task={task} captures={captures}
      showReview={showReview} deliveryDrawer={deliveryDrawer} deliveryOpen={deliveryOpen} onDeliveryClose={onDeliveryClose} refresh={refresh}
      reviewEmptyAction={!awaitingVideo && !currentVideoId && <button type="button" className="button secondary"
        onClick={() => focusTab('production')}>前往方案与录制</button>}
      startTask={startMedia}
      onReviewed={onReviewed} hasPlan={Boolean(plan && Object.keys(plan.draft).length)}
      scriptId={currentScript?.id} onPlayback={onPlayback} reviewSeek={reviewSeek} />
  </section>;
}

function RecordingFailureDetails({ error }: { error: Task['error'] | undefined }) {
  if (!error) return null;
  const display = (value: string | number | boolean | null) => value === null ? '未读到值' : JSON.stringify(value);
  return <>
    {error.lastCompletedStepId && <p>最后完成的步骤为 {error.lastCompletedStepId}。</p>}
    {Boolean(error.checks?.length) && <ul>{error.checks?.map((check, index) => <li key={index}>
      {check.target} 预期 {display(check.expected)}，实测 {display(check.actual)}。
    </li>)}</ul>}
  </>;
}

function FieldPath({ path, steps, openPlanStep }: { path?: string; steps: PlanDraft[]; openPlanStep: (stepId: string) => void }) {
  if (!path) return null;
  const index = /^\/steps\/(\d+)(?:\/|$)/.exec(path);
  const stepId = index ? text(steps[Number(index[1])]?.id) : steps.some((step) => step.id === path) ? path : '';
  return stepId ? <> <a href={'#operation-step-' + stepId} onClick={(event) => {
    event.preventDefault();
    openPlanStep(stepId);
  }}>查看对应步骤</a></> : null;
}
