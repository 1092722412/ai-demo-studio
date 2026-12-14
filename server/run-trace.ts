import { randomUUID } from 'node:crypto';

export type TraceState = 'running' | 'succeeded' | 'failed' | 'cancelled' | 'interrupted';
export type TraceSpan = {
  id: string;
  parentId?: string;
  name: string;
  state: TraceState;
  tool?: string;
  argumentCount?: number;
  deliverySource?: 'tool' | 'messages' | 'legacy_text';
  fragmentCount?: number;
  issueCount?: number;
  rules?: string[];
  errorCode?: string;
};
export type TraceRuntime = { recordTrace?(span: TraceSpan): void; traceParent?: string };

const names = new Set(['agent_coordinator', 'agent_inspect', 'agent_requirements', 'agent_system', 'agent_plan',
  'round', 'system_repair', 'plan_repair', 'acp_launch', 'acp_spawn', 'initialize', 'session/new',
  'session/resume', 'session/load', 'session/prompt', 'acp_delivery', 'acp_tool', 'project_tool', 'generation_check', 'plan_check']);
const tools = new Set(['get_demo_brief', 'read_attachment', 'load_bid_demo_system_skill', 'get_current_source',
  'submit_operation_plan', 'submit_demo_system', 'submit_requirements', 'read', 'edit', 'delete', 'move', 'search', 'execute', 'think', 'fetch', 'switch_mode', 'other']);
const errors = new Set(['TASK_CANCELLED', 'WORKER_LOST', 'TIMEOUT', 'AUTH_REQUIRED', 'QUOTA_EXCEEDED', 'ACCESS_DENIED',
  'CONNECTION_UNAVAILABLE', 'CAPABILITY_UNSUPPORTED', 'OUTPUT_INVALID', 'LIMIT_EXCEEDED', 'SOURCE_CHECK_FAILED',
  'GENERATION_CHECK_FAILED', 'GENERATION_CHECK_UNAVAILABLE', 'PLAN_CHECK_FAILED', 'REQUEST_CONFLICT', 'VALIDATION_FAILED',
  'TOOL_FAILED']);
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u;
const rules = new Set(['business-api', 'navigation', 'filters', 'pagination']);

export function traceErrorCode(value: unknown) {
  return typeof value === 'string' && errors.has(value) ? value : undefined;
}

// 数据库只接收固定枚举、工作台生成的标识和计数。
export function safeTraceSpan(span: TraceSpan): TraceSpan | null {
  if (!span || !names.has(span.name) || !uuid.test(span.id) ||
      !['running', 'succeeded', 'failed', 'cancelled', 'interrupted'].includes(span.state)) return null;
  return {
    id: span.id, name: span.name, state: span.state,
    parentId: span.parentId && uuid.test(span.parentId) ? span.parentId : undefined,
    tool: span.tool && tools.has(span.tool) ? span.tool : undefined,
    argumentCount: count(span.argumentCount),
    deliverySource: span.deliverySource && ['tool', 'messages', 'legacy_text'].includes(span.deliverySource) ? span.deliverySource : undefined,
    fragmentCount: count(span.fragmentCount),
    issueCount: count(span.issueCount),
    rules: Array.isArray(span.rules) ? [...new Set(span.rules.filter((rule) => rules.has(rule)))] : undefined,
    errorCode: traceErrorCode(span.errorCode),
  };
}

function count(value: number | undefined) {
  return value !== undefined && Number.isSafeInteger(value) && value >= 0 && value <= 10000 ? value : undefined;
}

export function startTrace(runtime: TraceRuntime, name: string,
  details: Pick<TraceSpan, 'tool' | 'argumentCount' | 'deliverySource' | 'fragmentCount'> = {}) {
  const span = { id: randomUUID(), parentId: runtime.traceParent, name, ...details };
  runtime.recordTrace?.({ ...span, state: 'running' });
  let finished = false;
  return {
    id: span.id,
    finish(state: Exclude<TraceState, 'running'>, details: Pick<TraceSpan, 'issueCount' | 'rules' | 'errorCode' | 'deliverySource'> = {}) {
      if (finished) return;
      finished = true;
      runtime.recordTrace?.({ ...span, ...details, state });
    },
    fail(error: unknown, cancelled = false) {
      const code = error && typeof error === 'object' && 'code' in error ? traceErrorCode(error.code) : undefined;
      if ((code === 'WORKER_LOST' || code === 'TIMEOUT') && error && typeof error === 'object' &&
          'confirmedStopped' in error && error.confirmedStopped === false) {
        this.finish('interrupted', { errorCode: code });
      } else {
        this.finish(cancelled || code === 'TASK_CANCELLED' ? 'cancelled' : 'failed', { errorCode: code });
      }
    },
  };
}
