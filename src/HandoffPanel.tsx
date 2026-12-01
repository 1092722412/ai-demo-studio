import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { ClipboardList, FolderDown, MonitorPlay, Video } from 'lucide-react';
import { api, ApiError, artifactContentUrl, isTaskActive } from './api';
import type { CaptureArtifact, Plan, PlanDraft, PlanIssue, Project, ScriptArtifact, Settings, Task } from './api';
import { MediaPanel } from './MediaPanel';
import { stepsForScope } from './ScopePanel';

const taskNames = { plan: '方案提案', speech: '讲解试听', script: '脚本包生成', record: '录制', render: '后期制作' };
const planStates = { draft: '草稿', ready: '脚本已就绪', needs_update: '方案待更新' };
const handoffTabs = [
  { id: 'plan', label: '演示方案', Icon: ClipboardList },
  { id: 'record', label: '录制', Icon: Video },
  { id: 'review', label: '审片', Icon: MonitorPlay },
  { id: 'delivery', label: '项目成果', Icon: FolderDown },
] as const;
type HandoffTab = typeof handoffTabs[number]['id'];
const actionNames: Record<string, string> = {
  observe: '观察', click: '点击', replaceAscii: '输入', press: '按键', scroll: '滚动', refresh: '刷新',
};
const checkNames: Record<string, string> = {
  visible: '可见状态', contains: '包含', equals: '等于', count: '数量', urlContains: '网址包含',
};

export function handoffTaskName(task: Task | null) {
  if (task?.purpose === 'plan') return 'plan';
  if (task?.kind === 'script') return 'script';
  if (task?.kind === 'record') return 'record';
  if (task?.kind === 'render' && task.phase === 'speech_preview') return 'speech';
  if (task?.kind === 'render') return 'render';
  return null;
}

function object(value: unknown): PlanDraft | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as PlanDraft : null;
}

function records(value: unknown) {
  return Array.isArray(value) ? value.flatMap((item: unknown, index) => {
    const record = object(item);
    return record ? [{ index, record }] : [];
  }) : [];
}

function text(value: unknown) {
  return typeof value === 'string' ? value : '';
}

function format(draft: PlanDraft) {
  return JSON.stringify(draft, null, 2);
}

function parse(value: string) {
  try { return object(JSON.parse(value)); } catch { return null; }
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
  local: LocalPlanDraft | null;
  updateLocal: (projectId: string, update: (previous: LocalPlanDraft | null) => LocalPlanDraft | null) => void;
  proposalId?: string;
  rememberProposal: (projectId: string, taskId: string) => void;
  startTask: (start: () => Promise<{ taskId: string }>) => Promise<string | undefined>;
  onReviewed: () => Promise<void>;
  scopeJump: { id: string } | null;
  scopeTitle?: string;
  onReturnScope: () => void;
};

export type LocalPlanDraft = { value: string; base: string; scriptTaskId?: string };

export function HandoffPanel({
  project, hidden, busy, task, taskProgress, taskError, taskControls, startTask, onReviewed,
  local, updateLocal, proposalId, rememberProposal, scopeJump, scopeTitle, onReturnScope,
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
  const [proposalTask, setProposalTask] = useState<Task | null>(null);
  const [proposalError, setProposalError] = useState('');
  const [results, setResults] = useState<Partial<Record<'speech' | 'script' | 'record', Task>>>({});
  const [lineIndex, setLineIndex] = useState(-1);
  const [selectedTab, setSelectedTab] = useState<HandoffTab | null>(null);
  const [filteredRequirement, setFilteredRequirement] = useState('');
  const [selectedStep, setSelectedStep] = useState<number | null>(null);
  const [speech, setSpeech] = useState<{ taskId: string; index: number; lineId: string; value: string } | null>(null);
  const planPanel = useRef<HTMLDivElement>(null);
  const recordPanel = useRef<HTMLDivElement>(null);
  const readVersion = useRef(0);
  const recordingRequest = useRef<{ requestId: string; planToken: string; scriptArtifactId: string } | null>(null);
  const taskKind = handoffTaskName(task);
  const defaultTab = taskKind === 'record' && isTaskActive(task?.state) ? 'record'
    : project.currentVideoId || taskKind === 'render' ? 'review' : 'plan';
  const visibleTab = selectedTab ?? defaultTab;
  const scriptCompleted = taskKind === 'script' && task?.state === 'succeeded' ? task.taskId : undefined;
  const recordingCompleted = taskKind === 'record' && task?.endedAt ? task.taskId : undefined;
  const reviewCompleted = taskKind === 'plan' && task?.state === 'succeeded' ? task.taskId : undefined;
  const latestProposalId = proposalId ?? (taskKind === 'plan' ? task?.taskId : undefined);
  const proposalActive = task?.taskId === latestProposalId && isTaskActive(task?.state);
  const submittedScriptId = local?.scriptTaskId;
  const submittedScript = submittedScriptId && task?.taskId === submittedScriptId ? task : null;

  useEffect(() => {
    if (!scopeJump) return;
    setSelectedTab('plan');
    setFilteredRequirement(scopeJump.id);
    setSelectedStep(null);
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
  }, [id, hidden, updatedAt, currentSourceId, scriptCompleted, recordingCompleted, reviewCompleted, refresh]);

  useEffect(() => {
    if (hidden || !project.latestRecordingTaskId || taskKind === 'record') return;
    let alive = true;
    void api.getTask(project.latestRecordingTaskId).then((latest) => {
      if (alive && latest.projectId === id && latest.kind === 'record') setLatestRecording(latest);
    }).catch(() => {});
    return () => { alive = false; };
  }, [hidden, id, project.latestRecordingTaskId, taskKind]);

  useEffect(() => {
    if (task && (taskKind === 'speech' || taskKind === 'script' || taskKind === 'record') && task.projectId === id && task.endedAt) {
      setResults((current) => ({ ...current, [taskKind]: task }));
    }
  }, [task, taskKind, id]);

  useEffect(() => {
    if (hidden || !submittedScriptId || (submittedScript && !submittedScript.endedAt)) return;
    let alive = true;
    const read = submittedScript ? Promise.resolve(submittedScript) : api.getTask(submittedScriptId);
    void read.then((finished) => {
      if (!alive || !finished.endedAt || finished.projectId !== id) return;
      updateLocal(id, (current) => current?.scriptTaskId !== submittedScriptId ? current
        : finished.state === 'succeeded' ? null : { value: current.value, base: current.base });
      if (!submittedScript) {
        if (finished.error) setActionError(finished.error);
        if (finished.state === 'succeeded') reload();
      }
    }).catch((reason) => { if (alive) showFailure(reason); });
    return () => { alive = false; };
  }, [hidden, id, submittedScriptId, submittedScript, refresh]);

  useEffect(() => {
    if (hidden || !latestProposalId || proposalActive) return;
    let alive = true;
    setProposalError('');
    void api.getTask(latestProposalId).then((latest) => {
      if (alive && latest.projectId === id && latest.purpose === 'plan') setProposalTask(latest);
    }).catch((reason) => { if (alive) setProposalError(errorMessage(reason)); });
    return () => { alive = false; };
  }, [id, hidden, latestProposalId, proposalActive, refresh]);

  const generatedDraft = plan?.proposal ?? null;
  const unsavedProposal = Boolean(generatedDraft && !Object.keys(plan?.draft ?? {}).length);
  const displayProposal = Boolean(generatedDraft && (unsavedProposal || (filteredRequirement && plan?.state === 'needs_update')));
  const value = local?.value ?? format(displayProposal ? generatedDraft! : plan?.draft ?? {});
  const draft = parse(value);
  const mustCompare = Boolean(local && !submittedScriptId && plan && plan.editToken !== local.base);
  const pending = busy || Boolean(submittedScriptId);
  const stale = plan?.state === 'needs_update';
  const lines = records(draft?.narration);
  const selectedLine = lines.find(({ index }) => index === lineIndex)?.record;
  const selectedText = text(selectedLine?.text);
  const proposalResult = object(proposalTask?.taskId === latestProposalId ? proposalTask?.result : null);
  const reviewed = plan?.reviewedProposal;
  const legacyProposal = !Array.isArray(proposalResult?.planIssues) ? object(object(proposalResult?.delivery)?.draft) : null;
  const proposal = reviewed?.draft ?? legacyProposal;
  const audioId = speech && speech.taskId === results.speech?.taskId && speech.index === lineIndex
    && speech.lineId === text(selectedLine?.id) && speech.value === selectedText
    ? text(object(results.speech.result)?.artifactId) : '';
  const latestScript = results.script;
  const scriptsReady = !loading && !readError && plan?.state === 'ready';
  const isStale = (artifact: ScriptArtifact) => artifact.stale || plan?.state !== 'ready'
    || artifact.metadata?.planToken !== plan.editToken || artifact.metadata?.sourceArtifactId !== plan.sourceArtifactId;
  const currentScript = scriptsReady ? scripts.find((artifact) => artifact.state === 'available' && !isStale(artifact)) : undefined;
  const voice = text(object(effective?.tts)?.voice);
  const retainedRecording = results.record ?? latestRecording;
  const strategy = text(object(draft?.data)?.resetStrategy);
  const coverageIssues = plan?.issues.filter(({ code }) => code.startsWith('SCOPE_')) ?? [];
  const canGenerateScript = !pending && !loading && !readError && !mustCompare && currentSourceId && draft
    && Boolean(records(draft.steps).length);

  useEffect(() => {
    if (hidden || visibleTab !== 'plan') planPanel.current?.querySelector('audio')?.pause();
    if (hidden || visibleTab !== 'record') recordPanel.current?.querySelectorAll('video').forEach((video) => video.pause());
  }, [hidden, visibleTab]);

  function openPlanStep(targetId: string) {
    setSelectedTab('plan');
    setFilteredRequirement('');
    setSelectedStep(Number(targetId.split('-').at(-1)));
    requestAnimationFrame(() => document.getElementById(targetId)?.scrollIntoView({ block: 'nearest' }));
  }

  function reload() {
    readVersion.current++;
    setLoading(true);
    setRefresh((current) => current + 1);
  }

  function edit(next: string) {
    if (!plan) return;
    updateLocal(id, (current) => ({ value: next, base: current?.base ?? plan.editToken }));
    setActionError(null);
  }

  function editLine(next: string) {
    if (!draft || !selectedLine || !Array.isArray(draft.narration)) return;
    edit(format({ ...draft, narration: draft.narration.map((item, index) =>
      index === lineIndex ? { ...selectedLine, text: next } : item) }));
    setSpeech(null);
  }

  async function generateScript() {
    if (!canGenerateScript || !draft || !plan) return;
    await start(async () => {
      try {
        const accepted = await api.generateScripts(id, crypto.randomUUID(), { draft, editToken: local?.base ?? plan.editToken });
        if (local) updateLocal(id, (current) => current === local ? { ...local, scriptTaskId: accepted.taskId } : current);
        return accepted;
      } catch (reason) {
        if (reason instanceof ApiError && reason.status === 409) reload();
        throw reason;
      }
    });
  }

  function showFailure(reason: unknown) {
    setActionError({ message: errorMessage(reason), field: reason instanceof ApiError ? reason.field : undefined });
  }

  async function start(startRequest: () => Promise<{ taskId: string }>) {
    setActionError(null);
    try { return await startTask(startRequest); } catch (reason) { showFailure(reason); }
  }

  async function record() {
    if (pending || local || !plan || !currentScript || !effective || plan.issues.length) return;
    const previous = recordingRequest.current;
    const request = previous?.planToken === plan.editToken && previous.scriptArtifactId === currentScript.id ? previous
      : { requestId: crypto.randomUUID(), planToken: plan.editToken, scriptArtifactId: currentScript.id };
    recordingRequest.current = request;
    const taskId = await start(() => api.startRecording(id, request));
    if (taskId) recordingRequest.current = null;
  }

  function propose() {
    void start(async () => {
      const accepted = await api.postMessage(id, {
        requestId: crypto.randomUUID(), purpose: 'plan',
        ...(project.currentConversationId ? { conversationId: project.currentConversationId } : {}),
        text: generatedDraft || Object.keys(plan?.draft ?? {}).length
          ? '请按现有方案核对当前源码，只修正受影响的步骤或缺项，说明改动位置，保留未受影响的讲解、标注和人工编辑。'
          : '请依据项目需求、对话和当前源码拟定演示方案，核对操作、输入、结果、讲解和标注，并说明待核实的功能缺口。',
      });
      rememberProposal(id, accepted.taskId);
      return accepted;
    });
  }

  async function preview() {
    setSpeech(null);
    const taskId = await start(() => api.previewSpeech(id, selectedText));
    if (taskId) setSpeech({ taskId, index: lineIndex, lineId: text(selectedLine?.id), value: selectedText });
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
          {tab === 'plan' && local && <span className="handoff-draft-dot" title="有未保存的方案编辑" />}
        </button>)}
      </div>
      <button type="button" className="text-button handoff-refresh" disabled={loading}
        hidden={visibleTab !== 'plan' && visibleTab !== 'record' && !readError} onClick={reload}>刷新状态</button>
    </div>
    <div className="handoff-feedback">
      {readError && <p className="notice" role="alert">{readError}</p>}
      {actionError && <div className="notice" role="alert">
        {actionError.message}{actionError.field?.startsWith('/') && <FieldPath path={actionError.field} openPlanStep={openPlanStep} />}
      </div>}
      {taskKind && task && <div className="panel handoff-task handoff-actions">
        <span role="status">{taskNames[taskKind]} · {isTaskActive(task.state)
          ? task.state === 'waiting_input' ? '等待人工输入' : task.state === 'cancelling' ? '正在停止' : taskProgress || '进行中'
          : task.state === 'succeeded' ? '已完成' : task.state === 'cancelled' ? '已停止' : task.state === 'interrupted' ? '已中断' : '未完成'}</span>
        {taskControls}
        {taskKind === 'render' && task.state === 'succeeded' && visibleTab !== 'review' &&
          <button type="button" className="text-button" onClick={() => setSelectedTab('review')}>查看成片</button>}
      </div>}
      {(task?.error || taskError) && <div className="notice" role="alert">
        {task?.error?.message ?? taskError}{task?.error?.field && <FieldPath path={task.error.field} openPlanStep={openPlanStep} />}
      </div>}
      {taskKind === 'record' && <RecordingFailureDetails error={task?.error} />}
    </div>
    <div ref={planPanel} className="handoff-grid" id="handoff-panel-plan" role="tabpanel" aria-labelledby="handoff-tab-plan"
      hidden={visibleTab !== 'plan'}>
      <section className={`panel handoff-section${generatedDraft || scopeTitle ? ' scope-plan-card' : ''}`}>
        <div className="handoff-card-heading">
          <h2>演示方案</h2>
          {plan && <span className={stale ? 'status failed' : 'status'}><i />{planStates[plan.state]}</span>}
        </div>
        <div className="handoff-actions">
          <button type="button" className="button secondary" onClick={propose} disabled={pending || !currentSourceId}>
            {generatedDraft || Object.keys(plan?.draft ?? {}).length ? '核对当前方案' : '请 Codex 拟定方案'}</button>
          {!currentSourceId && <small>发布系统源码后可拟定方案。</small>}
        </div>
        {proposalError && <p role="alert">无法读取提案。{proposalError} 请刷新状态重试。</p>}
        {proposalTask?.taskId === latestProposalId && proposalTask?.error && taskKind !== 'plan' &&
          <p role="alert">{proposalTask.error.message}</p>}
        {(reviewed || proposal) && <div className="handoff-compare">
          {reviewed && <ProposalCheck issues={reviewed.issues} draft={reviewed.draft} />}
          {!reviewed?.issues.length && <p>{reviewed?.reply || text(proposalResult?.reply) || 'Codex 已生成方案提案。'}</p>}
          {proposal && <button type="button" className="text-button" disabled={!plan || pending} onClick={() => {
            edit(format(proposal));
            setLineIndex(-1);
            setSpeech(null);
            setSelectedStep(null);
          }}>{local ? '用提案替换本地草稿' : '载入提案到草稿'}</button>}
        </div>}
        {plan?.proposalIssues && <ProposalCheck issues={plan.proposalIssues} draft={generatedDraft} generated />}
        {stale && <p className="draft-note">请根据当前制作范围和源码核对方案，再生成脚本包。</p>}
        {stale && generatedDraft && <details className="handoff-editor">
          <summary>查看本次生成的方案提案</summary>
          <p>可对照本次生成内容，或载入提案后生成脚本包。</p>
          <textarea className="plan-json" aria-label="本次生成的方案提案" value={format(generatedDraft)} readOnly rows={8} />
          <button type="button" className="text-button" disabled={pending} onClick={() => { edit(format(generatedDraft)); setSelectedStep(null); }}>
            载入本次提案到草稿</button>
        </details>}
        {mustCompare && plan && <div className="handoff-compare">
          <p role="status">当前保存基线需要核对。本地编辑已保留。</p>
          {loading ? <p role="status">正在读取服务端版本…</p> : !readError && <label>服务端已保存版本
            <textarea className="plan-json" readOnly rows={8} value={format(plan.draft)} />
          </label>}
          <div className="handoff-actions">
            <button type="button" className="text-button" disabled={loading || Boolean(readError)} onClick={() => {
              updateLocal(id, () => null); setActionError(null); setSpeech(null); setLineIndex(-1);
            }}>采用服务端版本</button>
            <button type="button" className="text-button" disabled={loading || Boolean(readError)} onClick={() => {
              updateLocal(id, () => ({ value, base: plan.editToken })); setActionError(null);
            }}>保留本地草稿并更新保存基线</button>
          </div>
        </div>}
        {plan ? <>
          {filteredRequirement && <div className="plan-scope-context">
            <strong>对应需求：{scopeTitle || filteredRequirement}</strong>
            {displayProposal && <small>本次生成的方案初稿</small>}
            <button type="button" className="text-button" onClick={onReturnScope}>返回需求条目</button>
            <button type="button" className="text-button" onClick={() => { setFilteredRequirement(''); setSelectedStep(null); }}>显示全部步骤</button>
          </div>}
          <PlanSteps draft={draft} requirementId={filteredRequirement} selectedIndex={selectedStep} onSelect={setSelectedStep}
            disabled={pending || mustCompare} onEdit={(next) => edit(format(next))} />
          <div className="handoff-actions">
            <button type="button" className="button primary" disabled={!canGenerateScript}
              onClick={() => void generateScript()}>生成脚本包</button>
            {!local && plan.issues.length > 0 && currentSourceId && <small>生成前请核对当前方案。</small>}
            {local && !submittedScriptId && <small className="draft-note">脚本包生成后将更新项目方案。</small>}
            {coverageIssues[0] && <small className="scope-chip warning">{coverageIssues[0].message}</small>}
          </div>
        </> : loading && <p role="status">正在读取当前方案…</p>}
      </section>
      <section className="panel handoff-section">
        <h2>讲解试听</h2>
        {lines.length ? <>
          <label>选择一条讲解
            <select value={selectedLine ? lineIndex : -1} onChange={(event) => setLineIndex(Number(event.target.value))}>
              <option value={-1}>请选择</option>
              {lines.map(({ index, record }) => <option key={index} value={index}>
                {index + 1}. {text(record.stepId) && `[${text(record.stepId)}] `}{text(record.text).slice(0, 50) || '待填写讲解'}
              </option>)}
            </select>
          </label>
          {selectedLine && <label>讲解文本
            <textarea rows={3} value={selectedText} disabled={pending} onChange={(event) => editLine(event.target.value)} />
          </label>}
          <div className="handoff-actions">
            <button type="button" className="button secondary" onClick={() => void preview()}
              disabled={pending || !selectedText.trim() || selectedText.length > 2000}>试听选中讲解</button>
            {selectedText.length > 2000 && <small>试听讲解最多 2000 字。</small>}
          </div>
          {audioId && <audio key={audioId} controls preload="none" aria-label="讲解试听音频"
            src={artifactContentUrl(id, audioId)} />}
        </> : <p>当前方案暂无可试听的讲解。</p>}
      </section>
    </div>
    <div ref={recordPanel} className="handoff-grid" id="handoff-panel-record" role="tabpanel" aria-labelledby="handoff-tab-record"
      hidden={visibleTab !== 'record'}>
      <section className="panel handoff-section handoff-record-setup">
        <h2>执行脚本包</h2>
        <div className="handoff-actions">
          {currentScript && <a className="button secondary" href={artifactContentUrl(id, currentScript.id, true)}>下载当前脚本包</a>}
          {(!currentScript || local) && <button type="button" className="text-button" onClick={() => setSelectedTab('plan')}>前往演示方案</button>}
        </div>
        {(local || !currentScript) && <small>{currentSourceId
          ? '请在演示方案页生成当前方案的脚本包。' : '发布系统源码后可准备录制。'}</small>}
        {latestScript?.state === 'succeeded' && <p role="status">脚本包已生成。</p>}
        {latestScript?.error && taskKind !== 'script' && <p role="alert">
          {latestScript.error.message} {latestScript.error.field && <FieldPath path={latestScript.error.field} openPlanStep={openPlanStep} />}
        </p>}
        {scripts.length > 0 && !loading && <ul className="script-list">{scripts.map((artifact) => <li key={artifact.id}>
          <time dateTime={artifact.createdAt}>{new Date(artifact.createdAt).toLocaleString('zh-CN')}</time>
          <span>{isStale(artifact) ? '已失效' : artifact.state === 'available'
            ? artifact.id === currentScript?.id ? '当前脚本包' : '可用' : artifact.state === 'partial' ? '未完成' : '文件缺失'}</span>
        </li>)}</ul>}
      </section>
      <section className="panel handoff-section handoff-record-main">
        <h2>桌面录制</h2>
        {effective && <p>生效设置：{voice}，移动 {effective.moveMs as number} ms，点击前停留 {effective.preClickMs as number} ms，
          {Number(object(effective.output)?.fps)} 帧/秒。</p>}
        {currentScript && !local && <p>数据准备：{strategy === 'seed' ? '恢复当前源码的种子状态'
          : strategy === 'custom' ? '写入已保存的自定义状态' : '保留当前演示数据'}。</p>}
        <div className="handoff-actions">
          <button type="button" className="button primary" onClick={() => void record()}
            disabled={pending || Boolean(local) || !currentScript || !effective || Boolean(plan?.issues.length)}>开始录制</button>
        </div>
        <small>录制将在常用 Edge 中新建标签，并采集窗口所在的整块屏幕。请让该标签保持在前台，并显示该屏任务栏。可按 Ctrl + Alt + Shift + F10 停止。</small>
        {taskKind !== 'record' && retainedRecording?.error && <div role="status">
          <p>上次录制 {retainedRecording.error.message}
            {retainedRecording.error.field && <FieldPath path={retainedRecording.error.field} openPlanStep={openPlanStep} />}</p>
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

function ProposalCheck({ issues, draft, generated }: { issues: PlanIssue[]; draft: PlanDraft | null; generated?: boolean }) {
  const label = generated ? '系统附带方案' : '核对提案';
  if (!issues.length) return <p role="status">{label}已通过交付检查</p>;
  const steps = records(draft?.steps);
  return <details open>
    <summary>{label}待修 · {issues.length} 项</summary>
    <ul>{issues.map(({ path, code, message }) => {
      const location = /^\/steps\/(\d+)(?:\/actions\/(\d+)\/target)?(?:\/|$)/.exec(path);
      const step = steps.find(({ index }) => index === Number(location?.[1]))?.record;
      const action = records(step?.actions).find(({ index }) => index === Number(location?.[2]))?.record;
      return <li key={`${path}:${code}:${message}`}>
        {step && `第 ${Number(location?.[1]) + 1} 步${action?.target ? ` · ${text(action.target)}` : ''}：`}{message} <code>{path}</code>
      </li>;
    })}</ul>
  </details>;
}

function FieldPath({ path, openPlanStep }: { path: string; openPlanStep?: (targetId: string) => void }) {
  const step = /^\/steps\/(\d+)(?:\/|$)/.exec(path);
  const targetId = step ? `plan-step-${step[1]}` : null;
  return <code>{targetId ? <a href={`#${targetId}`} onClick={() => openPlanStep?.(targetId)}>{path}</a> : path || '/'}</code>;
}

function PlanSteps({ draft, requirementId, selectedIndex, onSelect, disabled, onEdit }: {
  draft: PlanDraft | null; requirementId: string; selectedIndex: number | null; onSelect: (index: number) => void;
  disabled: boolean; onEdit: (draft: PlanDraft) => void;
}) {
  const linked = new Set(requirementId ? stepsForScope(draft, requirementId).map(({ index }) => index) : []);
  const steps = records(draft?.steps).filter(({ index }) => !requirementId || linked.has(index));
  const features = records(draft?.features);
  const elements = records(draft?.elements);
  const chosen = steps.find(({ index }) => index === selectedIndex) ?? steps[0];
  const [editing, setEditing] = useState<number | null>(null);
  function target(value: unknown) {
    const element = elements.find(({ record }) => record.id === value)?.record;
    return text(element?.value) || text(value);
  }
  function stepTitle(step: PlanDraft, index: number) {
    const feature = features.find(({ record }) => record.id === step.featureId)?.record;
    const first = records(step.actions)[0]?.record;
    const label = text(feature?.title);
    const operation = first ? [actionNames[text(first.op)], target(first.target), text(first.value)].filter(Boolean).join(' ') : '';
    return [label, operation].filter(Boolean).join(' · ') || text(step.id) || `步骤 ${index + 1}`;
  }
  if (!draft) return null;
  if (!chosen) return requirementId ? <p>这条需求暂无录制步骤。可核对当前方案以补齐。</p> : null;
  const plan = draft;
  const { record: step, index: stepIndex } = chosen;
  const actions = records(step.actions);
  const checks = records(step.checks);
  const narrations = records(plan.narration).filter(({ record }) => record.stepId === step.id);
  const layers = records(plan.layers).filter(({ record }) => record.stepId === step.id);
  const editable = !disabled && editing === stepIndex;

  function replace(key: string, index: number, fields: PlanDraft, data: PlanDraft = plan) {
    const values = Array.isArray(data[key]) ? data[key] : [];
    return values.map((item, position) => position === index ? { ...item, ...fields } : item);
  }

  function editStep(fields: PlanDraft) {
    onEdit({ ...plan, steps: replace('steps', stepIndex, fields) });
  }

  function elementSelect(value: unknown, onChange: (value: string) => void, label: string) {
    return <select aria-label={label} value={text(value)} disabled={!editable} onChange={(event) => onChange(event.target.value)}>
      <option value="">选择控件</option>
      {elements.map(({ record }) => <option key={text(record.id)} value={text(record.id)}>{target(record.id)}</option>)}
    </select>;
  }

  return <>
    {text(draft?.description) && <p>{text(draft?.description)}</p>}
    <div className="plan-step-grid">
      <section className="plan-step-list" aria-label="操作步骤">
        <h3>操作步骤</h3>
        <ol>{steps.map(({ index, record }) => <li key={index} id={`plan-step-${index}`}>
          <button type="button" aria-current={index === stepIndex ? 'step' : undefined} onClick={() => { onSelect(index); setEditing(null); }}>
            <span>{String(index + 1).padStart(2, '0')}</span>{stepTitle(record, index)}
          </button>
        </li>)}</ol>
      </section>
      <section className="plan-step-details" aria-label="步骤详情">
        <div className="scope-heading"><h3>{stepTitle(step, stepIndex)}</h3>
          <button type="button" className="button secondary" disabled={disabled} onClick={() => setEditing(editable ? null : stepIndex)}>
            {editable ? '完成步骤编辑' : '编辑步骤'}</button></div>
        <div className="plan-step-field"><strong>操作</strong><div>{actions.map(({ index, record }) => <div className="plan-step-values" key={index}>
          <span>{actionNames[text(record.op)] ?? text(record.op)}</span>
          {record.target !== undefined && (editable ? elementSelect(record.target,
            (next) => editStep({ actions: replace('actions', index, { target: next }, step) }), `操作控件 ${index + 1}`) : <span>{target(record.target)}</span>)}
          {typeof record.value === 'string' && (editable ? <input aria-label={`操作输入 ${index + 1}`} value={record.value}
            onChange={(event) => editStep({ actions: replace('actions', index, { value: event.target.value }, step) })} /> : <span>{record.value}</span>)}
          {record.key !== undefined && <code>{text(record.key)}</code>}
        </div>)}</div></div>
        <div className="plan-step-field"><strong>结果检查</strong><div>{checks.map(({ index, record }) => {
          const op = text(record.op);
          const expected = record.expected;
          const change = (fields: PlanDraft) => editStep({ checks: replace('checks', index, fields, step) });
          return <div className="plan-step-values" key={index}>
            {editable && record.target !== undefined ? elementSelect(record.target, (next) => change({ target: next }), `检查控件 ${index + 1}`) : <span>{target(record.target)}</span>}
            <span>{checkNames[op] ?? op}</span>
            {!editable ? <code>{JSON.stringify(expected)}</code> : typeof expected === 'boolean'
              ? <select aria-label={`预期结果 ${index + 1}`} value={String(expected)} onChange={(event) => change({ expected: event.target.value === 'true' })}>
                <option value="true">是</option><option value="false">否</option></select>
              : <input aria-label={`预期结果 ${index + 1}`} type={typeof expected === 'number' ? 'number' : 'text'}
                value={typeof expected === 'number' || typeof expected === 'string' ? expected : String(expected ?? '')}
                onChange={(event) => change({ expected: typeof expected === 'number' ? Number(event.target.value) : event.target.value })} />}
          </div>;
        })}{!checks.length && <span className="scope-chip warning">待补结果检查</span>}
          {editable && elements.length > 0 && <button type="button" className="text-button" onClick={() =>
            editStep({ checks: [...checks.map(({ record }) => record), { target: elements[0].record.id, op: 'visible', expected: true }] })}>
            添加可见性检查</button>}
        </div></div>
        <div className="plan-step-field"><strong>讲解</strong><div>{narrations.length ? narrations.map(({ index, record }) => editable
          ? <textarea aria-label={`讲解 ${index + 1}`} key={index} rows={2} value={text(record.text)}
            onChange={(event) => onEdit({ ...plan, narration: replace('narration', index, { text: event.target.value }) })} />
          : <p key={index}>{text(record.text)}</p>) : '未编排讲解'}</div></div>
        <div className="plan-step-field"><strong>标注</strong><div>{layers.length ? layers.map(({ index, record }) => <div key={index} className="plan-step-values">
          {record.type === 'card' ? editable ? <input aria-label={`说明卡 ${index + 1}`} value={text(record.text)}
            onChange={(event) => onEdit({ ...plan, layers: replace('layers', index, { text: event.target.value }) })} /> : <span>{text(record.text)}</span>
            : <>标框 {editable ? elementSelect(record.target,
              (next) => onEdit({ ...plan, layers: replace('layers', index, { target: next }) }), `标注控件 ${index + 1}`) : target(record.target)}</>}
        </div>) : '未编排标注'}</div></div>
      </section>
    </div>
  </>;
}
