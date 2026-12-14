import type { DemoUiSnapshot } from '../../shared/demo-ui-presets.mjs';
import type { StoryboardScene } from '../../shared/storyboard.mjs';
import type { Issue } from '../plans.js';

export type AiPurpose = 'discuss' | 'requirements' | 'system' | 'plan' | 'handoff';
export type AiTextSource = 'user' | 'project' | 'action';

export type AiCapabilities = {
  streamText: boolean;
  resume: boolean;
  cancel: boolean;
  tools: boolean;
  structuredOutput: boolean;
  purposes: AiPurpose[];
};

export type ContextBundle = {
  instruction: string;
  brief: string;
  requirements: Array<{
    id: string;
    text: string;
    outcome: string;
    system?: string;
    demonstration?: string;
    question?: string;
    recommendation?: string;
    scene?: StoryboardScene | null;
    sourceRef: { artifactId: string; locator: string; quote: string } | null;
  }>;
  messages: Array<{ role: 'user' | 'assistant'; text: string }>;
  fileIndex: Array<{ artifactId: string; path: string; bytes: number }>;
  currentPlan?: unknown;
  sourceBinding?: { sourceId: string; kind: 'generated' | 'imported'; adapterId: string } | null;
  operationPlan?: { mode: 'confirm' | 'feedback' | 'prepare' | 'repair'; featureId?: string };
  scopeReview?: boolean;
  scopeConfirmed?: boolean;
  scopeRevision?: 'allowed' | 'stale';
  storyboardFeedback?: { itemId: string; scene: StoryboardScene | null };
  uiPreset?: DemoUiSnapshot | null;
  generationFeedback?: string[];
  generationCandidate?: SystemDelivery;
  planFeedback?: string[];
  handoff?: {
    stage: string;
    scriptReady: boolean;
    recording?: { state: string; message?: string };
    video?: { videoArtifactId: string; timeMs: number; durationMs: number;
      cues: { startMs: number; endMs: number; text: string }[] };
  };
  attachmentIndex?: Array<{ artifactId: string; path: string; mime: string; bytes: number; name: string }>;
  skill: { name: string; text: string; digest: string };
  toolNames: string[];
};

export type ResolvedConnection = {
  id: string;
  kind: 'codex' | 'external' | 'api-key' | 'acp';
  provider: string;
  model: string;
  baseUrl?: string | null;
  credential?: string | null;
  agentId?: string;
  executablePath?: string;
  authMethod?: string;
  checkedVersion?: string;
};

export type AiInput = {
  agent?: { role: 'coordinator' | 'inspect' | 'requirements' | 'system' | 'plan'; objective?: string; findings?: string };
  taskId: string;
  projectId: string;
  conversationId: string;
  purpose: AiPurpose;
  scopeItemIds?: string[];
  textSource?: AiTextSource;
  messageId: string;
  context: ContextBundle;
  generationCandidate?: SystemDelivery;
  nativeSessionRef: string | null;
  limits: { maxSteps: number; maxOutputBytes: number };
};

export function isScopedSystemTurn({ purpose, context }: AiInput): boolean {
  return context?.scopeReview === true && (purpose === 'system' ||
    (purpose === 'discuss' && context.scopeRevision === 'allowed'));
}

export type AiEvent =
  | { type: 'session.bound'; nativeSessionRef: string }
  | { type: 'session.restarted'; description: string }
  | { type: 'message.delta'; text: string }
  | { type: 'tool.started'; callId: string; name: string; label: string }
  | { type: 'tool.finished'; callId: string; ok: boolean; summary: string }
  | {
      type: 'permission.requested';
      requestId: string;
      description: string;
      options: string[];
      choices?: Array<{ id: string; label: string }>;
      questions?: Array<{
        id: string;
        header: string;
        question: string;
        isOther: boolean;
        isSecret: boolean;
        options: Array<{ label: string; description: string }> | null;
      }>;
    };

export type ToolCallContext = { taskId: string; projectId: string; purpose: AiPurpose };
export type ToolGateway = {
  call(
    name: string,
    args: unknown,
    context: ToolCallContext,
  ): Promise<{ ok: boolean; data?: unknown; error?: { code: string; message: string } }>;
};

export type AiRuntime = import('../run-trace.js').TraceRuntime & {
  connection: ResolvedConnection;
  projectRoot: string;
  signal: AbortSignal;
  emit(event: AiEvent): Promise<void>;
  tools: ToolGateway;
  awaitPermission?(event: Extract<AiEvent, { type: 'permission.requested' }>): Promise<unknown>;
  invalidateSession?(nativeSessionRef: string): void;
  onAgentEnd?(release: () => Promise<void>): void;
  recordInput?(entry: AiInputEntry): void;
  priorSkill?(threadId: string, digest: string): SkillReadRef | null;
};

export type SkillReadRef = { taskId: string; turnKey: string };
export type AiInputEntry = { turnKey: string } & (
  | { kind: 'request'; prompt: string; model: string | null; outputSchema: unknown; purpose: AiPurpose;
      reason: 'initial' | 'system-repair' | 'plan-repair' | 'skill-reload'; reusedFrom: SkillReadRef | null; userMessage: string; textSource: AiTextSource }
  | { kind: 'acknowledged' }
  | { kind: 'tool'; name: string; callId: string; args: Record<string, unknown>; ok: boolean; text: string }
  | { kind: 'skill-state'; threadId: string; digest: string | null }
);

export type SystemDelivery = {
  kind: 'system';
  project: Record<string, unknown>;
  skill: { name: string; digest: string };
  planDraft?: Record<string, unknown> | null;
  previewTargets?: unknown;
};

export type RequirementItem = {
  id?: string;
  text: string;
  sourceRef?: { artifactId: string; locator: string; quote: string } | null;
  outcome: string;
  system?: string;
  demonstration?: string;
  question?: string;
  recommendation?: string;
  confirmed: false;
};

export type RequirementsDelivery = {
  kind: 'requirements';
  items: Array<RequirementItem & { scene?: StoryboardScene | null }>;
};

export type StoryboardDelivery = {
  kind: 'storyboard';
  scene: StoryboardScene;
  requirement: (RequirementItem & { id: string }) | null;
};

export type PlanDelivery = { kind: 'plan'; draft: Record<string, unknown> };
export type AiDelivery = SystemDelivery | RequirementsDelivery | StoryboardDelivery | PlanDelivery | null;

export type AiResult = {
  action?: 'reply' | 'inspect' | 'requirements' | 'system';
  reply: string;
  nativeSessionRef: string;
  delivery: AiDelivery;
  planIssues?: Issue[];
};

export type AiErrorCode =
  | 'VALIDATION_FAILED'
  | 'CONNECTION_UNAVAILABLE'
  | 'AUTH_REQUIRED'
  | 'ACCESS_DENIED'
  | 'QUOTA_EXCEEDED'
  | 'CAPABILITY_UNSUPPORTED'
  | 'REQUEST_CONFLICT'
  | 'OUTPUT_INVALID'
  | 'SOURCE_CHECK_FAILED'
  | 'GENERATION_CHECK_FAILED'
  | 'GENERATION_CHECK_UNAVAILABLE'
  | 'LIMIT_EXCEEDED'
  | 'TIMEOUT'
  | 'WORKER_LOST'
  | 'TASK_CANCELLED';

export class AiTaskError extends Error {
  constructor(
    readonly code: AiErrorCode,
    message: string,
    readonly retryable = false,
    readonly confirmedStopped = true,
  ) {
    super(message);
    this.name = 'AiTaskError';
  }
}

export type AiAdapter = {
  probe(connection: ResolvedConnection, options?: { full?: boolean }): Promise<{
    available: boolean;
    capabilities: AiCapabilities;
    detail: string;
    checks?: { startup: boolean; structuredOutput: boolean; tools: boolean };
    model?: string | null;
    version?: string;
    status?: 'ready' | 'startup' | 'auth_required' | 'failed';
  }>;
  execute(input: AiInput, runtime: AiRuntime): Promise<AiResult>;
};
