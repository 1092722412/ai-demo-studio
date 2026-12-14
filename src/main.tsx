import { createRoot } from 'react-dom/client';
import { Fragment, useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import {
  ArrowUp, ChevronDown, CircleAlert, CircleCheck, FolderDown, LoaderCircle,
  MessageSquare, Monitor, Plus, ScanLine, Settings, Sparkles, Square, Trash2, X,
} from 'lucide-react';
import { api, isTaskActive } from './api';
import { demoUiPresetLabel } from '../shared/demo-ui-presets.mjs';
import type { AiMessageRequest, Attachment, Connection, Message, NewProjectConnection, OperationPlan, Plan, Playback, Project, ProjectScope, ScopeAnswer, Task, TaskEvent } from './api';
import { AiInputDialog } from './AiInputDialog';
import type { AiInputView } from './AiInputDialog';
import { ProjectTemplateDialog, readProjectTemplates } from './ProjectTemplateDialog';
import { RunTraceDialog, type RunTraceView } from './RunTraceDialog';
import { SettingsPanel } from './SettingsPanel';
import { HandoffPanel, handoffTaskName, type HandoffTab } from './HandoffPanel';
import { useTaskEvents } from './useTaskEvents';
import { ScopePanel, incomplete } from './ScopePanel';
import { StoryboardPanel } from './StoryboardPanel';
import './style.css';

type Activity = { callId: string | null; label: string; status: 'running' | 'done' | 'failed'; detail?: string };
type View = 'build' | 'handoff';
const workspacePanels = [['review', '确认范围'], ['storyboard', '需求样片'], ['preview', '系统预览']] as const;
type WorkspacePanel = typeof workspacePanels[number][0];
type WaitingInput = {
  requestId: string;
  description: string;
  options: string[];
  choices?: Array<{ id: string; label: string }>;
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
  messages, task, activity, waitingInput, submitting, draft, onDraftChange, onSend, onCancel, onRespondInput, onViewInput, onViewTrace,
  composingFirst, hasInitialFiles, composeExtras, blocked, progress, brief, stopRequested, agentName, liveReply,
  handoff, playback, currentVideoId, onSeek,
}: {
  messages: Message[];
  task: Task | null;
  activity: Activity[];
  waitingInput: WaitingInput | null;
  submitting: boolean;
  draft: string;
  onDraftChange: (text: string) => void;
  onSend: (event: FormEvent) => void;
  onViewInput: (taskId: string) => void;
  onViewTrace: (taskId: string) => void;
  onCancel: () => void;
  onRespondInput: (value: { requestId: string; choice?: string; text?: string; response?: Record<string, unknown> }) => void;
  composingFirst: boolean;
  hasInitialFiles: boolean;
  composeExtras?: ReactNode;
  blocked: boolean;
  progress: string;
  brief?: string;
  stopRequested: boolean;
  agentName: string;
  liveReply: string;
  handoff?: boolean;
  playback?: Playback;
  currentVideoId?: string | null;
  onSeek?: (position: Playback) => void;
}) {
  const log = useRef<HTMLDivElement>(null);
  const [permissionChoice, setPermissionChoice] = useState('');
  const [permissionAnswers, setPermissionAnswers] = useState<Record<string, string>>({});
  useEffect(() => {
    setPermissionChoice('');
    setPermissionAnswers({});
  }, [waitingInput?.requestId]);
  const active = isTaskActive(task?.state);
  const canStop = active && !stopRequested;
  const latestMessageId = messages.at(-1)?.id;
  const showBrief = brief && !messages.some(({ role, text }) =>
    role === 'user' && (text === brief || text.endsWith('\n\n' + brief)));
  const showActivity = task?.kind === 'ai' && activity.length > 0 && !stopRequested;
  const activityMessageId = showActivity ? messages.find(({ role, taskId }) => role === 'user' && taskId === task.taskId)?.id : undefined;
  const inlineActivity = showActivity && <details key={task.taskId} className="activity">
    <summary>
      <ChevronDown size={14} aria-hidden="true" />
      <span>{canStop ? activity.at(-1)?.label : '调用过程'}</span>
      <small>{activity.length} 条</small>
    </summary>
    <ul>{activity.map((event, index) => <li key={event.callId || `${event.label}-${index}`}>
      {event.status === 'running' ? <span className="activity-dot" aria-hidden="true" /> :
        event.status === 'done' ? <CircleCheck size={15} aria-hidden="true" /> : <CircleAlert size={15} aria-hidden="true" />}
      <span>{event.label}{event.detail && <span className="activity-detail">{event.detail}</span>}</span>
      <small>{event.status === 'running' ? '进行中' : event.status === 'done' ? '完成' : '失败'}</small>
    </li>)}</ul>
  </details>;
  useEffect(() => { if (log.current) log.current.scrollTop = log.current.scrollHeight; }, [latestMessageId, canStop, showActivity]);
  return <div className="conversation">
    <div className="panel-head"><h2><MessageSquare size={17} /> 项目对话</h2></div>
    <div ref={log} className="chat-log" role="log" aria-label="项目对话">
      {!showBrief && !messages.length && !active && <p className="chat-empty">{composingFirst
        ? '描述要演示的业务，或添加参考材料开始。' : handoff ? '在这里询问方案、录制或成片修改。'
          : `在这里和 ${agentName} 讨论需求与演示系统。`}</p>}
      {showBrief && <article className="chat-message user"><strong>项目说明</strong><p>{brief}</p></article>}
      {messages.map((item) => <Fragment key={item.id}>
        <article className={'chat-message ' + item.role}>
          <strong>{item.role === 'user' ? '你' : item.role === 'assistant' ? agentName : '工具'}</strong>
          <p>{item.text}</p>
          {(item.playback || (item.role === 'user' && item.taskId)) && <div className="chat-message-actions">
            {item.playback && <button type="button" className="review-time"
              disabled={item.playback.videoArtifactId !== currentVideoId}
              title={item.playback.videoArtifactId === currentVideoId ? '跳转到成片时间点' : '此时间点对应的成片当前不可播放'}
              aria-label={`跳转到成片 ${playbackTimeLabel(item.playback.timeMs)}`}
              onClick={() => item.playback && onSeek?.(item.playback)}>{playbackTimeLabel(item.playback.timeMs)}</button>}
            {item.role === 'user' && item.taskId && <>
              <button type="button" className="text-button" onClick={() => onViewInput(item.taskId!)}>查看实际 AI 输入</button>
              <button type="button" className="text-button" onClick={() => onViewTrace(item.taskId!)}>查看运行轨迹</button>
            </>}
          </div>}
        </article>
        {item.id === activityMessageId && inlineActivity}
      </Fragment>)}
      {!activityMessageId && inlineActivity}
      {(liveReply || !showActivity) && canStop && task?.state !== 'waiting_input' && <article className="chat-message assistant streaming">
        <strong>{agentName}</strong><p aria-live="polite">{liveReply || '正在处理…'}</p>
      </article>}
    </div>
    <form className="chat-compose" onSubmit={onSend}>
      <textarea aria-label={`给 ${agentName} 的消息`} placeholder={composingFirst ? '这次要演示什么？' : handoff
        ? playback ? '描述要调整的内容…' : '询问方案或录制问题…' : '提出需求、修改意见或问题…'} value={draft}
        onChange={(event) => onDraftChange(event.target.value)} maxLength={6000} rows={2} disabled={canStop || submitting}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
            event.preventDefault();
            if (!active && !submitting && !blocked) event.currentTarget.form?.requestSubmit();
          }
        }} />
      {composeExtras}
      {handoff && playback && <span className="compose-tools"><span className="playback-context">
        当前成片 · {playbackTimeLabel(playback.timeMs)}
      </span></span>}
      <button type={canStop ? 'button' : 'submit'} className="button primary chat-send"
        disabled={!canStop && (active || submitting || blocked || (!draft.trim() && !hasInitialFiles))}
        aria-label={canStop ? '停止本轮' : '发送'} title={canStop ? '停止本轮' : '发送'} onClick={canStop ? onCancel : undefined}>
        {canStop ? <Square size={12} fill="currentColor" aria-hidden="true" /> : <ArrowUp size={20} aria-hidden="true" />}
      </button>
    </form>
    <div role="status" className="chat-send-status">
      {stopRequested ? '' : progress || (task?.state === 'cancelled' ? '本轮已停止。' :
        task?.state === 'waiting_input' ? '任务正在等待人工输入。' :
          blocked ? '请先在右侧保存或结束范围编辑。消息会保留在输入框。' : '')}
    </div>
    {waitingInput && canStop && <form className="permission-input" onSubmit={(event) => {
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
        <option value="">请选择</option>{(waitingInput.choices ?? waitingInput.options.map((option) => ({ id: option, label: option })))
          .map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
      </select></label>}
      <button type="submit" className="button secondary" disabled={submitting}>提交人工输入</button>
    </form>}
  </div>;
}

function playbackTimeLabel(timeMs: number) {
  const seconds = Math.floor(timeMs / 1000);
  return [Math.floor(seconds / 60), seconds % 60].map((part) => String(part).padStart(2, '0')).join(':');
}

function SourcePreview({ projectId, sourceId, autoOpen, blocked, target, requirement, styleLabel, nextAction }: {
  projectId: string; sourceId: string; autoOpen: boolean; blocked: boolean; target?: string; requirement?: string; styleLabel?: string; nextAction?: ReactNode;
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
        <a className="button secondary" href={
          `/api/v1/artifacts/${encodeURIComponent(sourceId)}/content?projectId=${encodeURIComponent(projectId)}&download=1`
        }>下载当前源码</a>
        {nextAction}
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
  const [connections, setConnections] = useState<Connection[]>([]);
  const [connectionListError, setConnectionListError] = useState('');
  const [newProjectConnection, setNewProjectConnection] = useState<NewProjectConnection | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  useEffect(() => {
    let active = true;
    void Promise.all([api.listConnections(), api.readNewProjectConnection()]).then(([items, value]) => {
      if (!active) return;
      setConnections((current) => items.map((item) => {
        const previous = current.find(({ id }) => id === item.id);
        return previous?.updatedAt === item.updatedAt && previous.issue ? { ...item, issue: previous.issue } : item;
      }));
      setNewProjectConnection(value);
      setConnectionListError('');
    }).catch((reason) => { if (active) setConnectionListError(errorMessage(reason)); });
    return () => { active = false; };
  }, [settingsOpen]);
  const [initialFiles, setInitialFiles] = useState<File[]>([]);
  const [attachmentProgress, setAttachmentProgress] = useState('');
  const [messages, setMessages] = useState<Message[]>([]);
  const [publishedSourceId, setPublishedSourceId] = useState<string | null>(null);
  const [task, setTask] = useState<Task | null>(null);
  const [stopRequestId, setStopRequestId] = useState<string | null>(null);
  const [waitingInput, setWaitingInput] = useState<WaitingInput | null>(null);
  const [liveReply, setLiveReply] = useState<{ taskId: string; text: string } | null>(null);
  const [activity, setActivity] = useState<Activity[]>([]);
  const [draft, setDraft] = useState('');
  const [handoffDraft, setHandoffDraft] = useState('');
  const [playback, setPlayback] = useState<Playback | null>(null);
  const [reviewSeek, setReviewSeek] = useState<Playback | null>(null);
  const [view, setView] = useState<View>('build');
  const [handoffTab, setHandoffTab] = useState<HandoffTab>('production');
  const [deliveryOpen, setDeliveryOpen] = useState(false);
  const settingsDialog = useRef<HTMLDialogElement>(null);
  const deliveryDrawer = useRef<HTMLDialogElement>(null);
  const [workspacePanel, setWorkspacePanel] = useState<WorkspacePanel | null>(null);
  const [previewVisited, setPreviewVisited] = useState(false);
  const [seenSourceId, setSeenSourceId] = useState<string | null>(null);
  const [scopeUpdateId, setScopeUpdateId] = useState<string | null>(null);
  const [seenScopeUpdateId, setSeenScopeUpdateId] = useState<string | null>(null);
  const [storyboardUpdateId, setStoryboardUpdateId] = useState<string | null>(null);
  const [seenStoryboardUpdateId, setSeenStoryboardUpdateId] = useState<string | null>(null);
  const [sceneToRefresh, setSceneToRefresh] = useState<string | null>(null);
  const [loadedScopeUpdateId, setLoadedScopeUpdateId] = useState<string | null>(null);
  const [scopeReadError, setScopeReadError] = useState('');
  const [scopeReadAttempt, setScopeReadAttempt] = useState(0);
  const [menuOpen, setMenuOpen] = useState(false);
  const [templates, setTemplates] = useState(readProjectTemplates);
  const [templateId, setTemplateId] = useState('');
  const templateDialog = useRef<HTMLDialogElement>(null);
  const chosenTemplate = templates.find(({ id }) => id === templateId);
  const [projectToDelete, setProjectToDelete] = useState<Project | null>(null);
  const [deletingProject, setDeletingProject] = useState(false);
  const [deleteError, setDeleteError] = useState('');
  const deleteDialog = useRef<HTMLDialogElement>(null);
  const [submitting, setSubmitting] = useState(false);
  const [aiInputView, setAiInputView] = useState<AiInputView | null>(null);
  const [runTraceView, setRunTraceView] = useState<RunTraceView | null>(null);
  const [error, setError] = useState('');
  const [operationPlans, setOperationPlans] = useState<Record<string, OperationPlan>>({});
  const [rehearsalError, setRehearsalError] = useState('');
  const [respondingRehearsal, setRespondingRehearsal] = useState(false);
  const [scopeData, setScopeData] = useState<{ id: string; scope: ProjectScope; plan: Plan | null } | null>(null);
  const [selectedScopeId, setSelectedScopeId] = useState('');
  const [pendingScopeRequest, setPendingScopeRequest] = useState(0);
  const [scopeReveal, setScopeReveal] = useState<{ id: string } | null>(null);
  const [previewScopeId, setPreviewScopeId] = useState('');
  const [scopeDraft, setScopeDraft] = useState(false);
  const [scopeJump, setScopeJump] = useState<{ id: string } | null>(null);
  const selectedToken = useRef(0);
  const taskRef = useRef<Task | null>(null);
  const pendingScene = useRef<{ taskId: string; resolve: (applied: boolean) => void } | null>(null);
  const operationRead = useRef(0);
  const rehearsalDialog = useRef<HTMLDialogElement>(null);

  const scope = scopeData?.id === project?.id ? scopeData?.scope : undefined;
  const mappedPlan = scopeData?.id === project?.id ? scopeData?.plan ?? null : null;
  const chosenRequirement = scope?.items.find((item) => item.id === selectedScopeId);
  const previewRequirement = scope?.items.find((item) => item.id === previewScopeId);
  const projectId = project?.id;
  const projectSource = project?.currentSourceId;
  const projectUpdated = project?.updatedAt;
  const panel = workspacePanel ?? 'review';
  const scopeSyncing = scopeUpdateId !== loadedScopeUpdateId && Boolean(scopeUpdateId);
  const analysisDone = task?.purpose === 'requirements' ? task.endedAt : null;
  const operationPlan = projectId ? operationPlans[projectId] ?? null : null;
  const rehearsalConfirmation = task?.state === 'waiting_input' && task.phase === 'rehearsal_consent'
    ? task.waitingInput?.confirmationId : undefined;

  const storeOperationPlan = useCallback((id: string, snapshot: OperationPlan) => {
    operationRead.current++;
    setOperationPlans((previous) => ({ ...previous, [id]: snapshot }));
  }, []);

  const refreshOperationPlan = useCallback(async (id: string) => {
    const read = ++operationRead.current;
    const selection = selectedToken.current;
    const snapshot = await api.getOperationPlan(id);
    if (read !== operationRead.current || selection !== selectedToken.current) return;
    storeOperationPlan(id, snapshot);
  }, [storeOperationPlan]);

  useEffect(() => {
    if (!projectId || !projectSource) return;
    let alive = true;
    void refreshOperationPlan(projectId).catch((reason) => { if (alive) setError(errorMessage(reason)); });
    return () => { alive = false; };
  }, [projectId, projectSource, refreshOperationPlan]);

  useEffect(() => {
    const dialog = rehearsalDialog.current;
    if (rehearsalConfirmation && dialog && !dialog.open) dialog.showModal();
    if (!rehearsalConfirmation && dialog?.open) dialog.close();
    setRehearsalError('');
  }, [rehearsalConfirmation]);

  useEffect(() => {
    const dialog = deleteDialog.current;
    if (projectToDelete && dialog && !dialog.open) dialog.showModal();
    if (!projectToDelete && dialog?.open) dialog.close();
  }, [projectToDelete]);

  useEffect(() => {
    const pending = sceneToRefresh && pendingScene.current?.taskId === sceneToRefresh ? pendingScene.current : null;
    if (!projectId || (view !== 'build' && !pending)) return;
    let alive = true;
    setScopeReadError('');
    void api.getScope(projectId).then(async (snapshot) => {
      if (!alive) return;
      setScopeData((previous) => ({ id: projectId, scope: snapshot, plan: previous?.id === projectId ? previous.plan : null }));
      setLoadedScopeUpdateId(scopeUpdateId);
      if (pending && pendingScene.current === pending) {
        pendingScene.current = null;
        pending.resolve(true);
      }
      if (snapshot.enabled && projectSource) {
        const plan = await api.getPlan(projectId).catch((reason) => {
          if (alive) setError(errorMessage(reason));
          return null;
        });
        if (alive) setScopeData((previous) => previous?.id === projectId ? { ...previous, plan } : previous);
      }
    }).catch((reason) => {
      if (!alive) return;
      setScopeReadError(errorMessage(reason));
    });
    return () => { alive = false; };
  }, [projectId, projectSource, projectUpdated, view, analysisDone, sceneToRefresh, scopeUpdateId, scopeReadAttempt]);
  useEffect(() => () => {
    pendingScene.current?.resolve(false);
    pendingScene.current = null;
  }, [projectId]);
  useEffect(() => { taskRef.current = task; }, [task]);

  const finishScene = useCallback((taskId: string, succeeded: boolean) => {
    const pending = pendingScene.current;
    if (pending?.taskId !== taskId) return;
    if (succeeded) setSceneToRefresh(taskId);
    else {
      pendingScene.current = null;
      pending.resolve(false);
    }
  }, []);

  useEffect(() => {
    if (!scope || workspacePanel) return;
    setWorkspacePanel(projectSource && (!scope.enabled || (scope.confirmed && scope.publishedToken === scope.editToken))
      ? 'preview' : 'review');
  }, [scope, projectSource, workspacePanel]);

  useEffect(() => {
    if (view !== 'build') return;
    if (panel === 'preview') {
      setPreviewVisited(true);
      if (publishedSourceId) setSeenSourceId(publishedSourceId);
    } else if (panel === 'review' && scopeUpdateId) {
      setSeenScopeUpdateId(scopeUpdateId);
    } else if (panel === 'storyboard' && storyboardUpdateId) {
      setSeenStoryboardUpdateId(storyboardUpdateId);
    }
  }, [view, panel, publishedSourceId, scopeUpdateId, storyboardUpdateId]);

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
    // 录制和后期连续结束时，较早的项目读取可能最后返回。
    const applyUpdate = (current: Project) => current.id === projectId && current.updatedAt <= updated.updatedAt ? updated : current;
    setProject((current) => current && applyUpdate(current));
    setProjects((items) => items.map(applyUpdate));
  }, []);

  // 切换连接只刷新当前项目的会话，保留草稿、预览和审片位置。
  useEffect(() => {
    if (!project || !newProjectConnection || project.connectionId === newProjectConnection.connectionId ||
        submitting || isTaskActive(task?.state)) return;
    const id = project.id;
    let current = true;
    void api.getProject(id).then(async (updated) => {
      if (!current || updated.connectionId === project.connectionId) return;
      const history = await api.listMessages(id, updated.currentConversationId);
      if (!current) return;
      setMessages(history.items);
      setProject(updated);
      setProjects((items) => items.map((item) => item.id === id ? updated : item));
      setError('');
    }).catch((reason) => { if (current) setError(errorMessage(reason)); });
    return () => { current = false; };
  }, [newProjectConnection, project?.id, project?.connectionId, submitting, task?.state]);

  const onTaskEvent = useCallback((event: TaskEvent) => {
    const currentTask = taskRef.current;
    if (currentTask?.taskId !== event.taskId) return;
    if (event.type === 'message.delta') {
      if (event.payload.showText === true && typeof event.payload.text === 'string') {
        const delta = event.payload.text;
        setLiveReply((current) => ({ taskId: event.taskId, text: ((current?.taskId === event.taskId ? current.text : '') + delta).slice(0, 30000) }));
      }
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
    } else if (event.type === 'session.restarted') {
      setActivity((current) => [...current, { callId: null, label: String(event.payload.description), status: 'done' }]);
    } else if (event.type === 'input.required') {
      setActivity((current) => [...current, { callId: null, label: '等待人工输入', status: 'running' }]);
      setWaitingInput({
        requestId: String(event.payload.requestId ?? ''),
        description: String(event.payload.description ?? 'Agent 需要人工输入。'),
        options: Array.isArray(event.payload.options) ? event.payload.options.filter((item): item is string => typeof item === 'string') : [],
        choices: Array.isArray(event.payload.choices) ? event.payload.choices as WaitingInput['choices'] : undefined,
        questions: Array.isArray(event.payload.questions) ? event.payload.questions as WaitingInput['questions'] : [],
      });
      if (isTaskActive(currentTask.state)) {
        const latest = { ...currentTask, state: 'waiting_input' as const, lastSeq: Math.max(event.seq, currentTask.lastSeq) };
        taskRef.current = latest;
        setTask(latest);
      }
    } else if (event.type === 'task.phase') {
      const label = String(event.payload.label ?? event.payload.phase ?? '任务进度');
      const answered = event.payload.answeredRequestId;
      if (typeof answered === 'string') setWaitingInput((current) => current?.requestId === answered ? null : current);
      if (event.payload.phase !== 'cancelling') setActivity((current) => [...current, { callId: null, label, status: 'running' }]);
      if (event.payload.phase === 'cancelling' && currentTask) setTask({ ...currentTask, state: 'cancelling' });
      if (event.payload.phase === 'build_system' && currentTask) setTask({ ...currentTask, phase: 'build_system' });
      if (currentTask.kind === 'script' && event.payload.phase === 'rehearsal_consent') {
        void api.getTask(currentTask.taskId).then((latest) => {
          if (taskRef.current?.taskId !== latest.taskId || taskRef.current.endedAt || latest.lastSeq < taskRef.current.lastSeq) return;
          taskRef.current = latest;
          setTask(latest);
        }).catch((reason) => { if (taskRef.current?.taskId === currentTask.taskId) setError(errorMessage(reason)); });
      }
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
          featureId: typeof event.payload.featureId === 'string' ? event.payload.featureId : undefined,
          stepId: typeof event.payload.stepId === 'string' ? event.payload.stepId : undefined,
          lastCompletedStepId: typeof event.payload.lastCompletedStepId === 'string' ? event.payload.lastCompletedStepId : undefined,
          checks: Array.isArray(event.payload.checks) ? event.payload.checks : undefined,
        },
      };
      taskRef.current = finished;
      setTask(finished);
      if (currentTask.purpose === 'requirements' && event.payload.scopeChanged !== true) setScopeReadAttempt((n) => n + 1);
      finishScene(event.taskId, state === 'succeeded');
      const showError = (reason: unknown) => {
        if (selection === selectedToken.current && taskRef.current?.taskId === event.taskId) setError(errorMessage(reason));
      };
      if ((state === 'succeeded' && currentTask.kind === 'script') || currentTask.kind === 'record' || handoffTaskName(currentTask) === 'render') {
        void refreshProject(currentTask.projectId).catch(showError);
      }
      if (currentTask.kind === 'script' || currentTask.purpose === 'plan') void refreshOperationPlan(currentTask.projectId).catch(showError);
      setActivity((current) => current.map((item) => item.status === 'running' ? { ...item, status: state === 'failed' || state === 'interrupted' ? 'failed' : 'done' } : item));
      if (state === 'succeeded' && currentTask?.conversationId) {
        if (event.payload.scopeChanged === true) setScopeUpdateId(event.taskId);
        else if (event.payload.storyboardChanged === true && currentTask.purpose !== 'requirements') setScopeReadAttempt((n) => n + 1);
        if (event.payload.storyboardChanged === true) setStoryboardUpdateId(event.taskId);
        void refreshMessages(currentTask.projectId, currentTask.conversationId).catch(showError);
        if (typeof event.payload.sourceArtifactId === 'string') {
          setPublishedSourceId(event.payload.sourceArtifactId);
          void refreshProject(currentTask.projectId).catch(showError);
        }
      } else if (state === 'failed' || state === 'interrupted') {
        if (currentTask.projectId === project?.id && finished.error &&
            ['AUTH_REQUIRED', 'CONNECTION_UNAVAILABLE'].includes(finished.error.code) && currentTask.kind === 'ai') {
          const issue = finished.error.message;
          setConnections((items) => items.map((item) => item.id === project.connectionId ? { ...item, issue } : item));
        }
        const payload = event.payload as { message?: unknown };
        if (typeof payload.message === 'string') setError(payload.message);
        if (event.payload.generationHandoff) void refreshProject(currentTask.projectId).catch(showError);
      }
      setWaitingInput(null);
      setLiveReply((current) => current?.taskId === event.taskId ? null : current);
    }
  }, [finishScene, refreshMessages, refreshOperationPlan, refreshProject, project?.id, project?.connectionId]);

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
    setTemplateId('');
    if (project?.id === projectId) {
      setMenuOpen(false);
      return;
    }
    const token = ++selectedToken.current;
    setSelectedScopeId('');
    setScopeReveal(null);
    setPendingScopeRequest(0);
    setPreviewScopeId('');
    setScopeDraft(false);
    setWorkspacePanel(null);
    setPreviewVisited(false);
    setSeenSourceId(null);
    setScopeUpdateId(null);
    setSeenScopeUpdateId(null);
    setStoryboardUpdateId(null);
    setSeenStoryboardUpdateId(null);
    setSceneToRefresh(null);
    setLoadedScopeUpdateId(null);
    setScopeReadError('');
    setScopeData(null);
    setScopeJump(null);
    setProject(null);
    setView('build');
    setHandoffTab('production');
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
    setHandoffDraft('');
    setPlayback(null);
    setReviewSeek(null);
    try {
      const selected = await api.getProject(projectId);
      if (token !== selectedToken.current) return;
      setProject(selected);
      setHandoffTab(selected.currentVideoId ? 'review' : 'production');
      updateAddress(selected.id);
      await refreshMessages(selected.id, selected.currentConversationId);
      if (selected.activeTasks[0]) {
        const activeTask = await api.getTask(selected.activeTasks[0]);
        if (token === selectedToken.current && activeTask.projectId === projectId) {
          taskRef.current = activeTask;
          setTask(activeTask);
          if (handoffTaskName(activeTask) || activeTask.purpose === 'handoff') setView('handoff');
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
    setTemplateId('');
    selectedToken.current++;
    setSelectedScopeId('');
    setScopeReveal(null);
    setPendingScopeRequest(0);
    setPreviewScopeId('');
    setScopeDraft(false);
    setWorkspacePanel(null);
    setPreviewVisited(false);
    setSeenSourceId(null);
    setScopeUpdateId(null);
    setSeenScopeUpdateId(null);
    setStoryboardUpdateId(null);
    setSeenStoryboardUpdateId(null);
    setSceneToRefresh(null);
    setLoadedScopeUpdateId(null);
    setScopeReadError('');
    setScopeData(null);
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
    setHandoffDraft('');
    setPlayback(null);
    setReviewSeek(null);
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

  async function submitMessage(message: string | { retryScopeTaskId: string }, currentProject: Project, conversationId?: string | null,
    purpose: AiMessageRequest['purpose'] = 'discuss', scopeToken?: string, scopeAnswers?: ScopeAnswer[],
    textSource: AiMessageRequest['textSource'] = purpose === 'discuss' ? 'user' : 'action',
    storyboardFeedback?: AiMessageRequest['storyboardFeedback'], generationHandoffTaskId?: string,
    playback?: Playback): Promise<boolean> {
    const selection = selectedToken.current;
    const requestId = crypto.randomUUID();
    const request = typeof message !== 'string' ? { requestId, ...message } : {
      requestId, ...(conversationId ? { conversationId } : {}),
      purpose, text: message, textSource, ...(scopeToken ? { scopeToken } : {}), ...(scopeAnswers ? { scopeAnswers } : {}),
      ...(storyboardFeedback ? { storyboardFeedback } : {}), ...(generationHandoffTaskId ? { generationHandoffTaskId } : {}),
      ...(playback ? { playback } : {}) };
    setSubmitting(true);
    setError('');
    try {
      if (selection !== selectedToken.current) return false;
      setActivity([]);
      const accepted = await api.postMessage(currentProject.id, request);
      const updatedProject = { ...currentProject, currentConversationId: accepted.conversationId };
      if (selection !== selectedToken.current) return false;
      setProject(updatedProject);
      setProjects((items) => [updatedProject, ...items.filter((item) => item.id !== updatedProject.id)]);
      await refreshMessages(currentProject.id, accepted.conversationId).catch((reason) => {
        if (selection === selectedToken.current) setError(errorMessage(reason));
      });
      const nextTask = await api.getTask(accepted.taskId);
      if (selection !== selectedToken.current) return false;
      const sceneFinished = storyboardFeedback
        ? new Promise<boolean>((resolve) => { pendingScene.current = { taskId: nextTask.taskId, resolve }; }) : null;
      taskRef.current = nextTask;
      setTask(nextTask);
      if (nextTask.endedAt && purpose === 'requirements') setScopeReadAttempt((n) => n + 1);
      if (nextTask.endedAt) finishScene(nextTask.taskId, nextTask.state === 'succeeded');
      if (nextTask.state === 'succeeded') {
        const result = nextTask.result as { sourceArtifactId?: string; scopeChanged?: boolean; storyboardChanged?: boolean } | null;
        if (result?.scopeChanged) setScopeUpdateId(nextTask.taskId);
        else if (result?.storyboardChanged && purpose !== 'requirements') setScopeReadAttempt((n) => n + 1);
        if (result?.storyboardChanged) setStoryboardUpdateId(nextTask.taskId);
        if (result?.sourceArtifactId) {
          setPublishedSourceId(result.sourceArtifactId);
          void refreshProject(currentProject.id).catch((reason) => {
            if (selection === selectedToken.current) setError(errorMessage(reason));
          });
        }
        void refreshMessages(currentProject.id, accepted.conversationId).catch((reason) => {
          if (selection === selectedToken.current) setError(errorMessage(reason));
        });
      }
      return sceneFinished ?? true;
    } catch (reason) {
      if (selection !== selectedToken.current) return false;
      setError(errorMessage(reason));
      if (storyboardFeedback) setScopeReadAttempt((attempt) => attempt + 1);
      setActivity((items) => items.map((item) => item.status === 'running' ? { ...item, status: 'failed' } : item));
      return false;
    } finally {
      if (selection === selectedToken.current) setSubmitting(false);
    }
  }

  async function startHandoff(start: () => Promise<{ taskId: string | null }>) {
    const selection = selectedToken.current;
    const projectId = project?.id;
    setSubmitting(true);
    setError('');
    setWaitingInput(null);
    setActivity([]);
    try {
      const { taskId } = await start();
      if (!taskId || selection !== selectedToken.current) return;
      const next = await api.getTask(taskId);
      if (selection !== selectedToken.current || next.projectId !== projectId) return;
      taskRef.current = next;
      setTask(next);
      if (next.endedAt && (next.kind === 'record' || next.kind === 'render' || (next.kind === 'script' && next.state === 'succeeded'))) {
        await refreshProject(next.projectId);
      }
      if (next.endedAt && (next.purpose === 'plan' || next.kind === 'script')) await refreshOperationPlan(next.projectId);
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

  async function confirmSystem(id: string, sourceId: string) {
    const selection = selectedToken.current;
    setScopeJump({ id: '' });
    setHandoffTab('production');
    setView('handoff');
    if (operationPlans[id]?.draft?.sourceId === sourceId) return;
    try {
      await startHandoff(async () => {
        const snapshot = await api.confirmOperationPlan(id, sourceId);
        storeOperationPlan(id, snapshot);
        return { taskId: snapshot.taskId };
      });
    } catch (reason) {
      if (selection === selectedToken.current) setError(errorMessage(reason));
    }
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
    const requirement = draft.trim();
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
    setWorkspacePanel((current) => current ?? 'review');
    try {
      const created = await api.createProject({ title, brief: projectBrief, scopeReview: true,
        ...(chosenTemplate && { template: { uiPreset: chosenTemplate.uiPreset, recording: chosenTemplate.recording } }) });
      if (selection !== selectedToken.current) return;
      setInitialFiles([]);
      setProject(created);
      setProjects((items) => [created, ...items.filter((item) => item.id !== created.id)]);
      updateAddress(created.id);
      setDraft(requirement || attachmentBrief);
      if (files.length) {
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
      if (await submitMessage(firstMessage, created, undefined, 'requirements', undefined, undefined, 'project') && selection === selectedToken.current) setDraft('');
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
    if (!project || scopeDraft || scopeSyncing || submitting || isTaskActive(task?.state) || !text) return;
    const selection = selectedToken.current;
    if (await submitMessage(text, project, project.currentConversationId) && selection === selectedToken.current) {
      setDraft((current) => current.trim() === text ? '' : current);
    }
  }

  async function sendHandoffMessage(event: FormEvent) {
    event.preventDefault();
    const text = handoffDraft.trim();
    if (!project || submitting || isTaskActive(taskRef.current?.state) || !text) return;
    const selection = selectedToken.current;
    if (await submitMessage(text, project, project.currentConversationId, 'handoff', undefined, undefined, 'user',
      undefined, undefined, currentPlayback) && selection === selectedToken.current) {
      setHandoffDraft((current) => current.trim() === text ? '' : current);
    }
  }

  function seekReview(position: Playback) {
    if (position.videoArtifactId !== project?.currentVideoId) return;
    setView('handoff');
    setHandoffTab('review');
    setReviewSeek({ ...position });
  }

  async function cancelTask() {
    if (!task || !isTaskActive(task.state) || task.state === 'cancelling' || stopRequestId === task.taskId) return;
    const selection = selectedToken.current;
    setStopRequestId(task.taskId);
    try {
      const updated = await api.cancelTask(task.taskId);
      if (selection !== selectedToken.current || taskRef.current?.taskId !== updated.taskId
        || !isTaskActive(taskRef.current.state)) return;
      setTask(updated);
      taskRef.current = updated;
    } catch (reason) {
      if (selection === selectedToken.current) setError(errorMessage(reason));
    } finally {
      setStopRequestId((current) => current === task.taskId ? null : current);
    }
  }

  async function respondRehearsal(start: boolean) {
    if (!task || !rehearsalConfirmation || respondingRehearsal) return;
    const selection = selectedToken.current;
    setRespondingRehearsal(true);
    setRehearsalError('');
    try {
      const updated = start ? await api.confirmRehearsal(task.projectId, task.taskId, rehearsalConfirmation)
        : await api.cancelTask(task.taskId);
      if (selection !== selectedToken.current || taskRef.current?.taskId !== updated.taskId
        || taskRef.current.endedAt || updated.lastSeq < taskRef.current.lastSeq) return;
      taskRef.current = updated;
      setTask(updated);
    } catch (reason) {
      if (selection === selectedToken.current) setRehearsalError(errorMessage(reason));
    } finally {
      setRespondingRehearsal(false);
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
      if (updated.lastSeq >= taskRef.current.lastSeq) {
        setTask(updated);
        taskRef.current = updated;
      }
      setWaitingInput((current) => current?.requestId === value.requestId ? null : current);
      setError('');
    } catch (reason) {
      if (selection === selectedToken.current) setError(errorMessage(reason));
    } finally {
      if (selection === selectedToken.current) setSubmitting(false);
    }
  }

  function analyzeProject(current: Project) {
    if (scopeDraft || scopeSyncing || submitting || isTaskActive(task?.state)) return;
    void submitMessage('请重新分析项目说明、参考材料、对话以及当前需求对应表。只返回新增或确需修正的条目，修正已有条目时保留原条目 ID，并按最新信息补全待确认项。',
      current, current.currentConversationId, 'requirements');
  }

  function answerScopeQuestions(answers: ScopeAnswer[]) {
    if (!project || !scope || scopeDraft || scopeSyncing || submitting || isTaskActive(task?.state)) return;
    void submitMessage('请根据本批补充信息更新需求表。', project, project.currentConversationId, 'requirements', scope.editToken, answers);
  }

  function retryScopeAnswers(taskId: string) {
    if (!project || scopeDraft || scopeSyncing || submitting || isTaskActive(task?.state)) return;
    void submitMessage({ retryScopeTaskId: taskId }, project, undefined, 'requirements');
  }

  async function generateSystem(token: string) {
    if (!project || scopeDraft || scopeSyncing || submitting || isTaskActive(task?.state)) return;
    showPreview('');
    await submitMessage('请按已确认的需求对应表生成演示系统和录制方案初稿。',
      project, project.currentConversationId, 'system', token);
  }

  function resumeGeneration() {
    if (!project?.generationHandoff || busy || scopeDraft || scopeSyncing) return;
    const { purpose, taskId } = project.generationHandoff;
    showPreview('');
    void submitMessage('请从上次交接的候选继续修复。', project, project.currentConversationId, purpose,
      scope?.confirmed ? scope.editToken : undefined, undefined, 'action', undefined, taskId);
  }

  function showPreview(requirementId: string) {
    if (requirementId) setSelectedScopeId(requirementId);
    setPreviewScopeId(requirementId);
    setView('build');
    setWorkspacePanel('preview');
  }

  const active = isTaskActive(task?.state);
  const stopRequested = Boolean(task && (task.state === 'cancelling' || task.taskId === stopRequestId));
  const buildError = error || (task?.state !== 'cancelled' && task?.error?.message);
  const scoped = scope?.enabled === true;
  const generating = active && (task?.purpose === 'system' || (task?.purpose === 'discuss' && task.phase === 'build_system'));
  const stalePreview = Boolean(projectSource && scoped && (scopeDraft || !scope.confirmed || scope.publishedToken !== scope.editToken));
  const matchingTarget = !stalePreview && scope?.confirmed ? scope.previewTargets[previewScopeId] : undefined;
  const busy = active || submitting;
  const currentPlayback = playback?.videoArtifactId === project?.currentVideoId ? playback ?? undefined : undefined;
  const selectedConnection = connections.find(({ id }) => id === (newProjectConnection ? newProjectConnection.connectionId : project?.connectionId));
  const agentName = selectedConnection && selectedConnection.kind !== 'codex_app_server' ? selectedConnection.name : 'Codex';
  const sourceSyncing = Boolean(publishedSourceId && publishedSourceId !== projectSource);

  const inHandoff = view === 'handoff';
  const pendingScope = scope?.items.filter((row) => !row.excluded && incomplete(row)).length ?? 0;
  const previewReady = Boolean(projectSource && !stalePreview && !sourceSyncing && !generating);
  const freshPreview = Boolean(previewReady && publishedSourceId && publishedSourceId !== seenSourceId);
  function openPendingRequirements() {
    setView('build');
    setWorkspacePanel('review');
    setPendingScopeRequest((n) => n + 1);
  }
  function selectHandoffStage(next: HandoffTab) {
    setHandoffTab(next);
    setView('handoff');
    if (next === 'production') setPlayback(null);
  }

  return <div className="studio">
    <header className="project-topbar">
      <div className="project-topbar-start">
      <h1 className="brand"><span className="brand-icon"><ScanLine size={24} /><Sparkles size={10} /></span>AI Demo Studio</h1>
      <div className="project-switch">
        <button className="project-button" onClick={() => setMenuOpen(!menuOpen)} aria-expanded={menuOpen}
          onKeyDown={(event) => { if (event.key === 'Escape') setMenuOpen(false); }}>
          <span>{project?.title || '新建项目'}</span><ChevronDown size={16} />
        </button>
        {menuOpen && <div className="projects">
          <button onClick={newProject}><Plus size={15} /> 新建项目</button>
          {project && <button type="button" onClick={() => { setMenuOpen(false); templateDialog.current?.showModal(); }}>保存项目模板</button>}
          {projects.map((item) => <div className="project-menu-row" key={item.id}>
            <button onClick={() => void selectProject(item.id)}>
              <span>{item.title}</span><small>{item.stage === 'requirements' ? '需求阶段' : item.stage}</small>
            </button>
            <button className="project-delete" aria-label={`删除项目 ${item.title}`} title="删除项目"
              onClick={() => { setDeleteError(''); setProjectToDelete(item); }}><Trash2 size={15} /></button>
          </div>)}
        </div>}
      </div>
      </div>
      <div className="project-topbar-end">
        <span className="agent"><span />{selectedConnection?.selectable === false ? 'AI 连接不可用' : selectedConnection?.name ?? '未配置 AI 连接'}</span>
        <button type="button" className="button secondary" aria-haspopup="dialog" aria-controls="handoff-delivery"
          disabled={!project} onClick={() => {
            if (!deliveryDrawer.current || deliveryDrawer.current.open) return;
            document.querySelectorAll<HTMLVideoElement>('.project-stage-content video').forEach((video) => video.pause());
            setDeliveryOpen(true);
            deliveryDrawer.current.showModal();
          }}>
          <FolderDown size={17} aria-hidden="true" />项目成果
        </button>
        <button type="button" className="button secondary" aria-haspopup="dialog" aria-controls="workspace-settings"
          onClick={() => {
            if (!settingsDialog.current || settingsDialog.current.open) return;
            document.querySelectorAll<HTMLVideoElement>('.project-stage-content video').forEach((video) => video.pause());
            setSettingsOpen(true);
            settingsDialog.current.showModal();
          }}>
          <Settings size={17} aria-hidden="true" />设置
        </button>
      </div>
    </header>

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
    {project && <ProjectTemplateDialog key={project.id} project={project} dialogRef={templateDialog} onSaved={setTemplates} />}
    {aiInputView && <AiInputDialog view={aiInputView} onClose={() => setAiInputView(null)} />}
    {runTraceView && <RunTraceDialog key={runTraceView.taskId} view={runTraceView} onClose={() => setRunTraceView(null)} />}

    <main className="workspace">
      <div className="project-workspace unified-workspace">
          <section className="panel requirements conversation-panel" aria-label="项目对话与材料">
            <Conversation messages={messages} handoff={inHandoff} playback={inHandoff ? currentPlayback : undefined}
              currentVideoId={project?.currentVideoId} onSeek={seekReview}
              task={inHandoff && task?.kind !== 'ai' ? null : task} activity={activity} waitingInput={waitingInput} submitting={submitting} agentName={agentName}
              liveReply={liveReply && liveReply.taskId === task?.taskId ? liveReply.text : ''}
              draft={inHandoff ? handoffDraft : draft} onDraftChange={inHandoff ? setHandoffDraft : setDraft}
              onViewInput={(taskId) => { if (project) setAiInputView({ projectId: project.id, taskId }); }}
              onViewTrace={(taskId) => { if (project) setRunTraceView({ projectId: project.id, taskId }); }}
              onSend={inHandoff ? sendHandoffMessage : project ? sendMessage : startDiscussion} onCancel={() => void cancelTask()}
              onRespondInput={(value) => void respondInput(value)}
              composingFirst={!project} hasInitialFiles={initialFiles.length > 0} brief={project?.brief} stopRequested={stopRequested}
              blocked={inHandoff ? active && task?.kind !== 'ai' : scopeDraft || scopeSyncing}
              progress={inHandoff ? active && task?.kind !== 'ai' ? '当前项目任务正在运行。结束后可以发送消息。'
                : task?.purpose === 'handoff' ? task.error?.message ?? '' : ''
                : attachmentProgress || (scopeSyncing ? scopeReadError ? '请先在右侧重试读取范围。' : '正在同步最新需求范围…' : '')}
              composeExtras={inHandoff ? undefined : project
                ? <Attachments key={project.id} projectId={project.id} task={task} busy={busy}
                  onUpload={(file) => void uploadAttachment(file, project)}
                  onOrganize={() => analyzeProject(project)} organizeBlocked={scopeDraft || scopeSyncing} />
                : <>
                <div className="compose-tools">
                  <label className="button file-pick" title="添加材料（单个文件最大 20 MiB）">
                    <Plus size={21} aria-hidden="true" />
                    <input id="initial-attachments" type="file" multiple accept={attachmentAccept} disabled={busy} aria-label="添加材料"
                      aria-describedby="initial-attachment-formats" onChange={(event) => {
                        const picked = Array.from(event.currentTarget.files ?? []);
                        event.currentTarget.value = '';
                        const oversized = picked.filter((file) => file.size > 20 * 1024 * 1024);
                        setError(oversized.length ? `文件超过 20 MiB：${oversized.map((file) => file.name).join('、')}` : '');
                        setInitialFiles((previous) => [...previous, ...picked.filter((file) => file.size <= 20 * 1024 * 1024 &&
                          !previous.some((item) => item.name === file.name && item.size === file.size && item.lastModified === file.lastModified))]);
                      }} />
                  </label>
                  <button className="text-button" type="button" disabled={busy} onClick={() => setDraft(exampleBrief)}>填入示例</button>
                  {templates.length > 0 && <label className="project-template-picker">使用模板
                    <select value={templateId} disabled={busy} onChange={(event) => {
                      const next = templates.find(({ id }) => id === event.target.value);
                      setTemplateId(next?.id ?? '');
                      setDraft((current) => !current.trim() || current === chosenTemplate?.brief ? next?.brief ?? '' : current);
                    }}>
                      <option value="">不使用模板</option>
                      {templates.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
                    </select>
                  </label>}
                  <span hidden id="initial-attachment-formats">PDF、DOCX、TXT、Markdown、JSON、CSV · 单个文件最大 20 MiB</span>
                </div>
                {initialFiles.length > 0 && <ul className="compose-files" aria-label="已选择的参考材料">{initialFiles.map((file, index) =>
                  <li key={index}><span>{file.name}</span>
                    <button className="text-button" type="button" disabled={busy} aria-label={`移除 ${file.name}`}
                      onClick={() => setInitialFiles((files) => files.filter((_, position) => position !== index))}>移除</button>
                  </li>)}</ul>}
              </>} />
          </section>
          <div className="project-stage-content">
            <nav className="workspace-switch project-flow" aria-label="项目制作流程">
              <button type="button" data-workbench-stage="requirements" aria-pressed={!inHandoff && panel !== 'preview'}
                onClick={() => { setView('build'); if (panel === 'preview') setWorkspacePanel('review'); }}>1 需求确认
                {(!inHandoff && panel !== 'preview') || !((scopeUpdateId && scopeUpdateId !== seenScopeUpdateId) || (storyboardUpdateId && storyboardUpdateId !== seenStoryboardUpdateId)) ? null : <small>有更新</small>}</button>
              <button type="button" data-workbench-stage="preview" aria-pressed={!inHandoff && panel === 'preview'}
                onClick={() => showPreview('')}>2 系统预览{publishedSourceId && publishedSourceId !== seenSourceId && (inHandoff || panel !== 'preview') && <small>有更新</small>}</button>
              <button type="button" id="handoff-tab-production" data-workbench-stage="production"
                aria-pressed={inHandoff && handoffTab === 'production'} aria-controls={project ? 'handoff-production' : undefined} disabled={!project}
                onClick={() => selectHandoffStage('production')}>3 方案与录制</button>
              <button type="button" id="handoff-tab-review" data-workbench-stage="review"
                aria-pressed={inHandoff && handoffTab === 'review'} aria-controls={project ? 'handoff-review' : undefined} disabled={!project}
                onClick={() => selectHandoffStage('review')}>4 审片与交付</button>
            </nav>
            {!busy && !scopeDraft && (
              pendingScope > 0 && scope?.enabled ? <div className="flow-next" role="status">
                <span>还有 {pendingScope} 项需求待确认</span>
                <button type="button" className="button secondary" onClick={openPendingRequirements}>看待确认项</button>
              </div>
                : freshPreview && (inHandoff || panel !== 'preview') ? <div className="flow-next" role="status">
                  <span>演示系统已生成</span>
                  <button type="button" className="button primary" onClick={() => showPreview('')}>查看系统</button>
                </div> : null
            )}
            <div className="build-view" hidden={inHandoff}>
        {buildError && <div className="notice" role="alert"><CircleAlert size={18} />{buildError}</div>}
        {project?.generationHandoff && <div className="notice generation-handoff" role="status">
          {buildError !== project.generationHandoff.message && <span>{project.generationHandoff.message}</span>}
          <a className="text-button" href={`/api/v1/artifacts/${encodeURIComponent(project.generationHandoff.candidateArtifactId)}/content?projectId=${encodeURIComponent(project.id)}&download=1`}>
            下载候选和校验结果
          </a>
          <button type="button" className="text-button" disabled={busy || scopeSyncing || Boolean(scopeDraft) || !scope
            || (scope.enabled && !scope.confirmed)} onClick={resumeGeneration}>继续修复</button>
        </div>}
              <div className="workspace-results" data-panel={panel}>
            <nav className="workspace-switch" hidden={panel === 'preview'} aria-label="右侧工作区">
              {workspacePanels.filter(([id]) => id !== 'preview').map(([id, label]) => {
                const updated = id === 'review' ? scopeUpdateId && scopeUpdateId !== seenScopeUpdateId
                  : id === 'storyboard' ? storyboardUpdateId && storyboardUpdateId !== seenStoryboardUpdateId
                  : publishedSourceId && publishedSourceId !== seenSourceId;
                return <button key={id} type="button" aria-pressed={id === panel} aria-controls={`workspace-${id}`}
                  onClick={() => setWorkspacePanel(id)}>{label}{updated && id !== panel && <small>有更新</small>}</button>;
              })}
            </nav>
            <div id="workspace-review" hidden={panel !== 'review'}>
              {scopeReadError && <div className="notice" role="alert">{scopeReadError}
                <button type="button" className="text-button" onClick={() => setScopeReadAttempt((attempt) => attempt + 1)}>重试读取范围</button>
              </div>}
              {project && scope ? <ScopePanel key={project.id} projectId={project.id} scope={scope} plan={mappedPlan}
                busy={busy || scopeSyncing}
                analysisStatus={task?.purpose === 'requirements' && task.state === 'succeeded'
                  ? '本轮需求分析已完成；如果表格未变化，表示没有发现需要新增或更正的条目。' : undefined}
                hasSource={Boolean(projectSource)} selectedId={selectedScopeId} reveal={scopeReveal} pendingRequest={pendingScopeRequest}
                onSelect={setSelectedScopeId} onPreview={showPreview} onDraftChange={setScopeDraft} onSaved={(next) => {
                  setScopeData((previous) => ({ id: project.id, scope: next, plan: previous?.id === project.id ? previous.plan : null }));
                  void refreshProject(project.id).catch((reason) => setError(errorMessage(reason)));
                }}
                onAnalyze={() => analyzeProject(project)} onAnswers={answerScopeQuestions} onRetryAnswers={retryScopeAnswers}
                onGenerate={(token) => void generateSystem(token)}
                onSteps={(id) => { setSelectedScopeId(id); setScopeJump({ id }); setView('handoff'); }} />
                : <section className="panel empty-stage" role="status">{!project ? '发送需求后可在这里查看演示范围。'
                  : scopeReadError ? '需求范围暂时无法加载。' : '正在读取需求范围…'}</section>}
            </div>
            <div id="workspace-storyboard" hidden={panel !== 'storyboard'}>
              {project && scope?.enabled ? <StoryboardPanel key={project.id} scope={scope}
                visible={view === 'build' && panel === 'storyboard'} busy={busy || scopeDraft || scopeSyncing || Boolean(scopeReadError)}
                onReview={(itemId) => { setSelectedScopeId(itemId); setScopeReveal({ id: itemId }); setWorkspacePanel('review'); }}
                onFeedback={(item, text) => item.id && item.sceneToken && !busy && !scopeDraft && !scopeSyncing
                  ? submitMessage(text, project, project.currentConversationId, 'requirements', undefined, undefined, 'user',
                    { itemId: item.id, token: item.sceneToken }) : Promise.resolve(false)} />
                : <section className="panel empty-stage" role="status">{!project ? '发送需求后可在这里查看样片。'
                  : scope && !scope.enabled ? '请在「确认范围」启用需求对应表后查看样片。' : '正在读取需求样片…'}</section>}
              {scopeDraft && <p className="notice">保存或取消需求表中的编辑后，即可修改样片。</p>}
              {scopeReadError && <p className="notice" role="alert">{scopeReadError}
                <button type="button" className="text-button" onClick={() => setScopeReadAttempt(n => n + 1)}>重试读取样片</button></p>}
            </div>
            <section id="workspace-preview" className="panel stage" aria-labelledby="preview" hidden={panel !== 'preview'}>
              {sourceSyncing && <p className="preview-version" role="status">
                {error ? '当前版本暂时无法读取。' : '正在读取已发布系统…'}
                {error && project && <button type="button" className="text-button" onClick={() => {
                  setError('');
                  void refreshProject(project.id).catch((reason) => setError(errorMessage(reason)));
                }}>重试读取系统</button>}
              </p>}
              {(stalePreview || (generating && projectSource)) && <p className="preview-version" role="status">
                {generating ? '正在生成新内容，可以继续查看上一版。'
                  : '当前展示上一版。确认最新需求范围后，才能更新演示系统。'}</p>}
              {project && projectSource && view === 'build' && (panel === 'preview' || previewVisited)
                ? <SourcePreview key={project.id + '/' + projectSource} projectId={project.id} sourceId={projectSource}
                styleLabel={demoUiPresetLabel(project.sourceUiPreset)}
                nextAction={<button type="button" className="button primary"
                    disabled={submitting || generating || sourceSyncing || scopeSyncing || (!stalePreview && active && task?.taskId !== operationPlan?.taskId)}
                    onClick={() => {
                      if (stalePreview) { setScopeJump({ id: '' }); selectHandoffStage('production'); }
                      else void confirmSystem(project.id, projectSource);
                    }}>{stalePreview ? '查看上一版录制方案' : operationPlan?.draft?.sourceId === projectSource
                      ? '查看操作方案' : '确认系统，生成操作方案'}</button>}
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
                  <span>{generating ? '完成后，可在这里试用演示系统。' : '确认范围并生成演示系统后，可以在这里试用。'}</span>
                </div>
              </>}
            </section>
              </div>
            </div>
            {project && <HandoffPanel key={project.id} project={project} hidden={!inHandoff} tab={handoffTab} onTabChange={setHandoffTab}
        deliveryDrawer={deliveryDrawer} deliveryOpen={deliveryOpen} onDeliveryClose={() => setDeliveryOpen(false)} onPlayback={setPlayback} reviewSeek={reviewSeek}
        busy={submitting || active} task={handoffTaskName(task) ? task : null}
        operationPlan={operationPlan} onOperationPlan={(snapshot) => storeOperationPlan(project.id, snapshot)}
        onReloadOperationPlan={() => void refreshOperationPlan(project.id).catch((reason) => setError(errorMessage(reason)))}
        taskProgress={activity.at(-1)?.label} taskError={error}
        scopeJump={scopeJump} scopeTitle={scopeJump?.id ? chosenRequirement?.text : undefined}
        onReturnScope={() => { setWorkspacePanel('review'); setView('build'); requestAnimationFrame(() => document.getElementById('scope-heading')?.scrollIntoView({ block: 'nearest' })); }}
        startTask={startHandoff} onReviewed={() => refreshProject(project.id)}
        taskControls={<>
          {active && task?.kind !== 'ai' && !rehearsalConfirmation && <button type="button" className="text-button" onClick={() => void cancelTask()}
            disabled={stopRequested}>停止任务</button>}
        </>} />}
          </div>
        </div>
      <dialog ref={settingsDialog} id="workspace-settings" className="workspace-settings-dialog" aria-labelledby="workspace-settings-title"
        onClose={() => { if (!settingsDialog.current?.open) setSettingsOpen(false); }}>
        <div className="workspace-settings-header"><h2 id="workspace-settings-title">设置</h2>
          <button type="button" className="button secondary" autoFocus onClick={() => settingsDialog.current?.close()}>关闭设置</button>
        </div>
        {settingsOpen && <SettingsPanel busy={busy} connections={connections} setConnections={setConnections}
          connectionListError={connectionListError} newProjectConnection={newProjectConnection}
          onNewProjectConnectionChange={setNewProjectConnection} />}
      </dialog>
      <dialog ref={rehearsalDialog} className="project-delete-dialog" aria-labelledby="rehearsal-confirm-title"
        onCancel={(event) => { event.preventDefault(); void respondRehearsal(false); }}>
        <h2 id="rehearsal-confirm-title">开始快速自测</h2>
        <p>后台预检已通过。桌面自测将使用鼠标和键盘，请暂时停止操作。测试时可以按 Ctrl + Alt + Shift + F10 停止。</p>
        {rehearsalError && <p className="notice" role="alert">{rehearsalError}</p>}
        <div className="handoff-actions">
          <button type="button" className="button secondary" autoFocus disabled={respondingRehearsal}
            onClick={() => void respondRehearsal(false)}>取消</button>
          <button type="button" className="button primary" disabled={respondingRehearsal}
            onClick={() => void respondRehearsal(true)}>开始自测</button>
        </div>
      </dialog>
    </main>
  </div>;
}

function Attachments({ projectId, task, busy, onUpload, onOrganize, organizeBlocked }: {
  projectId: string; task: Task | null; busy: boolean; onUpload: (file: File) => void; onOrganize: () => void; organizeBlocked: boolean;
}) {
  const [items, setItems] = useState<Attachment[]>([]);
  const [error, setError] = useState('');
  useEffect(() => {
    let alive = true;
    void api.listAttachments(projectId).then((attachments) => {
      if (!alive) return;
      setItems(attachments);
      setError('');
    })
      .catch((reason) => { if (alive) setError(errorMessage(reason)); });
    return () => { alive = false; };
  }, [projectId, task?.taskId, task?.state, busy]);
  return <>
    <div className="compose-tools">
      <label className="button file-pick" title="添加材料">
        <Plus size={21} aria-hidden="true" />
        <input type="file" accept={attachmentAccept} disabled={busy} aria-label="添加材料" onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = '';
          if (file) onUpload(file);
        }} />
      </label>
      {items.some((item) => item.extractionState === 'succeeded') && <button type="button" className="text-button"
        disabled={busy || organizeBlocked} onClick={onOrganize}>整理附件需求</button>}
    </div>
    {error && <p className="compose-error" role="alert">{error}</p>}
    {items.length > 0 && <ul className="compose-files" aria-label="已上传材料">{items.map((item) => <li key={item.id}>
      <a href={`/api/v1/artifacts/${encodeURIComponent(item.id)}/content?projectId=${encodeURIComponent(projectId)}&download=1`}>
        {item.metadata?.name ?? item.id}
      </a>
      <span>{item.extractionState === 'succeeded' ? '已提取' : item.extractionError?.message ?? '等待提取'}</span>
    </li>)}</ul>}
  </>;
}

createRoot(document.getElementById('root')!).render(<App />);
