import type { EventRecord, StudioRepository } from './store/repository.js';
import { safeTraceSpan, traceErrorCode, type TraceSpan } from './run-trace.js';

export type PublicTaskEvent = {
  taskId: string;
  seq: number;
  type: string;
  at: string;
  payload: unknown;
};

const terminalEvents = new Set(['task.succeeded', 'task.failed', 'task.cancelled', 'task.interrupted']);
const batchSize = 200;

export async function* readTaskEvents(
  repository: StudioRepository,
  taskId: string,
  afterSeq: number,
  signal: AbortSignal,
  pollMs = 100,
  diagnostic = false,
): AsyncGenerator<PublicTaskEvent> {
  let cursor = afterSeq;
  while (!signal.aborted) {
    const batch = repository.listEvents(taskId, cursor, batchSize, diagnostic);
    for (const item of batch) {
      if (signal.aborted || item.seq <= cursor) continue;
      cursor = item.seq;
      const event = diagnostic ? toDiagnosticEvent(item) : toPublicEvent(item);
      if (event) yield event;
      if (terminalEvents.has(item.type)) return;
    }
    if (batch.length === batchSize) continue;
    const task = repository.getTask(taskId);
    if (!task) return;
    if (isTerminal(task.state) && !batch.length) return;
    await wait(pollMs, signal);
  }
}

const visiblePhases = new Set(['queued', 'running', 'waiting_input', 'cancelling', 'build_system', 'prepare', 'record', 'render']);

function toDiagnosticEvent(item: EventRecord): PublicTaskEvent | null {
  const event = toPublicEvent(item);
  const input = (item.payload ?? {}) as { phase?: string; code?: string; sourceArtifactId?: string; ok?: boolean };
  if (item.type === 'trace.span') {
    const span = safeTraceSpan(item.payload as TraceSpan);
    return span ? { ...event, payload: span } : null;
  }
  if (item.type === 'task.phase') {
    if (!input.phase || !visiblePhases.has(input.phase)) return null;
    return { ...event, payload: { phase: input.phase } };
  }
  if (item.type === 'tool.started' || item.type === 'tool.finished') {
    return { ...event, payload: typeof input.ok === 'boolean' ? { ok: input.ok } : {} };
  }
  return { ...event, payload: { errorCode: traceErrorCode(input.code),
    ...(typeof input.sourceArtifactId === 'string' ? { sourcePublished: true } : {}) } };
}

function toPublicEvent(item: EventRecord): PublicTaskEvent {
  return { taskId: item.taskId, seq: item.seq, type: item.type, at: item.createdAt, payload: item.payload };
}

function isTerminal(state: string): boolean {
  return ['succeeded', 'failed', 'cancelled', 'interrupted'].includes(state);
}

function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    const abort = () => done();
    function done() {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      resolve();
    }
    signal.addEventListener('abort', abort, { once: true });
  });
}
