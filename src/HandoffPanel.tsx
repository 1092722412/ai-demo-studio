import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { ClipboardList, FolderDown, MonitorPlay, Video } from 'lucide-react';
import { api, ApiError, artifactContentUrl, isTaskActive } from './api';
import type { CaptureArtifact, OperationPlan, Plan, PlanDraft, Project, ScriptArtifact, Settings, Task } from './api';
import { MediaPanel } from './MediaPanel';
import { OperationPlanPanel } from './OperationPlanPanel';
import { operationRows } from './operation-plan-editor';

const taskNames = { plan: '操作方案', script: '演示脚本', record: '录制', render: '后期制作' };
const handoffTabs = [
  { id: 'plan', label: '演示方案', Icon: ClipboardList },
  { id: 'record', label: '录制', Icon: Video },
  { id: 'review', label: '审片', Icon: MonitorPlay },
  { id: 'delivery', label: '项目成果', Icon: FolderDown },
] as const;
type HandoffTab = typeof handoffTabs[number]['id'];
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
};

export function HandoffPanel({
  project, hidden, busy, task, taskProgress, taskError, taskControls, startTask, onReviewed,
  operationPlan, onOperationPlan, onReloadOperationPlan, scopeJump, scopeTitle, onReturnScope,
}: Props) {
  const { id, currentSourceId, updatedAt } = project;
  const [plan, setPlan] = useState<Plan | null>(null);
  const [scripts, setScripts] = useState<ScriptArtifact[]>([]);
  const [captures, setCaptures] = useState<CaptureArtifact[]>([]);
  const [effective, setEffective] = useState<Settings['effective'] | null>(null);
  const [latestRecording, setLatestRecording] = useState<Task | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [loading, setLoading] = useState(true);
  const [readError, setReadError] = useState('');
  const [actionError, setActionError] = useState<{ message: string; field?: string } | null>(null);
  const [operationDirty, setOperationDirty] = useState(false);
  const [results, setResults] = useState<Partial<Record<'script' | 'record', Task>>>({});
  const [selectedTab, setSelectedTab] = useState<HandoffTab | null>(null);
  const recordPanel = useRef<HTMLDivElement>(null);
  const readVersion = useRef(0);
  const recordingRequest = useRef<{ requestId: string; planToken: string; scriptArtifactId: string } | null>(null);
  const taskKind = handoffTaskName(task);
  const defaultTab = taskKind === 'record' && isTaskActive(task?.state) ? 'record'
    : (taskKind === 'script' || taskKind === 'plan') && isTaskActive(task?.state) ? 'plan'
    : project.currentVideoId || taskKind === 'render' ? 'review' : 'plan';
  const visibleTab = selectedTab ?? defaultTab;
  const scriptCompleted = taskKind === 'script' && task?.state === 'succeeded' ? task.taskId : undefined;
  const recordingCompleted = taskKind === 'record' && task?.endedAt ? task.taskId : undefined;
  const pending = busy;
  const operationDraft = operationPlan?.draft;
  const legacyDraft = plan?.draft && Object.keys(plan.draft).length ? plan.draft : plan?.proposal ?? null;
  const planSteps = operationRows((operationDraft?.body ?? legacyDraft)?.steps);

  useEffect(() => {
    if (scopeJump) setSelectedTab('plan');
  }, [scopeJump]);

  // 页面按项目挂载，切换标签保留本地草稿，返回时重新核对服务端版本。
  useEffect(() => {
    if (hidden) return;
    const version = ++readVersion.current;
    setLoading(true);
    setReadError('');
    void Promise.all([api.getPlan(id), api.listScripts(id), api.readSettings(id), api.listCaptures(id)]).then(([current, artifacts, settings, raw]) => {
      if (version !== readVersion.current) return;
      setPlan(current);
      setScripts(artifacts);
      setEffective(settings.effective);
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
  const isStale = (artifact: ScriptArtifact) => artifact.stale || plan?.state !== 'ready'
    || artifact.metadata?.planToken !== plan.editToken || artifact.metadata?.sourceArtifactId !== plan.sourceArtifactId
    || Boolean(operationDraft && (operationDraft.sourceId !== currentSourceId || artifact.metadata?.operationPlanToken !== operationDraft.editToken));
  const currentScript = scriptsReady ? scripts.find((artifact) => artifact.state === 'available' && !isStale(artifact)) : undefined;
  const voice = text(object(effective?.tts)?.voice);
  const retainedRecording = results.record ?? latestRecording;
  const strategy = text(object(plan?.draft.data)?.resetStrategy);

  useEffect(() => {
    if (hidden || visibleTab !== 'record') recordPanel.current?.querySelectorAll('video').forEach((video) => video.pause());
  }, [hidden, visibleTab]);

  function openPlanStep(stepId: string) {
    setSelectedTab('plan');
    requestAnimationFrame(() => {
      const step = document.getElementById('operation-step-' + stepId);
      const card = step?.closest('details');
      if (card) card.open = true;
      step?.scrollIntoView({ block: 'nearest' });
    });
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

  async function start(startRequest: () => Promise<{ taskId: string }>) {
    setActionError(null);
    try { return await startTask(startRequest); } catch (reason) { showFailure(reason); }
  }

  async function record() {
    if (pending || operationDirty || !plan || !currentScript || !effective || plan.issues.length) return;
    const previous = recordingRequest.current;
    const request = previous?.planToken === plan.editToken && previous.scriptArtifactId === currentScript.id ? previous
      : { requestId: crypto.randomUUID(), planToken: plan.editToken, scriptArtifactId: currentScript.id };
    recordingRequest.current = request;
    const taskId = await start(() => api.startRecording(id, request));
    if (taskId) recordingRequest.current = null;
  }

  return <section className="handoff" aria-label="录制与审片工作区" hidden={hidden}>
    <div className="handoff-toolbar">
      <div className="handoff-tabs" role="tablist" aria-label="录制与审片">
        {handoffTabs.map(({ id: tab, label, Icon }, index) => <button
          key={tab} id={`handoff-tab-${tab}`} type="button" role="tab" aria-selected={visibleTab === tab}
          aria-controls={`handoff-panel-${tab}`} tabIndex={visibleTab === tab ? 0 : -1}
          onClick={() => setSelectedTab(tab)} onKeyDown={(event) => {
            const last = handoffTabs.length - 1;
            const next = { ArrowLeft: (index + last) % handoffTabs.length,
              ArrowRight: (index + 1) % handoffTabs.length, Home: 0, End: last }[event.key];
            if (next === undefined) return;
            event.preventDefault();
            const nextTab = handoffTabs[next].id;
            setSelectedTab(nextTab);
            document.getElementById(`handoff-tab-${nextTab}`)?.focus();
          }}>
          <Icon size={17} aria-hidden="true" />{label}
          {tab === 'plan' && operationDirty && <span className="handoff-draft-dot" title="有未保存的方案编辑" />}
        </button>)}
      </div>
      <button type="button" className="text-button handoff-refresh" disabled={loading}
        hidden={visibleTab !== 'plan' && visibleTab !== 'record' && !readError} onClick={reload}>刷新状态</button>
    </div>
    <div className="handoff-feedback">
      {readError && <p className="notice" role="alert">{readError}</p>}
      {actionError && <div className="notice" role="alert">
        {actionError.message}{actionError.field?.startsWith('/') && <FieldPath path={actionError.field} steps={planSteps} openPlanStep={openPlanStep} />}
      </div>}
      {taskKind && task && <div className="panel handoff-task handoff-actions">
        <span role="status">{taskNames[taskKind]} · {isTaskActive(task.state)
          ? task.state === 'waiting_input' ? task.phase === 'rehearsal_consent' ? '等待确认自测' : '等待人工输入' : task.state === 'cancelling' ? '正在停止' : taskProgress || '进行中'
          : task.state === 'succeeded' ? '已完成' : task.state === 'cancelled' ? '已停止' : task.state === 'interrupted' ? '已中断' : '未完成'}</span>
        {taskControls}
        {taskKind === 'render' && task.state === 'succeeded' && visibleTab !== 'review' &&
          <button type="button" className="text-button" onClick={() => setSelectedTab('review')}>查看成片</button>}
      </div>}
      {(task?.error || taskError) && !(taskKind === 'script' && task?.purpose === 'rehearsal' && visibleTab === 'plan') && <div className="notice" role="alert">
        {task?.error?.message ?? taskError}{task?.error?.field && <FieldPath path={task.error.field} steps={planSteps} openPlanStep={openPlanStep} />}
      </div>}
      {taskKind === 'record' && <RecordingFailureDetails error={task?.error} />}
    </div>
    <div id="handoff-panel-plan" role="tabpanel" aria-labelledby="handoff-tab-plan" hidden={visibleTab !== 'plan'}>
      <OperationPlanPanel projectId={id} sourceId={currentSourceId} snapshot={operationPlan} legacy={legacyDraft}
        hidden={hidden || visibleTab !== 'plan'} busy={pending} task={task} scopeJump={scopeJump?.id ?? ''}
        scopeTitle={scopeTitle} onReturnScope={onReturnScope} onSnapshot={onOperationPlan} onDirty={setOperationDirty}
        scriptReady={Boolean(currentScript && operationDraft && !operationDirty)} startTask={startTask} />
    </div>
    <div ref={recordPanel} className="handoff-grid" id="handoff-panel-record" role="tabpanel" aria-labelledby="handoff-tab-record"
      hidden={visibleTab !== 'record'}>
      <section className="panel handoff-section handoff-record-setup">
        <h2>执行脚本包</h2>
        <div className="handoff-actions">
          {currentScript && <a className="button secondary" href={artifactContentUrl(id, currentScript.id, true)}>下载当前脚本包</a>}
          {(!currentScript || operationDirty) && <button type="button" className="text-button" onClick={() => setSelectedTab('plan')}>前往演示方案</button>}
        </div>
        {(operationDirty || !currentScript) && <small>{currentSourceId
          ? '请在演示方案页生成当前方案的脚本包。' : '发布系统源码后可准备录制。'}</small>}
        {latestScript?.state === 'succeeded' && <p role="status">脚本包已生成。</p>}
        {latestScript?.error && taskKind !== 'script' && <p role="alert">
          {latestScript.error.message} {latestScript.error.field && <FieldPath path={latestScript.error.field} steps={planSteps} openPlanStep={openPlanStep} />}
        </p>}
        {scripts.length > 0 && !loading && <ul className="script-list">{scripts.map((artifact) => <li key={artifact.id}>
          <time dateTime={artifact.createdAt}>{new Date(artifact.createdAt).toLocaleString('zh-CN')}</time>
          <span>{isStale(artifact) ? '已失效' : artifact.state === 'available'
            ? artifact.id === currentScript?.id ? '当前脚本包' : '可用' : artifact.state === 'partial' ? '未完成' : '文件缺失'}</span>
          {artifact.state === 'available' && artifact.id !== currentScript?.id &&
            <a href={artifactContentUrl(id, artifact.id, true)}>下载历史脚本</a>}
        </li>)}</ul>}
      </section>
      <section className="panel handoff-section handoff-record-main">
        <h2>桌面录制</h2>
        {effective && <p>生效设置：{voice}，移动 {effective.moveMs as number} ms，点击前停留 {effective.preClickMs as number} ms，
          {Number(object(effective.output)?.fps)} 帧/秒。</p>}
        {currentScript && !operationDirty && <p>数据准备：{strategy === 'seed' ? '恢复当前源码的种子状态'
          : strategy === 'custom' ? '写入已保存的自定义状态' : '保留当前演示数据'}。</p>}
        <div className="handoff-actions">
          <button type="button" className="button primary" onClick={() => void record()}
            disabled={pending || operationDirty || !currentScript || !effective || Boolean(plan?.issues.length)}>开始录制</button>
        </div>
        <small>录制将在常用 Edge 中新建标签，并采集窗口所在的整块屏幕。请让该标签保持在前台，并显示该屏任务栏。可按 Ctrl + Alt + Shift + F10 停止。</small>
        {taskKind !== 'record' && retainedRecording?.error && <div role="status">
          <p>上次录制 {retainedRecording.error.message}
            {retainedRecording.error.field && <FieldPath path={retainedRecording.error.field} steps={planSteps} openPlanStep={openPlanStep} />}</p>
          <RecordingFailureDetails error={retainedRecording.error} />
        </div>}
        {captures.some((artifact) => artifact.state === 'available' || artifact.state === 'partial') && <ul className="script-list capture-list">
          {captures.filter((artifact) => artifact.state === 'available' || artifact.state === 'partial').map((artifact) => <li key={artifact.id}>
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
      </section>
    </div>
    <MediaPanel project={project} hidden={hidden} busy={pending} task={task} captures={captures}
      showReview={visibleTab === 'review'} showDelivery={visibleTab === 'delivery'}
      startTask={startTask} onReviewed={onReviewed} hasPlan={Boolean(plan && Object.keys(plan.draft).length)} scriptId={currentScript?.id} />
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

function FieldPath({ path, steps, openPlanStep }: { path: string; steps: PlanDraft[]; openPlanStep: (stepId: string) => void }) {
  const index = /^\/steps\/(\d+)(?:\/|$)/.exec(path);
  const stepId = index ? text(steps[Number(index[1])]?.id) : steps.some((step) => step.id === path) ? path : '';
  return stepId ? <> <a href={'#operation-step-' + stepId} onClick={() => openPlanStep(stepId)}>查看对应步骤</a></> : null;
}
