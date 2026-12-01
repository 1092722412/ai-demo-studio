import type { DemoUiPreset, DemoUiSnapshot } from '../shared/demo-ui-presets.mjs';

export type Project = {
  id: string;
  title: string;
  brief: string;
  stage: string;
  connectionId: string | null;
  currentSourceId: string | null;
  sourceUiPreset?: DemoUiSnapshot | null;
  currentVideoId: string | null;
  currentConversationId: string | null;
  activeTasks: string[];
  latestRecordingTaskId: string | null;
  latestRenderTaskId: string | null;
  createdAt: string;
  updatedAt: string;
};

export type Message = {
  id: string;
  conversationId: string;
  taskId: string | null;
  role: 'user' | 'assistant' | 'tool';
  text: string;
  state: 'pending' | 'complete' | 'partial';
  createdAt: string;
};

export type Task = {
  uiPreset?: DemoUiSnapshot | null;
  taskId: string;
  projectId: string;
  conversationId: string | null;
  kind: string;
  purpose: string | null;
  state: 'queued' | 'running' | 'waiting_input' | 'cancelling' | 'succeeded' | 'failed' | 'cancelled' | 'interrupted';
  phase: string;
  result: unknown;
  error: { code: string; message: string; retryable: boolean; field?: string; lastCompletedStepId?: string;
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
export type PresentationPresets = {
  activeId: number | null;
  presets: Array<{ id: number; profile: SettingsValues }>;
  editToken: string;
};
export type ConnectionProbe = { available: boolean; capabilities: { purposes: string[] }; detail: string };
export type Connection = { id: string; name: string; kind: string; model: string | null; enabled: boolean; lastProbe: (ConnectionProbe & { at: string }) | null };
export type Attachment = { id: string; taskId: string | null; metadata?: { name?: string }; extractionState?: Task['state']; extractionError?: { message: string } };
export type PlanDraft = Record<string, unknown>;
export type ScopeRow = {
  id?: string;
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
  publishedToken: string | null; previewTargets: Record<string, string> };
export type PlanIssue = { path: string; code: string; message: string };
export type Plan = {
  proposal?: PlanDraft | null;
  proposalIssues?: PlanIssue[];
  reviewedProposal?: { draft: PlanDraft | null; reply: string; issues: PlanIssue[] };
  projectId: string; draft: PlanDraft; state: 'draft' | 'ready' | 'needs_update';
  issues: PlanIssue[]; editToken: string;
  sourceArtifactId: string | null; updatedAt: string;
};
export type ScriptArtifact = {
  id: string; state: 'available' | 'partial' | 'missing'; stale: boolean; createdAt: string;
  metadata?: { planToken?: string; sourceArtifactId?: string };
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
  probeConnection: (id: string) => request<ConnectionProbe>(`/api/v1/connections/${encodeURIComponent(id)}/probe`, json({})),
  readSettings: (id?: string) => request<Settings>(settingsPath(id)),
  readDemoUiPreset: () => request<SavedDemoUiPreset>('/api/v1/demo-ui-preset'),
  saveDemoUiPreset: (preset: DemoUiPreset, token: string) => request<SavedDemoUiPreset>('/api/v1/demo-ui-preset', {
    ...json(preset, 'PUT'), headers: { 'Content-Type': 'application/json', 'If-Match': `"${token}"` },
  }),
  readRecordingAddress: () => request<{ hostname: string | null; editToken: string }>('/api/v1/recording-address'),
  saveRecordingAddress: (hostname: string, editToken: string) =>
    request<{ hostname: string | null; editToken: string }>('/api/v1/recording-address', {
      ...json({ hostname }, 'PUT'), headers: { 'Content-Type': 'application/json', 'If-Match': `"${editToken}"` },
    }),
  readPresentationPresets: () => request<PresentationPresets>('/api/v1/presentation-presets'),
  savePresentationPreset: (id: number, values: SettingsValues | undefined, activate: boolean, token: string) =>
    request<PresentationPresets>('/api/v1/presentation-presets', {
      ...json({ id, values, activate }, 'PUT'), headers: { 'Content-Type': 'application/json', 'If-Match': `"${token}"` },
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
  savePlan: (id: string, draft: PlanDraft, editToken: string) =>
    request<Plan>(`/api/v1/projects/${encodeURIComponent(id)}/plan`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json', 'If-Match': `"${editToken}"` },
      body: JSON.stringify({ draft }),
    }),
  previewSpeech: (id: string, text: string) =>
    request<{ taskId: string }>(`/api/v1/projects/${encodeURIComponent(id)}/speech-preview`, json({ text })),
  generateScripts: (id: string, requestId: string, submission?: { draft: PlanDraft; editToken: string }) =>
    request<{ taskId: string }>(`/api/v1/projects/${encodeURIComponent(id)}/scripts`, json({ requestId, ...submission })),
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
    ({ captureArtifactId: string; settingsOverride?: RenderStyle } | { videoArtifactId: string })) =>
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
  createProject: (body: { title: string; brief: string; scopeReview?: boolean }) => request<Project>('/api/v1/projects', json(body)),
  deleteProject: (id: string) => request<void>(`/api/v1/projects/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  patchProject: (id: string, body: { title?: string; brief?: string; connectionId?: string | null }) =>
    request<Project>(`/api/v1/projects/${encodeURIComponent(id)}`, json(body, 'PATCH')),
  listMessages: (projectId: string, conversationId?: string | null) => {
    const query = new URLSearchParams({ recent: 'true' });
    if (conversationId) query.set('conversationId', conversationId);
    return request<{ conversationId?: string; items: Message[]; nextAfterId: string | null }>(`/api/v1/projects/${encodeURIComponent(projectId)}/messages?${query}`);
  },
  postMessage: (projectId: string, body: { requestId: string; conversationId?: string; purpose: 'discuss' | 'requirements' | 'system' | 'plan'; text: string; scopeToken?: string; scopeAnswers?: ScopeAnswer[] }) =>
    request<{ taskId: string; projectId: string; conversationId: string; state: Task['state']; requestId: string }>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/messages`, json(body),
    ),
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
