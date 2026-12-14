import {
  AiTaskError,
  isScopedSystemTurn,
  type AiAdapter,
  type ContextBundle,
  type AiEvent,
  type AiInput,
  type AiResult,
  type AiRuntime,
  type SystemDelivery,
} from './ai/contracts.js';
import { planObject, type Issue } from './plans.js';
import { startTrace } from './run-trace.js';
import { orchestrate } from './ai/orchestration.js';

export type TaskState = 'queued' | 'running' | 'waiting_input' | 'cancelling' | 'succeeded' | 'failed' | 'cancelled' | 'interrupted';

export type TaskSummary = {
  taskId: string;
  projectId: string;
  state: TaskState;
  error?: { code: string; message: string; retryable: boolean };
};

export type TaskRuntimeDependencies = Omit<AiRuntime, 'signal' | 'emit' | 'awaitPermission'>;

type GenerationIssue = { key: string; message: string; rule?: string };
type GenerationHandoff = {
  candidate: SystemDelivery;
  issues: Array<GenerationIssue & { attempts: number }>;
};

export type TaskServiceOptions = {
  adapter: AiAdapter;
  createRuntime(input: AiInput): TaskRuntimeDependencies | Promise<TaskRuntimeDependencies>;
  checkSystem?(delivery: SystemDelivery, signal: AbortSignal, preset: ContextBundle['uiPreset']): Promise<GenerationIssue[]>;
  checkPlan?(input: AiInput, draft: Record<string, unknown>): Issue[];
  onEvent?(taskId: string, event: AiEvent): void | Promise<void>;
  maxEventBytes?: number;
};

type PendingPermission = {
  event: Extract<AiEvent, { type: 'permission.requested' }>;
  resolve(value: unknown): void;
  reject(error: Error): void;
  removeAbort(): void;
};

type TaskRun = {
  input: AiInput;
  controller: AbortController;
  state: TaskState;
  result: AiResult | null;
  generationHandoff?: GenerationHandoff;
  error: AiTaskError | null;
  execution: Promise<void>;
  cancelRequested: boolean;
  permissions: Map<string, PendingPermission>;
};

export class TaskService {
  private readonly runs = new Map<string, TaskRun>();
  private readonly recent = new Map<string, TaskSummary>();
  private readonly activeProjectTasks = new Map<string, string>();
  private readonly maxEventBytes: number;

  constructor(private readonly options: TaskServiceOptions) {
    this.maxEventBytes = options.maxEventBytes ?? 256_000;
  }

  async startAi(input: AiInput): Promise<TaskSummary> {
    if (this.runs.has(input.taskId) || this.recent.has(input.taskId)) throw new AiTaskError('REQUEST_CONFLICT', '任务编号已存在。');
    if (this.activeProjectTasks.has(input.projectId)) {
      throw new AiTaskError('REQUEST_CONFLICT', '该项目已有 AI 任务正在执行。', true);
    }
    const run: TaskRun = {
      input,
      controller: new AbortController(),
      state: 'queued',
      result: null,
      error: null,
      execution: Promise.resolve(),
      cancelRequested: false,
      permissions: new Map(),
    };
    this.runs.set(input.taskId, run);
    this.activeProjectTasks.set(input.projectId, input.taskId);
    run.execution = Promise.resolve().then(() => this.execute(run));
    void run.execution.catch(() => {});
    return this.summary(run);
  }

  async cancel(taskId: string): Promise<TaskSummary> {
    const run = this.runs.get(taskId);
    if (!run) return this.get(taskId);
    if (isTerminal(run.state)) return this.summary(run);
    if (run.state === 'cancelling') return this.summary(run);
    run.cancelRequested = true;
    run.state = 'cancelling';
    run.controller.abort('user-cancelled');
    return this.summary(run);
  }

  async respondInput(taskId: string, requestId: string, response: unknown): Promise<TaskSummary> {
    const run = this.requireRun(taskId);
    const pending = run.permissions.get(requestId);
    if (!pending || run.state !== 'waiting_input') {
      throw new AiTaskError('REQUEST_CONFLICT', '任务当前没有等待此项人工输入。');
    }
    if (pending.event.choices && (!response || typeof response !== 'object' || !('decision' in response) ||
        !pending.event.choices.some(({ id }) => id === response.decision))) {
      throw new AiTaskError('VALIDATION_FAILED', '请选择当前权限请求提供的操作。');
    }
    run.permissions.delete(requestId);
    pending.removeAbort();
    run.state = 'running';
    pending.resolve(response);
    return this.summary(run);
  }

  get(taskId: string): TaskSummary {
    const saved = this.recent.get(taskId);
    return saved ? structuredClone(saved) : this.summary(this.requireRun(taskId));
  }

  async wait(taskId: string): Promise<TaskSummary> {
    const run = this.runs.get(taskId);
    if (!run) return this.get(taskId);
    await run.execution;
    return this.summary(run);
  }

  getResult(taskId: string): AiResult | null {
    return this.recent.has(taskId) ? null : this.requireRun(taskId).result;
  }

  takeGenerationHandoff(taskId: string): GenerationHandoff | undefined {
    if (this.recent.has(taskId)) return undefined;
    const run = this.requireRun(taskId);
    const handoff = run.generationHandoff;
    delete run.generationHandoff;
    return handoff;
  }

  release(taskId: string): void {
    const run = this.runs.get(taskId);
    if (!run || !isTerminal(run.state)) return;
    // 持久化后的迟到等待者只需模型终态。未确认停止的项目仍由 activeProjectTasks 占用。
    this.runs.delete(taskId);
    this.recent.set(taskId, this.summary(run));
    if (this.recent.size > 64) this.recent.delete(this.recent.keys().next().value!);
  }

  async executeOperationPlanRepair(input: AiInput, signal = new AbortController().signal): Promise<AiResult> {
    signal.throwIfAborted();
    const dependencies = await this.options.createRuntime(input);
    return this.executeRound(input, {
      ...dependencies, signal,
      emit: async (event) => {
        if (!signal.aborted && (event.type === 'tool.started' || event.type === 'tool.finished')) {
          await this.options.onEvent?.(input.taskId, event);
        }
      },
    }, 'plan_repair');
  }

  private async executeRound(input: AiInput, runtime: AiRuntime, name = 'round'): Promise<AiResult> {
    const round = startTrace(runtime, name);
    try {
      const result = await this.options.adapter.execute(input, { ...runtime, traceParent: round.id });
      round.finish(runtime.signal.aborted ? 'cancelled' : 'succeeded');
      return result;
    } catch (error) {
      round.fail(error, runtime.signal.aborted);
      throw error;
    }
  }

  private async execute(run: TaskRun): Promise<void> {
    const { input } = run;
    if (run.controller.signal.aborted) {
      this.finishError(run, new AiTaskError('TASK_CANCELLED', 'AI 任务已取消。'));
      return;
    }
    run.state = 'running';
    try {
      const dependencies = await this.options.createRuntime(input);
      const runtime: AiRuntime = {
        ...dependencies,
        signal: run.controller.signal,
        emit: async (event) => {
          if (run.controller.signal.aborted) return;
          const bytes = new TextEncoder().encode(JSON.stringify(event)).length;
          if (bytes > this.maxEventBytes) throw new AiTaskError('LIMIT_EXCEEDED', 'AI 事件超过大小限制。');
          await this.options.onEvent?.(input.taskId, event);
        },
        awaitPermission: (event) => this.awaitPermission(run, event),
      };
      const result = await orchestrate(input, runtime,
        (turn, scoped) => this.executeRound(turn, scoped),
        async (turn, scoped) => {
          const candidate = await this.runWithSystemChecks(run, scoped, turn);
          return this.runWithPlanCheck(turn, scoped, candidate);
        });
      if (run.controller.signal.aborted) {
        this.finishError(run, new AiTaskError('TASK_CANCELLED', 'AI 任务已取消。'));
        return;
      }
      run.result = result;
      run.state = 'succeeded';
      this.releaseProject(run);
    } catch (error) {
      const taskError = error instanceof AiTaskError
        ? error
        : new AiTaskError('CONNECTION_UNAVAILABLE', 'AI 任务执行失败，请检查连接后重试。', true);
      if (run.cancelRequested) {
        this.finishError(run, taskError.code === 'WORKER_LOST' && !taskError.confirmedStopped
          ? taskError
          : new AiTaskError('TASK_CANCELLED', 'AI 任务已停止。', false, taskError.confirmedStopped));
      } else {
        this.finishError(run, taskError);
      }
    } finally {
      for (const pending of run.permissions.values()) {
        pending.removeAbort();
        pending.reject(new AiTaskError('TASK_CANCELLED', 'AI 任务已停止。'));
      }
      run.permissions.clear();
    }
  }

  private async runWithSystemChecks(run: TaskRun, runtime: AiRuntime, input: AiInput): Promise<AiResult> {
    const { checkSystem } = this.options;
    let result: AiResult = input.generationCandidate
      ? { delivery: input.generationCandidate, reply: '已复查上次交接的演示系统。', nativeSessionRef: input.nativeSessionRef ?? '' }
      : await this.executeRound(input, runtime);
    if (!checkSystem || (input.context.scopeReview && !isScopedSystemTurn(input))) return result;

    const maxRepairs = 5;
    const attempts = new Map<string, number>();
    let resumeCandidate = input.generationCandidate;
    for (let attempt = 0; result.delivery?.kind === 'system'; attempt += 1) {
      runtime.signal.throwIfAborted();
      const callId = 'generation-check-' + (attempt + 1);
      const label = attempt === 0 ? '检查生成系统' : `检查第 ${attempt} 次修复`;
      await runtime.emit({ type: 'tool.started', callId, name: 'generation_check', label });
      const trace = startTrace(runtime, 'generation_check');
      let issues: GenerationIssue[];
      try {
        issues = await checkSystem(result.delivery, runtime.signal, input.context.uiPreset);
      } catch (error) {
        trace.finish(runtime.signal.aborted ? 'cancelled' : 'failed', { errorCode: 'GENERATION_CHECK_UNAVAILABLE' });
        runtime.signal.throwIfAborted();
        const summary = error instanceof Error ? error.message : '生成校验环境未能运行。';
        await runtime.emit({ type: 'tool.finished', callId, ok: false, summary });
        throw new AiTaskError('GENERATION_CHECK_UNAVAILABLE', summary, true);
      }
      trace.finish(runtime.signal.aborted ? 'cancelled' : issues.length ? 'failed' : 'succeeded',
        { issueCount: issues.length, rules: issues.flatMap(({ rule }) => rule ? [rule] : []) });
      runtime.signal.throwIfAborted();
      const remaining = issues.map((issue) => ({ ...issue, attempts: attempts.get(issue.key) ?? 0 }));
      const summary = remaining.length ? remaining.map(({ message, attempts }) =>
        `${message}（已尝试修复 ${attempts} 次）`).join('；') : '演示系统生成检查通过';
      await runtime.emit({ type: 'tool.finished', callId, ok: issues.length === 0, summary });
      if (!remaining.length) {
        delete run.generationHandoff;
        return result;
      }
      run.generationHandoff = { candidate: result.delivery, issues: remaining };
      if (remaining.some(({ attempts }) => attempts >= maxRepairs)) {
        throw new AiTaskError('GENERATION_CHECK_FAILED', '自动修复已暂停，请人工接手。' + summary, true);
      }

      // 每次发给模型时按问题计一次，即使该问题在中间几轮消失后又复发。
      for (const key of new Set(issues.map(({ key }) => key))) {
        attempts.set(key, (attempts.get(key) ?? 0) + 1);
      }
      try {
        const repaired = await this.executeRound({
          ...input,
          nativeSessionRef: result.nativeSessionRef || null,
          context: { ...input.context, generationFeedback: issues.map(({ message }) => message), generationCandidate: resumeCandidate },
        }, runtime, 'system_repair');
        if (repaired.delivery?.kind === 'system') resumeCandidate = undefined;
        result = repaired.delivery?.kind === 'system' ? repaired : { ...result, nativeSessionRef: repaired.nativeSessionRef };
      } catch (error) {
        if (!(error instanceof AiTaskError) || error.code !== 'OUTPUT_INVALID') throw error;
        // 回复没有提供可检查的替代版本，复查仍以最后一版有效候选为准。
        runtime.signal.throwIfAborted();
      }
    }
    return result;
  }

  private async runWithPlanCheck(input: AiInput, runtime: AiRuntime, initial: AiResult): Promise<AiResult> {
    const { checkPlan } = this.options;
    const system = isScopedSystemTurn(input) && initial.delivery?.kind === 'system'
      ? initial.delivery : null;
    if (!checkPlan || (!system && input.purpose !== 'plan')) return initial;

    const draftFrom = (result: AiResult) => system
      ? (result.delivery?.kind === 'system' ? result.delivery.planDraft : null)
      : (result.delivery?.kind === 'plan' ? result.delivery.draft : null);
    const inspect = async (draft: Record<string, unknown> | null | undefined, repair: boolean) => {
      runtime.signal.throwIfAborted();
      const callId = repair ? 'plan-check-2' : 'plan-check-1';
      await runtime.emit({ type: 'tool.started', callId, name: 'plan_check', label: repair ? '复查修正后的方案' : '检查演示方案' });
      const trace = startTrace(runtime, 'plan_check');
      let issues: Issue[];
      try {
        issues = draft ? checkPlan(input, draft) : [{ path: '/', code: 'PLAN_MISSING', message: 'AI 未交付方案草稿。' }];
        trace.finish(issues.length ? 'failed' : 'succeeded', { issueCount: issues.length });
      } catch (error) {
        trace.fail(error, runtime.signal.aborted);
        throw error;
      }
      await runtime.emit({ type: 'tool.finished', callId, ok: !issues.length,
        summary: issues.length ? `发现 ${issues.length} 项方案问题` : '方案交付检查通过' });
      return issues;
    };

    const original = draftFrom(initial);
    const issues = await inspect(original, false);
    if (!issues.length) return { ...initial, planIssues: issues };
    try {
      const repaired = await this.executeRound({
        ...input, nativeSessionRef: initial.nativeSessionRef,
        context: { ...input.context, currentPlan: original ?? input.context.currentPlan,
          planFeedback: issues.map((issue) => describePlanIssue(issue, original)) },
      }, runtime, 'plan_repair');
      const draft = draftFrom(repaired);
      if (!draft) return { ...initial, nativeSessionRef: repaired.nativeSessionRef, planIssues: issues };
      const remaining = await inspect(draft, true);
      return { ...(system ? initial : repaired), nativeSessionRef: repaired.nativeSessionRef, planIssues: remaining,
        delivery: system ? { ...system, planDraft: draft } : { kind: 'plan', draft } };
    } catch (error) {
      runtime.signal.throwIfAborted();
      if (error instanceof AiTaskError && !error.confirmedStopped) throw error;
      return { ...initial, planIssues: issues };
    }
  }

  private awaitPermission(
    run: TaskRun,
    event: Extract<AiEvent, { type: 'permission.requested' }>,
  ): Promise<unknown> {
    if (run.controller.signal.aborted) return Promise.reject(new AiTaskError('TASK_CANCELLED', 'AI 任务已停止。'));
    if (run.permissions.has(event.requestId)) return Promise.reject(new AiTaskError('REQUEST_CONFLICT', '人工输入请求编号重复。'));
    run.state = 'waiting_input';
    return new Promise((resolvePermission, rejectPermission) => {
      const abort = () => {
        run.permissions.delete(event.requestId);
        rejectPermission(new AiTaskError('TASK_CANCELLED', 'AI 任务已停止。'));
      };
      run.controller.signal.addEventListener('abort', abort, { once: true });
      run.permissions.set(event.requestId, {
        event,
        resolve: resolvePermission,
        reject: rejectPermission,
        removeAbort: () => run.controller.signal.removeEventListener('abort', abort),
      });
    });
  }

  private finishError(run: TaskRun, error: AiTaskError): void {
    run.error = error;
    if (error.code === 'TASK_CANCELLED') run.state = 'cancelled';
    else if (!error.confirmedStopped && (error.code === 'WORKER_LOST' || error.code === 'TIMEOUT')) run.state = 'interrupted';
    else run.state = 'failed';
    if (error.confirmedStopped) this.releaseProject(run);
  }

  private releaseProject(run: TaskRun): void {
    if (this.activeProjectTasks.get(run.input.projectId) === run.input.taskId) {
      this.activeProjectTasks.delete(run.input.projectId);
    }
  }

  private summary(run: TaskRun): TaskSummary {
    const value: TaskSummary = { taskId: run.input.taskId, projectId: run.input.projectId, state: run.state };
    if (run.error) value.error = { code: run.error.code, message: run.error.message, retryable: run.error.retryable };
    return value;
  }

  private requireRun(taskId: string): TaskRun {
    const run = this.runs.get(taskId);
    if (!run) throw new AiTaskError('VALIDATION_FAILED', '找不到此 AI 任务。');
    return run;
  }
}

function describePlanIssue(issue: Issue, draft: Record<string, unknown> | null | undefined): string {
  const location = /^\/steps\/(\d+)(?:\/actions\/(\d+)\/target)?(?:\/|$)/.exec(issue.path);
  if (!location) return `${issue.path} ${issue.message}`;
  const step = planObject(Array.isArray(draft?.steps) ? draft.steps[Number(location[1])] : null);
  const action = planObject(Array.isArray(step?.actions) ? step.actions[Number(location[2])] : null);
  const target = typeof action?.target === 'string' ? ` · 目标 ${action.target}` : '';
  return `第 ${Number(location[1]) + 1} 步${target}（${issue.path}）${issue.message}`;
}

function isTerminal(state: TaskState): boolean {
  return ['succeeded', 'failed', 'cancelled', 'interrupted'].includes(state);
}
