import type { DemoUiPreset, DemoUiSnapshot } from '../shared/demo-ui-presets.mjs';
import type { StoryboardScene } from '../shared/storyboard.mjs';

export type Project = {
  id: string;
  title: string;
  brief: string;
  stage: string;
  connectionId: string | null;
  currentSourceId: string | null;
  sourceUiPreset?: DemoUiSnapshot | null;
  templateUiPreset?: DemoUiPreset | null;
  currentVideoId: string | null;
  currentConversationId: string | null;
  activeTasks: string[];
  generationHandoff?: { candidateArtifactId: string; message: string; taskId: string; purpose: 'system' | 'discuss' } | null;
  latestRecordingTaskId: string | null;
  latestRenderTaskId: string | null;
  createdAt: string;
  updatedAt: string;
};

export type Playback = { videoArtifactId: string; timeMs: number };

export type Message = {
  id: string;
  conversationId: string;
  taskId: string | null;
  role: 'user' | 'assistant' | 'tool';
  text: string;
  state: 'pending' | 'complete' | 'partial';
  createdAt: string;
  playback?: Playback;
};

export type AiMessageRequest = { requestId: string; conversationId?: string; purpose: 'discuss' | 'requirements' | 'system' | 'plan' | 'handoff';
  text: string; textSource?: 'user' | 'project' | 'action'; scopeToken?: string; scopeAnswers?: ScopeAnswer[];
  storyboardFeedback?: { itemId: string; token: string }; generationHandoffTaskId?: string; playback?: Playback };
export type AiRequestDetails = { prompt: string; userMessage: string; model: string | null; outputSchema: unknown;
  purpose: AiMessageRequest['purpose']; textSource: AiMessageRequest['textSource']; reason: 'initial' | 'system-repair' | 'plan-repair' | 'skill-reload';
  reusedFrom: { taskId: string; turnKey: string } | null };
export type AiInputRecord = { state: Task['state']; turns: Array<AiRequestDetails & {
  turnKey: string; acknowledged: boolean;
  tools: Array<{ name: string; callId: string; args: Record<string, unknown>; ok: boolean; text: string }>;
}> };

export type Task = {
  uiPreset?: DemoUiSnapshot | null;
  taskId: string;
  projectId: string;
  conversationId: string | null;
  kind: string;
  purpose: string | null;
  state: 'queued' | 'running' | 'waiting_input' | 'cancelling' | 'succeeded' | 'failed' | 'cancelled' | 'interrupted';
  phase: string;
  waitingInput?: { confirmationId: string } | null;
  result: unknown;
  canRetryCaptureRender?: boolean;
  error: { code: string; message: string; retryable: boolean; field?: string; lastCompletedStepId?: string; stepId?: string; featureId?: string;
    checks?: Array<{ target: string; expected: string | number | boolean | null; actual: string | number | boolean | null }> } | null;
  lastSeq: number;
  createdAt: string;
  startedAt: string | null;
  endedAt: string | null;
};

export type TaskEvent = {
  taskId: string;
  seq: number;
  type: string;
  at: string;
  payload: Record<string, unknown>;
};

export type SettingsValue = string | number | null;
export type SettingsValues = Record<string, SettingsValue | Record<string, SettingsValue>>;
export type Settings = { values: SettingsValues; effective: SettingsValues; sources: Record<string, string>; editToken: string };
export type SavedDemoUiPreset = DemoUiPreset & { editToken: string };
export const recordingBrowserNames = { edge: 'Microsoft Edge', chrome: 'Google Chrome' } as const;
export type RecordingBrowser = keyof typeof recordingBrowserNames;
type RecordingBrowserSettings = { browser: RecordingBrowser; executablePath: string | null };
export type PresentationEditorSettings = RecordingBrowserSettings & { profile: SettingsValues; hostname: string | null; editToken: string };
type PresentationEditorChanges = { values?: SettingsValues; hostname?: string; recordingBrowser?: RecordingBrowserSettings };
export type ConnectionProbe = { available: boolean; capabilities: { purposes: string[] }; detail: string;
  checks?: { startup: boolean; structuredOutput: boolean; tools: boolean }; model?: string | null; version?: string;
  status?: 'ready' | 'startup' | 'auth_required' | 'failed' };
export type Connection = { id: string; name: string; kind: string; provider: string | null; model: string | null;
  baseUrl: string | null; enabled: boolean; credentialConfigured: boolean; lastProbe: (ConnectionProbe & { at: string }) | null;
  selectable?: boolean; options?: { agentId?: string; executablePath?: string | null; authMethod?: 'cli' | 'key' } };
export type AgentType = {
  id: string; name: string; kind: string; edition?: string; supported?: boolean;
  auth?: Array<{ id: 'cli' | 'key'; label: string }>; guide?: string; billing?: string;
};
export type AgentDiscovery = { agentId: string } & (
  { status: 'found'; executablePath: string } | { status: 'not_found' | 'unsupported'; executablePath: null }
);
export type AcpConnectionInput = {
  name: string; agentId: string; executablePath: string | null; authMethod: 'cli' | 'key'; enabled: boolean; apiKey?: string;
};
export type NewProjectConnection = { connectionId: string | null; editToken: string };
type PiConnectionInput = { name: string; provider: string; model: string; baseUrl: string | null; apiKey?: string };
export type Attachment = { id: string; taskId: string | null; metadata?: { name?: string }; extractionState?: Task['state']; extractionError?: { message: string } };
export type PlanDraft = Record<string, unknown>;
export type ScopeRow = {
  id?: string;
  scene?: StoryboardScene | null;
  sceneToken?: string;
  text: string;
  system: string;
  demonstration: string;
  outcome: string;
  question: string;
  recommendation?: string;
  excluded: boolean;
  origin: 'analysis' | 'user';
  sourceRef: { artifactId: string; locator: string; quote: string } | null;
};
export type ScopeAnswer = { id: string; answer: string };
export type ProjectScope = { items: ScopeRow[]; editToken: string; enabled: boolean; confirmed: boolean;
  publishedToken: string | null; previewTargets: Record<string, string>; retryScopeTaskId: string | null };
export type PlanIssue = { path: string; code: string; message: string };
export type Plan = {
  proposal?: PlanDraft | null;
  proposalIssues?: PlanIssue[];
  reviewedProposal?: { draft: PlanDraft | null; reply: string; issues: PlanIssue[] };
  projectId: string; draft: PlanDraft; state: 'draft' | 'ready' | 'needs_update';
  issues: PlanIssue[]; editToken: string;
  sourceArtifactId: string | null; updatedAt: string;
};
export type OperationPlan = {
  sourceId: string | null;
  draft: { sourceId: string; editToken: string; body: PlanDraft; issues: PlanIssue[]; changedFeatureId?: string } | null;
  taskId: string | null;
  scriptTaskId?: string | null;
};
export type ScriptArtifact = {
  id: string; state: 'available' | 'partial' | 'missing'; stale: boolean; createdAt: string;
  metadata?: { planToken?: string; sourceArtifactId?: string; operationPlanToken?: string };
};
export type CaptureArtifact = Pick<ScriptArtifact, 'id' | 'state' | 'createdAt'> & {
  metadata?: { captureArtifactId?: string };
};
export type MediaArtifact = CaptureArtifact & {
  kind: string; taskId: string | null; current?: boolean;
  metadata?: { subtype?: string; captureArtifactId?: string; rawArtifactId?: string; durationMs?: number };
};
export type Review = { id: string; decision: 'comment' | 'accepted' | 'changes_requested'; timeMs: number | null; comment: string };
export type RenderStyle = {
  subtitle?: Record<string, string | number>;
  layerStyles?: Record<string, { color: string } | { position: string }>;
};

export class ApiError extends Error {
  constructor(message: string, readonly status: number, readonly code: string, readonly field?: string, readonly taskId?: string) {
    super(message);
    this.name = 'ApiError';
  }
}

async function request<T>(path: string, options?: RequestInit): Promise<T> {
  const response = await fetch(path, options);
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const failure = payload?.error ?? {};
    throw new ApiError(
      typeof failure.message === 'string' ? failure.message : '本地工作台请求失败。',
      response.status,
      typeof failure.code === 'string' ? failure.code : 'CONNECTION_UNAVAILABLE',
      typeof failure.field === 'string' ? failure.field : undefined,
      typeof failure.taskId === 'string' ? failure.taskId : undefined,
    );
  }
  return payload.data as T;
}

function json(body: unknown, method = 'POST'): RequestInit {
  return { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
}

export const api = {
  listConnections: () => request<Connection[]>('/api/v1/connections'),
  listAgentTypes: (signal?: AbortSignal) => request<AgentType[]>('/api/v1/agent-types', { signal }),
  discoverAcpAgents: (signal: AbortSignal) =>
    request<AgentDiscovery[]>('/api/v1/agent-types/discover', { ...json({}), signal }),
  readNewProjectConnection: () => request<NewProjectConnection>('/api/v1/new-project-connection'),
  saveNewProjectConnection: (connectionId: string | null, token: string) =>
    request<NewProjectConnection>('/api/v1/new-project-connection', {
      ...json({ connectionId }, 'PUT'), headers: { 'Content-Type': 'application/json', 'If-Match': `"${token}"` },
    }),
  savePiConnection: (input: PiConnectionInput, id?: string) => id
    ? request<Connection>(`/api/v1/connections/${encodeURIComponent(id)}`, json(input, 'PATCH'))
    : request<Connection>('/api/v1/connections', json({ ...input, kind: 'api_key' })),
  saveAcpConnection: (input: AcpConnectionInput, id?: string) => id
    ? request<Connection>(`/api/v1/connections/${encodeURIComponent(id)}`, json(input, 'PATCH'))
    : request<Connection>('/api/v1/connections', json({ ...input, kind: 'acp' })),
  probeConnection: (id: string, full = false) =>
    request<ConnectionProbe>(`/api/v1/connections/${encodeURIComponent(id)}/probe`, json({ full })),
  probePiDraft: (input: Omit<PiConnectionInput, 'name'>, connectionId?: string) =>
    request<ConnectionProbe>('/api/v1/connections/probe-draft', json({ ...input, ...(connectionId ? { connectionId } : {}) })),
  readSettings: (id?: string) => request<Settings>(settingsPath(id)),
  readDemoUiPreset: () => request<SavedDemoUiPreset>('/api/v1/demo-ui-preset'),
  saveDemoUiPreset: (preset: DemoUiPreset, token: string) => request<SavedDemoUiPreset>('/api/v1/demo-ui-preset', {
    ...json(preset, 'PUT'), headers: { 'Content-Type': 'application/json', 'If-Match': `"${token}"` },
  }),
  readRecordingBrowser: () => request<RecordingBrowserSettings & { editToken: string }>('/api/v1/recording-browser'),
  readPresentationEditor: () => request<PresentationEditorSettings>('/api/v1/presentation-settings/editor'),
  savePresentationEditor: (changes: PresentationEditorChanges, token: string) =>
    request<PresentationEditorSettings>('/api/v1/presentation-settings/editor', {
      ...json(changes, 'PUT'), headers: { 'Content-Type': 'application/json', 'If-Match': `"${token}"` },
    }),
  listAttachments: (id: string) => request<Attachment[]>(`/api/v1/projects/${encodeURIComponent(id)}/artifacts?kind=attachment`),
  uploadAttachment: (id: string, file: File) => {
    const body = new FormData();
    const extension = file.name.split('.').at(-1)?.toLowerCase() ?? '';
    const types: Record<string, string> = {
      txt: 'text/plain', md: 'text/markdown', markdown: 'text/markdown', json: 'application/json', csv: 'text/csv',
      pdf: 'application/pdf', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    };
    const type = !file.type || file.type === 'application/octet-stream' || (extension === 'csv' && file.type === 'application/vnd.ms-excel')
      ? types[extension] : file.type;
    body.append('file', type ? file.slice(0, file.size, type) : file, file.name);
    return request<{ artifactId: string; taskId: string }>(`/api/v1/projects/${encodeURIComponent(id)}/attachments`, { method: 'POST', body });
  },
  listProjects: () => request<Project[]>('/api/v1/projects'),
  getProject: (id: string) => request<Project>(`/api/v1/projects/${encodeURIComponent(id)}`),
  getScope: (id: string) => request<ProjectScope>(`/api/v1/projects/${encodeURIComponent(id)}/scope`),
  saveScope: (id: string, items: ScopeRow[], confirm: boolean, token: string) =>
    request<ProjectScope>(`/api/v1/projects/${encodeURIComponent(id)}/scope`, {
      ...json({ items, confirm }, 'PUT'), headers: { 'Content-Type': 'application/json', 'If-Match': `"${token}"` },
    }),
  getPlan: (id: string) => request<Plan>(`/api/v1/projects/${encodeURIComponent(id)}/plan`),
  getOperationPlan: (id: string) => request<OperationPlan>(`/api/v1/projects/${encodeURIComponent(id)}/operation-plan`),
  confirmOperationPlan: (id: string, sourceId: string) => request<OperationPlan>(
    `/api/v1/projects/${encodeURIComponent(id)}/operation-plan/confirm`, json({ sourceId, requestId: crypto.randomUUID() })),
  saveOperationPlan: (id: string, editToken: string, body: PlanDraft) => request<OperationPlan>(
    `/api/v1/projects/${encodeURIComponent(id)}/operation-plan`, json({ editToken, body }, 'PUT')),
  sendOperationPlanFeedback: (id: string, editToken: string, featureId: string, instruction: string) => request<OperationPlan>(
    `/api/v1/projects/${encodeURIComponent(id)}/operation-plan/feedback`, json({ editToken, featureId, instruction, requestId: crypto.randomUUID() })),
  savePlan: (id: string, draft: PlanDraft, editToken: string) =>
    request<Plan>(`/api/v1/projects/${encodeURIComponent(id)}/plan`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json', 'If-Match': `"${editToken}"` },
      body: JSON.stringify({ draft }),
    }),
  generateScripts: (id: string, requestId: string, submission?: { draft: PlanDraft; editToken: string }) =>
    request<{ taskId: string }>(`/api/v1/projects/${encodeURIComponent(id)}/scripts`, json({ requestId, ...submission })),
  generateOperationScripts: (id: string, operationPlanToken: string) => request<{ taskId: string }>(
    `/api/v1/projects/${encodeURIComponent(id)}/scripts`, json({ operationPlanToken, requestId: crypto.randomUUID() })),
  confirmRehearsal: (id: string, taskId: string, confirmationId: string) => request<Task>(
    `/api/v1/projects/${encodeURIComponent(id)}/scripts/${encodeURIComponent(taskId)}/confirm`, json({ confirmationId })),
  listScripts: (id: string) => request<ScriptArtifact[]>(`/api/v1/projects/${encodeURIComponent(id)}/artifacts?kind=script`),
  startRecording: (id: string, body: { requestId: string; planToken: string; scriptArtifactId: string }) =>
    request<{ taskId: string }>(`/api/v1/projects/${encodeURIComponent(id)}/recordings`, json(body)),
  listCaptures: (id: string) => request<CaptureArtifact[]>(`/api/v1/projects/${encodeURIComponent(id)}/artifacts?kind=capture`),
  listArtifacts: (id: string) => request<MediaArtifact[]>(`/api/v1/projects/${encodeURIComponent(id)}/artifacts`),
  openDeliveryFolder: (id: string, artifactId?: string) => {
    const item = artifactId ? `artifacts/${encodeURIComponent(artifactId)}` : 'plan';
    return request<void>(`/api/v1/projects/${encodeURIComponent(id)}/${item}/open-folder`, json({}));
  },
  startRender: (id: string, body: { requestId: string } &
    ({ captureArtifactId: string; settingsOverride?: RenderStyle } | { videoArtifactId: string } | { retryRenderTaskId: string })) =>
    request<{ taskId: string }>(`/api/v1/projects/${encodeURIComponent(id)}/renders`, json(body)),
  openMediaStudio: (id: string, videoArtifactId: string) =>
    request<{ url: string }>(`/api/v1/projects/${encodeURIComponent(id)}/media-studio`, json({ videoArtifactId })),
  listReviews: (id: string, videoArtifactId: string) =>
    request<Review[]>(`/api/v1/projects/${encodeURIComponent(id)}/reviews?videoArtifactId=${encodeURIComponent(videoArtifactId)}`),
  saveReview: (id: string, body: Omit<Review, 'id'> & { videoArtifactId: string }) =>
    request<Review>(`/api/v1/projects/${encodeURIComponent(id)}/reviews`, json(body)),
  openPreview: (id: string) => request<{ previewUrl: string }>(
    `/api/v1/projects/${encodeURIComponent(id)}/preview`, { method: 'POST' },
  ),
  createProject: (body: { title: string; brief: string; scopeReview?: boolean; connectionId?: string;
    template?: { uiPreset: DemoUiPreset; recording: SettingsValues } }) => request<Project>('/api/v1/projects', json(body)),
  deleteProject: (id: string) => request<void>(`/api/v1/projects/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  patchProject: (id: string, body: { title?: string; brief?: string; connectionId?: string | null }) =>
    request<Project>(`/api/v1/projects/${encodeURIComponent(id)}`, json(body, 'PATCH')),
  listMessages: (projectId: string, conversationId?: string | null) => {
    const query = new URLSearchParams({ recent: 'true' });
    if (conversationId) query.set('conversationId', conversationId);
    return request<{ conversationId?: string; items: Message[]; nextAfterId: string | null }>(`/api/v1/projects/${encodeURIComponent(projectId)}/messages?${query}`);
  },
  postMessage: (projectId: string, body: AiMessageRequest | { requestId: string; retryScopeTaskId: string }) =>
    request<{ taskId: string; projectId: string; conversationId: string; state: Task['state']; requestId: string }>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/messages`, json(body),
    ),
  getAiInput: (projectId: string, taskId: string) => request<AiInputRecord>(
    `/api/v1/tasks/${encodeURIComponent(taskId)}/ai-input?${new URLSearchParams({ projectId })}`),
  getTask: (taskId: string) => request<Task>(`/api/v1/tasks/${encodeURIComponent(taskId)}`),
  respondInput: (taskId: string, body: { requestId: string; choice?: string; text?: string; response?: Record<string, unknown> }) =>
    request<Task>(`/api/v1/tasks/${encodeURIComponent(taskId)}/input`, json(body)),
  cancelTask: (taskId: string) => request<Task>(`/api/v1/tasks/${encodeURIComponent(taskId)}/cancel`, json({ reason: 'user-requested' })),
};

function settingsPath(id?: string) {
  return id ? `/api/v1/projects/${encodeURIComponent(id)}/settings` : '/api/v1/settings';
}

export function artifactContentUrl(projectId: string, artifactId: string, download = false) {
  return `/api/v1/artifacts/${encodeURIComponent(artifactId)}/content?projectId=${encodeURIComponent(projectId)}${download ? '&download=1' : ''}`;
}

export function isTaskActive(state: Task['state'] | undefined): boolean {
  return state === 'queued' || state === 'running' || state === 'waiting_input' || state === 'cancelling';
}
