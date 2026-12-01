import { createRoot } from 'react-dom/client';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import {
  ChevronDown, CircleAlert, CircleCheck, Film, Layers3, LoaderCircle,
  MessageSquare, Monitor, Plus, ScanLine, Send, Settings, Sparkles, Square, Trash2, X,
} from 'lucide-react';
import { api, isTaskActive } from './api';
import { demoUiPresetLabel } from '../shared/demo-ui-presets.mjs';
import type { Attachment, Message, Plan, Project, ProjectScope, ScopeAnswer, Task, TaskEvent } from './api';
import { SettingsPanel } from './SettingsPanel';
import { HandoffPanel, handoffTaskName } from './HandoffPanel';
import type { LocalPlanDraft } from './HandoffPanel';
import { useTaskEvents } from './useTaskEvents';
import { ScopePanel } from './ScopePanel';
import './style.css';

type Activity = { callId: string | null; label: string; status: 'running' | 'done' | 'failed'; detail?: string };
type View = 'build' | 'handoff' | 'settings';
type BuildStep = 'input' | 'review' | 'preview';
const buildSteps = [['input', '填写需求'], ['review', '确认范围'], ['preview', '系统预览']] as const;
type WaitingInput = {
  requestId: string;
  description: string;
  options: string[];
  questions: Array<{
    id: string;
    header: string;
    question: string;
    isOther: boolean;
    isSecret: boolean;
    options: Array<{ label: string; description: string }> | null;
  }>;
};

const exampleBrief = '访客预约演示\n填写访客姓名与来访事由。保存预约后立即显示在列表中，刷新页面确认仍可查询。首次打开时预约列表为空。';
const attachmentAccept = '.txt,.md,.markdown,.json,.csv,.pdf,.docx';
const attachmentBrief = '请根据所附参考材料分析演示需求，起草需求对应表。';

function updateAddress(projectId: string | null) {
  const url = new URL(location.href);
  if (projectId) url.searchParams.set('project', projectId);
  else url.searchParams.delete('project');
  history.replaceState(null, '', url);
}

function errorMessage(reason: unknown): string {
  return reason instanceof Error ? reason.message : '本地工作台请求失败。';
}

function Conversation({
  messages, task, activity, waitingInput, submitting, activityOpen, onActivityOpenChange, draft, onDraftChange, onSend, onCancel, onRespondInput,
}: {
  messages: Message[];
  task: Task | null;
  activity: Activity[];
  waitingInput: WaitingInput | null;
  submitting: boolean;
  activityOpen: boolean;
  onActivityOpenChange: (open: boolean) => void;
  draft: string;
  onDraftChange: (text: string) => void;
  onSend: (event: FormEvent) => void;
  onCancel: () => void;
  onRespondInput: (value: { requestId: string; choice?: string; text?: string; response?: Record<string, unknown> }) => void;
}) {
  const log = useRef<HTMLDivElement>(null);
  const [permissionChoice, setPermissionChoice] = useState('');
  const [permissionAnswers, setPermissionAnswers] = useState<Record<string, string>>({});
  const active = isTaskActive(task?.state);
  const latestMessageId = messages.at(-1)?.id;
  useEffect(() => { if (log.current) log.current.scrollTop = log.current.scrollHeight; }, [latestMessageId]);
  return <div className="conversation">
    <div className="panel-head"><h2><MessageSquare size={17} /> 项目对话</h2></div>
    <div ref={log} className="chat-log" role="log" aria-label="项目对话">
      {messages.map((item) => <article key={item.id} className={'chat-message ' + item.role}>
        <strong>{item.role === 'user' ? '你' : item.role === 'assistant' ? 'Codex' : '工具'}</strong>
        <p>{item.text}</p>
      </article>)}
      {active && task?.state !== 'waiting_input' && <article className="chat-message assistant streaming">
        <strong>Codex</strong><p aria-live="polite">{task?.phase === 'build_system' ? '正在构建源码包…'
          : activity.some((event) => event.label === '正在生成回复') ? '正在生成回复…' : '正在处理…'}</p>
      </article>}
    </div>
    <details className="activity" open={activityOpen} onToggle={(event) => onActivityOpenChange(event.currentTarget.open)}>
      <summary><ChevronDown size={14} aria-hidden="true" /><span>调用过程</span><small>{activity.length} 条</small></summary>
      <ul>{activity.length ? activity.map((event, index) => <li key={event.callId || `${event.label}-${index}`}>
        {event.status === 'running' ? <span className="activity-dot" aria-hidden="true" /> :
          event.status === 'done' ? <CircleCheck size={15} aria-hidden="true" /> : <CircleAlert size={15} aria-hidden="true" />}
        <span>{event.label}{event.detail && <span className="activity-detail">{event.detail}</span>}</span>
        <small>{event.status === 'running' ? '进行中' : event.status === 'done' ? '完成' : '失败'}</small>
      </li>) : <li className="activity-empty">暂无调用记录</li>}</ul>
    </details>
    <form className="chat-compose" onSubmit={onSend}>
      <textarea aria-label="给 Codex 的消息" placeholder="提出需求、修改意见或问题…" value={draft}
        onChange={(event) => onDraftChange(event.target.value)} maxLength={6000} rows={2} disabled={active || submitting}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
            event.preventDefault();
            event.currentTarget.form?.requestSubmit();
          }
        }} />
      <button type="submit" className="button primary chat-send" disabled={active || submitting || !draft.trim()}>
        {active ? <LoaderCircle className="spin" size={16} aria-hidden="true" /> : <Send size={16} aria-hidden="true" />}
        {active ? task?.state === 'cancelling' ? '正在停止' : '处理中' : '发送'}
      </button>
    </form>
    <div role="status" className={active ? 'chat-send-status active' : 'chat-send-status'}>
      {task?.state === 'cancelling' ? '正在停止当前任务，确认收尾后会更新状态。' :
        task?.state === 'waiting_input' ? '任务正在等待人工输入。你可以停止本轮任务。' :
          active ? '消息已送达，Codex 正在处理。回复后可继续发送。' : ''}
    </div>
    {waitingInput && <form className="permission-input" onSubmit={(event) => {
      event.preventDefault();
      if (waitingInput.questions.length) {
        const answers = Object.fromEntries(waitingInput.questions.map((question) => [question.id, { answers: [permissionAnswers[question.id] || ''] }]));
        if (Object.values(answers).some((answer) => !answer.answers[0])) return;
        onRespondInput({ requestId: waitingInput.requestId, response: { answers } });
      } else if (permissionChoice) {
        onRespondInput({ requestId: waitingInput.requestId, choice: permissionChoice });
      }
    }}>
      <p>{waitingInput.description}</p>
      {waitingInput.questions.map((question) => <label key={question.id}>
        <span>{question.header || question.question}</span>
        {question.options?.length ? <select required value={permissionAnswers[question.id] ?? ''}
          onChange={(event) => setPermissionAnswers((current) => ({ ...current, [question.id]: event.target.value }))}>
          <option value="">请选择</option>
          {question.options.map((option) => <option key={option.label} value={option.label}>{option.label}</option>)}
        </select> : <input required type={question.isSecret ? 'password' : 'text'} value={permissionAnswers[question.id] ?? ''}
          onChange={(event) => setPermissionAnswers((current) => ({ ...current, [question.id]: event.target.value }))} />}
      </label>)}
      {!waitingInput.questions.length && <label><span>选择操作</span><select required value={permissionChoice} onChange={(event) => setPermissionChoice(event.target.value)}>
        <option value="">请选择</option>{waitingInput.options.map((option) => <option key={option} value={option}>{option}</option>)}
      </select></label>}
      <button type="submit" className="button secondary" disabled={submitting}>提交人工输入</button>
    </form>}
    {active && <button className="text-button cancel-task" type="button" onClick={onCancel} disabled={task?.state === 'cancelling'}>
      {task?.state === 'cancelling' ? <LoaderCircle className="spin" size={16} /> : <Square size={14} />}
      {task?.state === 'cancelling' ? '正在停止' : '停止本轮'}
    </button>}
  </div>;
}

function SourcePreview({ projectId, sourceId, autoOpen, blocked, target, requirement, styleLabel }: {
  projectId: string; sourceId: string; autoOpen: boolean; blocked: boolean; target?: string; requirement?: string; styleLabel?: string;
}) {
  const [url, setUrl] = useState('');
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (blocked || (!autoOpen && !attempt && !target)) return;
    let alive = true;
    setOpening(true);
    setError('');
    void api.openPreview(projectId).then(({ previewUrl }) => {
      if (alive) setUrl(previewUrl);
    }).catch((reason: unknown) => {
      if (!alive) return;
      setUrl('');
      setError(errorMessage(reason));
    }).finally(() => {
      if (alive) setOpening(false);
    });
    return () => { alive = false; };
  }, [projectId, sourceId, autoOpen, blocked, attempt, target]);

  const destination = url && target ? `${url}?focus=${encodeURIComponent(target)}` : url;

  return <>
    <div className="panel-head preview-head">
      <h2 id="preview">系统预览</h2>
      {styleLabel && <small>已发布风格　{styleLabel}</small>}
      <span className={url ? 'status ready' : 'status'}><i />{url ? '预览已启动' : '源码已登记'}</span>
      <div className="preview-actions">
        {!url && <button className="button secondary" type="button" disabled={opening || blocked}
          onClick={() => setAttempt((value) => value + 1)}>{opening ? '正在打开…' : error ? '重试预览' : '打开预览'}</button>}
        {destination && !blocked && <a className="button secondary" href={destination} target="_blank" rel="noreferrer">在新窗口打开</a>}
        <a className="button" href={
          `/api/v1/artifacts/${encodeURIComponent(sourceId)}/content?projectId=${encodeURIComponent(projectId)}&download=1`
        }>下载当前源码</a>
      </div>
    </div>
    {error && <p className="notice preview-error" role="alert">{error}</p>}
    {destination && !blocked ? <div className="browser">
      <iframe title="当前系统预览" src={destination} sandbox="allow-scripts allow-forms allow-same-origin" referrerPolicy="no-referrer" />
    </div> : <div className="empty-stage">
      <div className="stage-icon">{opening ? <LoaderCircle className="spin" size={36} /> : <Monitor size={38} />}</div>
    </div>}
    {requirement && <small className="handoff-body">对应需求：{requirement}</small>}
  </>;
}

function App() {
  const [projects, setProjects] = useState<Project[]>([]);
  const [project, setProject] = useState<Project | null>(null);
  const [requirementDraft, setRequirementDraft] = useState('');
  const [initialFiles, setInitialFiles] = useState<File[]>([]);
  const [attachmentProgress, setAttachmentProgress] = useState('');
  const [messages, setMessages] = useState<Message[]>([]);
  const [publishedSourceId, setPublishedSourceId] = useState<string | null>(null);
  const [task, setTask] = useState<Task | null>(null);
  const [waitingInput, setWaitingInput] = useState<WaitingInput | null>(null);
  const [activity, setActivity] = useState<Activity[]>([]);
  const [activityOpen, setActivityOpen] = useState(false);
  const [draft, setDraft] = useState('');
  const [view, setView] = useState<View>('build');
  const [buildStep, setBuildStep] = useState<BuildStep | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [projectToDelete, setProjectToDelete] = useState<Project | null>(null);
  const [deletingProject, setDeletingProject] = useState(false);
  const [deleteError, setDeleteError] = useState('');
  const deleteDialog = useRef<HTMLDialogElement>(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [planDrafts, setPlanDrafts] = useState<Record<string, LocalPlanDraft>>({});
  const [proposalIds, setProposalIds] = useState<Record<string, string>>({});
  const [scopeData, setScopeData] = useState<{ id: string; scope: ProjectScope; plan: Plan | null } | null>(null);
  const [selectedScopeId, setSelectedScopeId] = useState('');
  const [previewScopeId, setPreviewScopeId] = useState('');
  const [scopeDraft, setScopeDraft] = useState(false);
  const [scopeJump, setScopeJump] = useState<{ id: string } | null>(null);
  const selectedToken = useRef(0);
  const taskRef = useRef<Task | null>(null);
  const projectContext = useRef<HTMLDetailsElement>(null);

  const scope = scopeData?.id === project?.id ? scopeData?.scope : undefined;
  const mappedPlan = scopeData?.id === project?.id ? scopeData?.plan ?? null : null;
  const chosenRequirement = scope?.items.find((item) => item.id === selectedScopeId);
  const previewRequirement = scope?.items.find((item) => item.id === previewScopeId);
  const projectId = project?.id;
  const projectSource = project?.currentSourceId;
  const projectUpdated = project?.updatedAt;
  const analysisDone = task?.purpose === 'requirements' ? task.endedAt : null;

  useEffect(() => {
    const dialog = deleteDialog.current;
    if (projectToDelete && dialog && !dialog.open) dialog.showModal();
    if (!projectToDelete && dialog?.open) dialog.close();
  }, [projectToDelete]);

  useEffect(() => {
    if (!projectId || view !== 'build') return;
    let alive = true;
    void api.getScope(projectId).then(async (snapshot) => {
      if (!alive) return;
      setScopeData((previous) => ({ id: projectId, scope: snapshot, plan: previous?.id === projectId ? previous.plan : null }));
      if (snapshot.enabled && projectSource) {
        const plan = await api.getPlan(projectId);
        if (alive) setScopeData((previous) => previous?.id === projectId ? { ...previous, plan } : previous);
      }
    }).catch((reason) => { if (alive) setError(errorMessage(reason)); });
    return () => { alive = false; };
  }, [projectId, projectSource, projectUpdated, view, analysisDone]);
  useEffect(() => { taskRef.current = task; }, [task]);

  const refreshMessages = useCallback(async (projectId: string, conversationId?: string | null) => {
    const selection = selectedToken.current;
    const result = await api.listMessages(projectId, conversationId);
    if (selection !== selectedToken.current) return;
    setMessages(result.items);
    if (result.conversationId) {
      setProject((current) => current?.id === projectId ? { ...current, currentConversationId: result.conversationId! } : current);
    }
  }, []);

  const refreshProject = useCallback(async (projectId: string) => {
    const selection = selectedToken.current;
    const updated = await api.getProject(projectId);
    if (selection !== selectedToken.current) return;
    setProject((current) => current?.id === projectId ? updated : current);
    setProjects((items) => items.map((item) => item.id === projectId ? updated : item));
  }, []);

  const onTaskEvent = useCallback((event: TaskEvent) => {
    const currentTask = taskRef.current;
    if (currentTask?.taskId !== event.taskId) return;
    if (event.type === 'message.delta') {
      setActivity((current) => current.some((item) => item.label === '正在生成回复')
        ? current : [...current, { callId: null, label: '正在生成回复', status: 'running' }]);
    } else if (event.type === 'tool.started') {
      const callId = String(event.payload.callId ?? '');
      const label = String(event.payload.label ?? event.payload.name ?? '工具调用');
      setActivity((current) => {
        const found = current.findIndex((item) => item.callId === callId);
        const next = [...current];
        if (found >= 0) next[found] = { callId, label, status: 'running' };
        else next.push({ callId, label, status: 'running' });
        return next;
      });
    } else if (event.type === 'tool.finished') {
      const callId = String(event.payload.callId ?? '');
      setActivity((current) => {
        const found = current.findIndex((item) => item.callId === callId);
        if (found < 0) return [...current, { callId, label: String(event.payload.summary ?? '工具调用'), status: event.payload.ok === false ? 'failed' : 'done' }];
        const next = [...current];
        next[found] = { ...next[found], status: event.payload.ok === false ? 'failed' : 'done',
          ...(callId.startsWith('generation-check-') ? { detail: String(event.payload.summary ?? '') } : {}) };
        return next;
      });
    } else if (event.type === 'input.required') {
      setActivity((current) => [...current, { callId: null, label: '等待人工输入', status: 'running' }]);
      setWaitingInput({
        requestId: String(event.payload.requestId ?? ''),
        description: String(event.payload.description ?? 'Codex 需要人工输入。'),
        options: Array.isArray(event.payload.options) ? event.payload.options.filter((item): item is string => typeof item === 'string') : [],
        questions: Array.isArray(event.payload.questions) ? event.payload.questions as WaitingInput['questions'] : [],
      });
      if (currentTask) setTask({ ...currentTask, state: 'waiting_input' });
    } else if (event.type === 'task.phase') {
      const label = String(event.payload.label ?? event.payload.phase ?? '任务进度');
      setActivity((current) => [...current, { callId: null, label, status: 'running' }]);
      if (event.payload.phase === 'cancelling' && currentTask) setTask({ ...currentTask, state: 'cancelling' });
      if (event.payload.phase === 'build_system' && currentTask) setTask({ ...currentTask, phase: 'build_system' });
    } else if (['task.succeeded', 'task.failed', 'task.cancelled', 'task.interrupted'].includes(event.type)) {
      const state: Task['state'] = event.type === 'task.succeeded' ? 'succeeded'
        : event.type === 'task.cancelled' ? 'cancelled'
          : event.type === 'task.interrupted' ? 'interrupted' : 'failed';
      const selection = selectedToken.current;
      const finished = { ...currentTask, state, endedAt: event.at,
        result: state === 'succeeded' && currentTask.purpose !== 'plan' ? event.payload : currentTask.result,
        error: state === 'succeeded' ? null : {
          code: String(event.payload.code ?? state), message: String(event.payload.message ?? '任务未完成。'),
          retryable: event.payload.retryable === true,
          field: typeof event.payload.field === 'string' ? event.payload.field : undefined,
          lastCompletedStepId: typeof event.payload.lastCompletedStepId === 'string' ? event.payload.lastCompletedStepId : undefined,
          checks: Array.isArray(event.payload.checks) ? event.payload.checks : undefined,
        },
      };
      taskRef.current = finished;
      setTask(finished);
      const showError = (reason: unknown) => {
        if (selection === selectedToken.current && taskRef.current?.taskId === event.taskId) setError(errorMessage(reason));
      };
      if ((state === 'succeeded' && currentTask.kind === 'script') || currentTask.kind === 'record' || handoffTaskName(currentTask) === 'render') {
        void refreshProject(currentTask.projectId).catch(showError);
      }
      setActivity((current) => current.map((item) => item.status === 'running' ? { ...item, status: state === 'failed' || state === 'interrupted' ? 'failed' : 'done' } : item));
      if (state === 'succeeded' && currentTask?.conversationId) {
        if (currentTask.purpose === 'requirements') setBuildStep('review');
        void refreshMessages(currentTask.projectId, currentTask.conversationId).catch(showError);
        if (typeof event.payload.sourceArtifactId === 'string') {
          setPublishedSourceId(event.payload.sourceArtifactId);
          setBuildStep('preview');
          void refreshProject(currentTask.projectId).catch(showError);
        }
      } else if (state === 'failed' || state === 'interrupted') {
        const payload = event.payload as { message?: unknown };
        if (typeof payload.message === 'string') setError(payload.message);
      }
      setWaitingInput(null);
      if (state === 'cancelled' && currentTask.kind !== 'record') setError('本轮任务已停止。');
    }
  }, [refreshMessages, refreshProject]);

  useTaskEvents(task && (!handoffTaskName(task) || isTaskActive(task.state)) ? task.taskId : null, onTaskEvent);

  useEffect(() => {
    if (task?.kind !== 'record' || task.state !== 'succeeded') return;
    const renderId = (task.result as { renderTaskId?: string } | null)?.renderTaskId;
    if (!renderId) return;
    let alive = true;
    const selection = selectedToken.current;
    void api.getTask(renderId).then((render) => {
      if (!alive || selection !== selectedToken.current || taskRef.current?.taskId !== task.taskId) return;
      taskRef.current = render;
      setTask(render);
      setActivity([]);
      if (render.endedAt) return refreshProject(render.projectId);
    }).catch((reason) => { if (alive && selection === selectedToken.current) setError(errorMessage(reason)); });
    return () => { alive = false; };
  }, [task, refreshProject]);

  useEffect(() => {
    let alive = true;
    void api.listProjects().then(async (items) => {
      if (!alive) return;
      setProjects(items);
      const initialId = new URLSearchParams(location.search).get('project');
      if (initialId && items.some((item) => item.id === initialId)) await selectProject(initialId);
    }).catch((reason) => { if (alive) setError(errorMessage(reason)); });
    return () => { alive = false; };
  }, []);

  async function selectProject(projectId: string) {
    if (project?.id === projectId) {
      setMenuOpen(false);
      return;
    }
    const token = ++selectedToken.current;
    setSelectedScopeId('');
    setPreviewScopeId('');
    setScopeDraft(false);
    setBuildStep(null);
    setScopeJump(null);
    setProject(null);
    setView('build');
    setMenuOpen(false);
    setSubmitting(true);
    taskRef.current = null;
    setError('');
    setTask(null);
    setWaitingInput(null);
    setActivity([]);
    setMessages([]);
    setPublishedSourceId(null);
    setInitialFiles([]);
    setAttachmentProgress('');
    setDraft('');
    try {
      const selected = await api.getProject(projectId);
      if (token !== selectedToken.current) return;
      setProject(selected);
      setRequirementDraft(selected.brief);
      updateAddress(selected.id);
      await refreshMessages(selected.id, selected.currentConversationId);
      if (selected.activeTasks[0]) {
        const activeTask = await api.getTask(selected.activeTasks[0]);
        if (token === selectedToken.current && activeTask.projectId === projectId) {
          if (activeTask.purpose === 'plan') {
            setProposalIds((current) => ({ ...current, [projectId]: activeTask.taskId }));
          }
          taskRef.current = activeTask;
          setTask(activeTask);
          if (activeTask.kind === 'record' || handoffTaskName(activeTask) === 'render') setView('handoff');
          if (activeTask.endedAt && handoffTaskName(activeTask) === 'render') await refreshProject(projectId);
        }
      }
    } catch (reason) {
      if (token === selectedToken.current) setError(errorMessage(reason));
    } finally {
      if (token === selectedToken.current) setSubmitting(false);
    }
  }

  function newProject() {
    selectedToken.current++;
    setSelectedScopeId('');
    setPreviewScopeId('');
    setScopeDraft(false);
    setBuildStep(null);
    setScopeJump(null);
    taskRef.current = null;
    setSubmitting(false);
    setProject(null);
    setMessages([]);
    setPublishedSourceId(null);
    setInitialFiles([]);
    setAttachmentProgress('');
    setTask(null);
    setWaitingInput(null);
    setActivity([]);
    setDraft('');
    setRequirementDraft('');
    setError('');
    setMenuOpen(false);
    setView('build');
    updateAddress(null);
  }

  async function deleteProject(item: Project) {
    if (deletingProject) return;
    setDeletingProject(true);
    setDeleteError('');
    try {
      await api.deleteProject(item.id);
      setProjects((current) => current.filter(({ id }) => id !== item.id));
      setProjectToDelete(null);
      setMenuOpen(false);
      if (project?.id === item.id) newProject();
    } catch (reason) {
      setDeleteError(errorMessage(reason));
    } finally {
      setDeletingProject(false);
    }
  }

  async function submitMessage(text: string, currentProject: Project, conversationId?: string | null,
    purpose: 'discuss' | 'requirements' | 'system' = 'discuss', scopeToken?: string, scopeAnswers?: ScopeAnswer[]): Promise<boolean> {
    const selection = selectedToken.current;
    const requestId = crypto.randomUUID();
    setSubmitting(true);
    setError('');
    setActivity([{ callId: null, label: '消息已提交', status: 'running' }]);
    try {
      const accepted = await api.postMessage(currentProject.id, {
        requestId,
        ...(conversationId ? { conversationId } : {}),
        purpose,
        text,
        ...(scopeToken ? { scopeToken } : {}),
        ...(scopeAnswers ? { scopeAnswers } : {}),
      });
      const updatedProject = { ...currentProject, currentConversationId: accepted.conversationId };
      if (selection !== selectedToken.current) return false;
      setProject(updatedProject);
      setProjects((items) => [updatedProject, ...items.filter((item) => item.id !== updatedProject.id)]);
      await refreshMessages(currentProject.id, accepted.conversationId);
      const nextTask = await api.getTask(accepted.taskId);
      if (selection !== selectedToken.current) return false;
      taskRef.current = nextTask;
      setTask(nextTask);
      setActivity([{ callId: null, label: '已发送给 Codex', status: 'running' }]);
      return true;
    } catch (reason) {
      if (selection !== selectedToken.current) return false;
      setError(errorMessage(reason));
      setActivity((items) => items.map((item) => item.status === 'running' ? { ...item, status: 'failed' } : item));
      return false;
    } finally {
      if (selection === selectedToken.current) setSubmitting(false);
    }
  }

  async function startHandoff(start: () => Promise<{ taskId: string }>) {
    const selection = selectedToken.current;
    const projectId = project?.id;
    setSubmitting(true);
    setError('');
    setWaitingInput(null);
    setActivity([]);
    try {
      const { taskId } = await start();
      if (selection !== selectedToken.current) return;
      const next = await api.getTask(taskId);
      if (selection !== selectedToken.current || next.projectId !== projectId) return;
      taskRef.current = next;
      setTask(next);
      if (next.endedAt && handoffTaskName(next) === 'render') await refreshProject(next.projectId);
      if (next.conversationId) {
        void refreshMessages(next.projectId, next.conversationId).catch((reason) => {
          if (selection === selectedToken.current && taskRef.current?.taskId === taskId) setError(errorMessage(reason));
        });
      }
      return taskId;
    } finally {
      if (selection === selectedToken.current) setSubmitting(false);
    }
  }

  function updatePlanDraft(projectId: string, update: (previous: LocalPlanDraft | null) => LocalPlanDraft | null) {
    setPlanDrafts((current) => {
      const next = { ...current };
      const draft = update(current[projectId] ?? null);
      if (draft) next[projectId] = draft;
      else delete next[projectId];
      return next;
    });
  }

  async function uploadAttachment(file: File, currentProject: Project) {
    const selection = selectedToken.current;
    setSubmitting(true);
    setError('');
    try {
      const accepted = await api.uploadAttachment(currentProject.id, file);
      const next = await api.getTask(accepted.taskId);
      if (selection !== selectedToken.current) return;
      setTask(next);
      taskRef.current = next;
    } catch (reason) {
      if (selection === selectedToken.current) setError(errorMessage(reason));
    } finally {
      if (selection === selectedToken.current) setSubmitting(false);
    }
  }

  async function startDiscussion(event: FormEvent) {
    event.preventDefault();
    const requirement = requirementDraft.trim();
    if (submitting || isTaskActive(task?.state) || (!requirement && !initialFiles.length)) return;
    const selection = selectedToken.current;
    const files = initialFiles;
    const firstLine = requirement.split(/[\r\n]/, 1)[0]?.trim();
    const firstFileName = files[0]?.name.replace(/\.[^.]+$/, '').trim();
    const title = Array.from(firstLine || firstFileName || '演示项目').slice(0, 32).join('');
    const projectBrief = requirement || attachmentBrief;
    const firstMessage = files.length && requirement ? `请结合已上传的参考材料。\n\n${requirement}` : projectBrief;
    setSubmitting(true);
    setError('');
    setBuildStep('input');
    try {
      const created = await api.createProject({ title, brief: projectBrief, scopeReview: true });
      if (selection !== selectedToken.current) return;
      setRequirementDraft(projectBrief);
      setInitialFiles([]);
      setProject(created);
      setProjects((items) => [created, ...items.filter((item) => item.id !== created.id)]);
      updateAddress(created.id);
      if (files.length) {
        setDraft(firstMessage);
        const failures: string[] = [];
        for (const [index, file] of files.entries()) {
          setAttachmentProgress(`正在上传并提取 ${index + 1}/${files.length} · ${file.name}`);
          let accepted: Awaited<ReturnType<typeof api.uploadAttachment>>;
          try {
            accepted = await api.uploadAttachment(created.id, file);
          } catch (reason) {
            if (selection !== selectedToken.current) return;
            failures.push(`${file.name}（${errorMessage(reason)}）`);
            continue;
          }
          if (selection !== selectedToken.current) return;
          let extraction = await api.getTask(accepted.taskId);
          if (selection !== selectedToken.current) return;
          taskRef.current = extraction;
          setTask(extraction);
          while (isTaskActive(extraction.state)) {
            await new Promise((resolve) => setTimeout(resolve, 250));
            if (selection !== selectedToken.current) return;
            extraction = await api.getTask(accepted.taskId);
            if (selection !== selectedToken.current) return;
          }
          taskRef.current = null;
          setTask(null);
          if (extraction.state !== 'succeeded') {
            failures.push(`${file.name}（${extraction.error?.message ?? '附件提取未完成。'}）`);
            if (extraction.state === 'cancelled') break;
          }
        }
        if (failures.length) {
          setError(`附件未处理完成。请检查 ${failures.join('、')}，补传后可发送保留的对话草稿。`);
          return;
        }
      }
      if (await submitMessage(firstMessage, created, undefined, 'requirements') && files.length && selection === selectedToken.current) setDraft('');
    } catch (reason) {
      if (selection === selectedToken.current) setError(errorMessage(reason));
    } finally {
      if (selection === selectedToken.current) {
        setAttachmentProgress('');
        setSubmitting(false);
      }
    }
  }

  async function sendMessage(event: FormEvent) {
    event.preventDefault();
    const text = draft.trim();
    if (!project || submitting || isTaskActive(task?.state) || !text) return;
    setDraft('');
    await submitMessage(text, project, project.currentConversationId);
  }

  async function cancelTask() {
    if (!task || task.state === 'cancelling') return;
    const selection = selectedToken.current;
    try {
      const updated = await api.cancelTask(task.taskId);
      if (selection !== selectedToken.current || taskRef.current?.taskId !== updated.taskId
        || !isTaskActive(taskRef.current.state)) return;
      setTask(updated);
      taskRef.current = updated;
      if (updated.state === 'cancelling') setError('正在停止当前任务…');
    } catch (reason) {
      if (selection === selectedToken.current) setError(errorMessage(reason));
    }
  }

  async function respondInput(value: { requestId: string; choice?: string; text?: string; response?: Record<string, unknown> }) {
    if (!task) return;
    const selection = selectedToken.current;
    setSubmitting(true);
    try {
      const updated = await api.respondInput(task.taskId, value);
      if (selection !== selectedToken.current || taskRef.current?.taskId !== updated.taskId
        || !isTaskActive(taskRef.current.state)) return;
      setTask(updated);
      taskRef.current = updated;
      setWaitingInput(null);
      setError('');
    } catch (reason) {
      if (selection === selectedToken.current) setError(errorMessage(reason));
    } finally {
      if (selection === selectedToken.current) setSubmitting(false);
    }
  }

  async function saveBrief(event: FormEvent) {
    event.preventDefault();
    if (!project || isTaskActive(task?.state)) return;
    const selection = selectedToken.current;
    setSubmitting(true);
    try {
      const updated = await api.patchProject(project.id, { brief: requirementDraft });
      if (selection !== selectedToken.current) return;
      setRequirementDraft(updated.brief);
      setProject(updated);
      setProjects((items) => [updated, ...items.filter((item) => item.id !== updated.id)]);
      setError('');
    } catch (reason) {
      if (selection === selectedToken.current) setError(errorMessage(reason));
    } finally {
      if (selection === selectedToken.current) setSubmitting(false);
    }
  }

  async function analyzeProject(current: Project) {
    if (scopeDraft || submitting || isTaskActive(task?.state)) return;
    const selection = selectedToken.current;
    setError('');
    setSubmitting(true);
    if (scope?.enabled !== true) setBuildStep('input');
    try {
      if (requirementDraft !== current.brief) {
        current = await api.patchProject(current.id, { brief: requirementDraft });
        if (selection !== selectedToken.current) return;
        setProject(current);
        setRequirementDraft(current.brief);
      }
      await submitMessage('请重新分析项目描述、参考材料、对话以及当前需求对应表。只返回新增或确需修正的条目，修正已有条目时保留原条目 ID，并按最新信息补全待确认项。',
        current, current.currentConversationId, 'requirements');
    } catch (reason) {
      if (selection === selectedToken.current) setError(errorMessage(reason));
    } finally {
      if (selection === selectedToken.current) setSubmitting(false);
    }
  }

  function answerScopeQuestions(answers: ScopeAnswer[]) {
    if (!project || !scope || scopeDraft || submitting || isTaskActive(task?.state)) return;
    void submitMessage('请根据本批补充信息更新需求表。', project, project.currentConversationId, 'requirements', scope.editToken, answers);
  }

  async function generateSystem(token: string) {
    if (!project) return;
    const selection = selectedToken.current;
    setPreviewScopeId('');
    setBuildStep('preview');
    const sent = await submitMessage(draft.trim() || '请按已确认的需求对应表生成演示系统和录制方案初稿。',
      project, project.currentConversationId, 'system', token);
    if (sent && selection === selectedToken.current) setDraft('');
  }

  function showPreview(requirementId: string) {
    if (requirementId) setSelectedScopeId(requirementId);
    setPreviewScopeId(requirementId);
    setBuildStep('preview');
  }

  const active = isTaskActive(task?.state);
  const changed = Boolean(project && requirementDraft !== project.brief);
  const scoped = scope?.enabled === true;
  const modernBuild = !project || scope?.enabled !== false;
  const inputWorking = submitting || Boolean(attachmentProgress) || (active && task?.purpose === 'requirements');
  const step = !project ? 'input' : buildStep ?? (active && task?.purpose === 'requirements' ? 'input'
    : active && task?.purpose === 'system' ? 'preview'
    : projectSource && (!scoped || scope?.confirmed) ? 'preview' : 'review');
  const generating = step === 'preview' && (submitting || (active && task?.purpose === 'system'));
  const stalePreview = Boolean(projectSource && scoped && (changed || scopeDraft || !scope?.confirmed || scope?.publishedToken !== scope?.editToken));
  const matchingTarget = !stalePreview && scope?.confirmed ? scope.previewTargets[previewScopeId] : undefined;
  const canOpenPreview = Boolean(projectSource || step === 'preview');

  return <div className="studio">
    <aside className="sidebar">
      <div className="brand"><span className="brand-icon"><ScanLine size={24} /><Sparkles size={10} /></span>AI Demo Studio</div>
      <div className="project-switch">
        <button className="project-button" onClick={() => setMenuOpen(!menuOpen)} aria-expanded={menuOpen}
          onKeyDown={(event) => { if (event.key === 'Escape') setMenuOpen(false); }}>
          <span>{project?.title || '新建项目'}</span><ChevronDown size={16} />
        </button>
        {menuOpen && <div className="projects">
          <button onClick={newProject}><Plus size={15} /> 新建项目</button>
          {projects.map((item) => <div className="project-menu-row" key={item.id}>
            <button onClick={() => void selectProject(item.id)}>
              <span>{item.title}</span><small>{item.stage === 'requirements' ? '需求阶段' : item.stage}</small>
            </button>
            <button className="project-delete" aria-label={`删除项目 ${item.title}`} title="删除项目"
              onClick={() => { setDeleteError(''); setProjectToDelete(item); }}><Trash2 size={15} /></button>
          </div>)}
        </div>}
      </div>
      <nav aria-label="工作台">
        <button className={view === 'build' ? 'nav-item active' : 'nav-item'} onClick={() => setView('build')}
          aria-current={view === 'build' ? 'page' : undefined}><Layers3 size={20} /> 需求与预览</button>
        <button className={view === 'handoff' ? 'nav-item active' : 'nav-item'} onClick={() => setView('handoff')}
          aria-current={view === 'handoff' ? 'page' : undefined}><Film size={20} /> 录制与审片</button>
        <button className={view === 'settings' ? 'nav-item active' : 'nav-item'} onClick={() => setView('settings')}
          aria-current={view === 'settings' ? 'page' : undefined}><Settings size={20} /> 设置</button>
      </nav>
      <div className="local"><i />本地工作台</div>
    </aside>

    <dialog ref={deleteDialog} className="project-delete-dialog" aria-labelledby="project-delete-title"
      aria-describedby="project-delete-description" onCancel={(event) => {
        event.preventDefault();
        if (!deletingProject) setProjectToDelete(null);
      }}>
      <h2 id="project-delete-title">删除项目</h2>
      <p id="project-delete-description">将永久删除「{projectToDelete?.title}」及其全部项目文件。此操作无法撤销。</p>
      {deleteError && <p className="notice" role="alert">{deleteError}</p>}
      <div className="project-delete-actions">
        <button type="button" className="button secondary" disabled={deletingProject}
          onClick={() => setProjectToDelete(null)}>取消</button>
        <button type="button" className="button project-delete-confirm" disabled={deletingProject || !projectToDelete}
          onClick={() => { if (projectToDelete) void deleteProject(projectToDelete); }}>
          {deletingProject ? '正在删除…' : '删除项目'}
        </button>
      </div>
    </dialog>

    <main className="workspace">
      <header className="page-header">
        <h1>{view === 'build' ? '需求与预览' : view === 'settings' ? '设置' : '录制与审片'}</h1>
        <span className="agent"><span />本机 Codex</span>
      </header>
      <div className="build-view" hidden={view !== 'build'}>
        {(error || task?.error?.message) && <div className="notice" role="alert"><CircleAlert size={18} />{error || task?.error?.message}</div>}
        <nav className="scope-progress" aria-label="生成进度">
          {buildSteps.map(([id, label], index) => {
            const done = id === 'input' ? Boolean(project && (scope?.items.length || projectSource))
              : id === 'review' && Boolean(scope?.confirmed && !scopeDraft && !changed);
            return <button key={id} type="button" aria-current={id === step ? 'step' : undefined}
              disabled={(!project && id !== 'input') || (id === 'preview' && !canOpenPreview) || (id !== step && (inputWorking || generating))}
              onClick={() => setBuildStep(id)}><span aria-hidden="true">{done ? '✓' : index + 1}</span>{label}</button>;
          })}
        </nav>
        <section className="panel requirements demand-input" hidden={step !== 'input'} aria-labelledby="demand-heading">
          <div className="demand-content">
            <h2 id="demand-heading">{inputWorking ? '正在整理需求' : '这次要演示什么？'}</h2>
            <p>{attachmentProgress || (inputWorking ? '正在准备需求条目和需要你确认的问题。'
              : '填写文字、添加参考材料，或两者一起提供。')}</p>
            {inputWorking ? <progress aria-label="正在整理需求" /> : <form id="brief" onSubmit={(event) => {
              if (!project) void startDiscussion(event);
              else if (scoped) { event.preventDefault(); void analyzeProject(project); }
              else void saveBrief(event);
            }}>
              <div className="form-row">
                <label htmlFor="requirement">演示需求</label>
                {!project && <button className="text-button" type="button" onClick={() => setRequirementDraft(exampleBrief)}>填入示例</button>}
              </div>
              <textarea id="requirement" value={requirementDraft} maxLength={project ? 12000 : 6000}
                disabled={active} placeholder="例如：展示如何填写访客预约、保存并查询预约记录。"
                onChange={(event) => setRequirementDraft(event.target.value)} />
              {project ? <div className="demand-attachment">
                <div><strong>参考材料</strong><small>在项目材料中添加或查看附件。</small></div>
                <button type="button" className="button secondary" onClick={() => {
                  if (!projectContext.current) return;
                  projectContext.current.open = true;
                  const materials = projectContext.current.querySelector<HTMLDetailsElement>('.brief-details');
                  if (materials) materials.open = true;
                  materials?.scrollIntoView({ block: 'nearest' });
                  materials?.querySelector('summary')?.focus();
                }}>查看材料</button>
              </div> : <>
                <div className="demand-attachment">
                  <div><strong>参考材料</strong><small id="initial-attachment-formats">PDF、DOCX、TXT、Markdown、JSON、CSV · 单个文件最大 20 MiB</small></div>
                  <label className="button secondary file-pick">添加材料
                    <input id="initial-attachments" type="file" multiple accept={attachmentAccept}
                      aria-describedby="initial-attachment-formats" onChange={(event) => {
                        const picked = Array.from(event.currentTarget.files ?? []);
                        event.currentTarget.value = '';
                        const oversized = picked.filter((file) => file.size > 20 * 1024 * 1024);
                        setError(oversized.length ? `文件超过 20 MiB：${oversized.map((file) => file.name).join('、')}` : '');
                        setInitialFiles((previous) => [...previous, ...picked.filter((file) => file.size <= 20 * 1024 * 1024 &&
                          !previous.some((item) => item.name === file.name && item.size === file.size && item.lastModified === file.lastModified))]);
                      }} />
                  </label>
                </div>
                {initialFiles.length > 0 && <ul className="initial-files" aria-label="已选择的参考材料">{initialFiles.map((file, index) =>
                  <li key={index}><span>{file.name}</span>
                    <button className="text-button" type="button" aria-label={`移除 ${file.name}`}
                      onClick={() => setInitialFiles((files) => files.filter((_, position) => position !== index))}>移除</button>
                  </li>)}</ul>}
              </>}
            </form>}
          </div>
          <footer className="workbench-footer">
            <small role="status">{inputWorking ? '分析完成后会进入确认范围。' : scopeDraft ? '请先到确认范围保存需求草稿。'
              : project && !scoped ? '保存后，可以开启需求确认或在项目对话中继续。' : '生成系统前，你可以逐项确认演示范围。'}</small>
            {inputWorking ? active && <button type="button" className="button primary" disabled={task?.state === 'cancelling'}
              onClick={() => void cancelTask()}>{task?.state === 'cancelling' ? '正在停止' : '停止任务'}</button>
              : <button type="submit" form="brief" className="button primary"
                disabled={active || scopeDraft || (!requirementDraft.trim() && !initialFiles.length) || Boolean(project && !scoped && !changed)}>
                {project ? scoped ? scope.items.length ? '重新分析需求' : '分析需求' : '保存需求' : '分析需求'}</button>}
          </footer>
        </section>
        <div hidden={step !== 'review'}>
          {project && scope ? <ScopePanel key={project.id} projectId={project.id} scope={scope} plan={mappedPlan}
            busy={active || submitting}
            analysisStatus={task?.purpose === 'requirements' && task.state === 'succeeded'
              ? '本轮需求分析已完成；如果表格未变化，表示没有发现需要新增或更正的条目。' : undefined}
            briefChanged={changed} hasSource={Boolean(projectSource)} selectedId={selectedScopeId}
            onSelect={setSelectedScopeId} onPreview={showPreview} onDraftChange={setScopeDraft} onSaved={(next) => {
              setScopeData((previous) => ({ id: project.id, scope: next, plan: previous?.id === project.id ? previous.plan : null }));
              void refreshProject(project.id).catch((reason) => setError(errorMessage(reason)));
            }}
            onAnalyze={() => void analyzeProject(project)} onAnswers={answerScopeQuestions} onGenerate={(token) => void generateSystem(token)}
            onSteps={(id) => { setSelectedScopeId(id); setScopeJump({ id }); setView('handoff'); }} />
            : <section className="panel empty-stage" role="status">{error ? '需求范围暂时无法加载。' : '正在读取需求范围…'}</section>}
          {changed && <p className="draft-note">填写的需求有未保存修改。<button type="button" className="text-button"
            onClick={() => setBuildStep('input')}>返回填写需求</button></p>}
        </div>
        {step === 'preview' && project && view === 'build' && <section className="panel stage" aria-labelledby="preview">
          {(stalePreview || (generating && projectSource)) && <p className="preview-version" role="status">
            {generating ? '正在生成新内容，可以继续查看上一版。'
              : '当前展示上一版。确认最新需求范围后，才能更新演示系统。'}</p>}
          {projectSource ? <SourcePreview key={project.id + '/' + projectSource} projectId={project.id} sourceId={projectSource}
            styleLabel={demoUiPresetLabel(project.sourceUiPreset)}
            autoOpen={scoped || publishedSourceId === projectSource}
            target={matchingTarget}
            requirement={matchingTarget ? previewRequirement?.text : undefined}
            blocked={task?.kind === 'record' && active
              || Boolean(project.latestRecordingTaskId && project.activeTasks.includes(project.latestRecordingTaskId))} /> : <>
            <div className="panel-head"><h2 id="preview">系统预览</h2></div>
            <div className="empty-stage">
              <div className="stage-icon">{generating ? <LoaderCircle className="spin" size={34} /> : <Monitor size={34} />}</div>
              <strong>{generating ? '正在生成系统与录制方案初稿' : '系统预览尚未就绪'}</strong>
              {generating && task?.uiPreset && <small>本次风格　{demoUiPresetLabel(task.uiPreset)}</small>}
              <span>{generating ? '完成后，可在这里试用演示系统。' : '可以按已确认的范围重新生成。'}</span>
            </div>
          </>}
          <footer className="workbench-footer">
            <button type="button" className="text-button" disabled={generating}
              onClick={() => setBuildStep('review')}>查看需求范围</button>
            {generating ? active && <button type="button" className="button primary" disabled={task?.state === 'cancelling'}
              onClick={() => void cancelTask()}>{task?.state === 'cancelling' ? '正在停止' : '停止任务'}</button>
              : projectSource ? <button type="button" className="button primary"
                onClick={() => { setScopeJump({ id: '' }); setView('handoff'); }}>{stalePreview ? '查看上一版录制方案' : '查看录制方案'}</button>
              : scope?.confirmed && !scopeDraft && !changed && <button type="button" className="button primary"
                onClick={() => void generateSystem(scope.editToken)}>重新生成</button>}
          </footer>
        </section>}
        {project && <details key={project.id} ref={projectContext} className="panel requirements project-context"
          open={waitingInput || attachmentProgress || (error && draft) || scope?.enabled === false ? true : undefined}>
          <summary>项目对话与材料</summary>
          <Conversation messages={messages} task={task} activity={activity} waitingInput={waitingInput} submitting={submitting} activityOpen={activityOpen}
            onActivityOpenChange={setActivityOpen} draft={draft} onDraftChange={setDraft}
            onSend={sendMessage} onCancel={() => void cancelTask()} onRespondInput={(value) => void respondInput(value)} />
          <Attachments key={project.id} projectId={project.id} task={task} busy={submitting || active}
            onUpload={(file) => void uploadAttachment(file, project)}
            onOrganize={() => {
              if (scopeDraft) { setBuildStep('review'); return; }
              void analyzeProject(project);
            }} />
        </details>}
      </div>
      {view === 'build' ? null : view === 'settings' ? <SettingsPanel project={project} busy={active || submitting} onProjectChange={(updated) => {
        if (updated.id !== project?.id) return;
        setProject(updated);
        setProjects((items) => items.map((item) => item.id === updated.id ? updated : item));
        void refreshMessages(updated.id, updated.currentConversationId).catch((reason) => setError(errorMessage(reason)));
      }} /> : !project && <section className="panel">
        <p className="handoff-body">请先在需求与预览中创建或选择项目。</p>
      </section>}
      {project && <HandoffPanel key={project.id} project={project} hidden={view !== 'handoff'}
        busy={submitting || active} task={handoffTaskName(task) ? task : null}
        local={planDrafts[project.id] ?? null} updateLocal={updatePlanDraft}
        proposalId={proposalIds[project.id]} rememberProposal={(projectId, taskId) =>
          setProposalIds((current) => ({ ...current, [projectId]: taskId }))}
        taskProgress={activity.at(-1)?.label} taskError={error}
        scopeJump={scopeJump} scopeTitle={scopeJump?.id ? chosenRequirement?.text : undefined}
        onReturnScope={() => { setBuildStep('review'); setView('build'); requestAnimationFrame(() => document.getElementById('scope-heading')?.scrollIntoView({ block: 'nearest' })); }}
        startTask={startHandoff} onReviewed={() => refreshProject(project.id)}
        taskControls={<>
          {waitingInput && task?.purpose === 'plan' && <button type="button" className="text-button"
            onClick={() => setView('build')}>前往需求讨论处理人工输入</button>}
          {active && <button type="button" className="text-button" onClick={() => void cancelTask()}
            disabled={task?.state === 'cancelling'}>停止任务</button>}
        </>} />}
    </main>
  </div>;
}

function Attachments({ projectId, task, busy, onUpload, onOrganize }: {
  projectId: string; task: Task | null; busy: boolean; onUpload: (file: File) => void; onOrganize: () => void;
}) {
  const [items, setItems] = useState<Attachment[]>([]);
  const [error, setError] = useState('');
  useEffect(() => {
    let alive = true;
    void api.listAttachments(projectId).then((attachments) => { if (alive) setItems(attachments); })
      .catch((reason) => { if (alive) setError(errorMessage(reason)); });
    return () => { alive = false; };
  }, [projectId, task?.taskId, task?.state, busy]);
  return <details className="brief-details">
    <summary>参考材料{items.length ? `（${items.length}）` : ''}</summary>
    <div className="handoff-body settings-body">
      {error && <p role="alert">{error}</p>}
      <label>上传参考文件<input type="file" accept={attachmentAccept} disabled={busy} onChange={(event) => {
        const file = event.currentTarget.files?.[0];
        event.currentTarget.value = '';
        if (file) onUpload(file);
      }} /></label>
      {items.length > 0 && <ul>{items.map((item) => <li key={item.id}>
        <a href={`/api/v1/artifacts/${encodeURIComponent(item.id)}/content?projectId=${encodeURIComponent(projectId)}&download=1`}>
          {item.metadata?.name ?? item.id}
        </a> · {item.extractionState === 'succeeded' ? '已提取' : item.extractionError?.message ?? '等待提取'}
      </li>)}</ul>}
      <button type="button" className="text-button" disabled={busy || !items.some((item) => item.extractionState === 'succeeded')}
        onClick={onOrganize}>整理附件需求</button>
    </div>
  </details>;
}

createRoot(document.getElementById('root')!).render(<App />);
