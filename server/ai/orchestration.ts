import { AiTaskError, isScopedSystemTurn, type AiInput, type AiResult, type AiRuntime } from './contracts.js';
import { startTrace } from '../run-trace.js';

type Role = NonNullable<AiInput['agent']>['role'];
type Execute = (input: AiInput, runtime: AiRuntime) => Promise<AiResult>;

export const roles = {
  coordinator: '判断本轮目标',
  inspect: '核对项目资料',
  requirements: '分析演示需求',
  system: '开发演示系统',
  plan: '编排演示方案',
};

export function advisory(input: AiInput) {
  return input.agent?.role === 'coordinator' || input.agent?.role === 'inspect';
}

export function allowedActions(input: AiInput): NonNullable<AiResult['action']>[] {
  return ['reply', ...(!input.agent?.findings ? ['inspect' as const] : []), 'requirements',
    ...(isScopedSystemTurn(input) ? ['system' as const] : [])];
}

function invalid(): never {
  throw new AiTaskError('OUTPUT_INVALID', '本轮 Agent 返回了未经允许的操作或成果，未执行。');
}

export function parseDecision(input: AiInput, value: unknown, nativeSessionRef: string): AiResult {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid();
  const { action, reply } = value as AiResult;
  if (typeof reply !== 'string' || !reply.trim() || reply.length > 8000 || !/[\u3400-\u9fff]/u.test(reply)) invalid();
  if (input.agent?.role === 'inspect') {
    if (Object.keys(value).length !== 1) invalid();
    return { reply: reply.trim(), delivery: null, nativeSessionRef };
  }
  if (!action || !allowedActions(input).includes(action) || Object.keys(value).length !== 2) invalid();
  return { action, reply: reply.trim(), delivery: null, nativeSessionRef };
}

// 子轮次借用外层任务的连接、项目锁和取消信号。只有总控可绑定用户对话。
export async function orchestrate(input: AiInput, runtime: AiRuntime, decide: Execute, deliver: Execute): Promise<AiResult> {
  // 确认与反馈复用用户消息历史，旧项目也要把方案交付放在独立的模型会话内。
  const operation = input.purpose === 'plan' && input.context?.operationPlan;
  const scoped = input.context?.scopeReview && ['acp', 'api-key'].includes(runtime.connection.kind);
  if (input.purpose === 'handoff' || (!operation && !scoped)) return deliver(input, runtime);

  let mainSession = input.nativeSessionRef;
  let findings: string | undefined;
  let step = 0;
  async function run(role: Role, objective?: string) {
    runtime.signal.throwIfAborted();
    const main = role === 'coordinator';
    const readOnly = main || role === 'inspect';
    const turn: AiInput = {
      ...input, agent: { role, objective, findings },
      conversationId: main ? input.conversationId : input.taskId + '-' + role,
      nativeSessionRef: main ? mainSession : null,
      purpose: readOnly ? 'discuss' : role,
      limits: readOnly ? { ...input.limits, maxSteps: Math.min(input.limits.maxSteps, 10),
        maxOutputBytes: Math.min(input.limits.maxOutputBytes, 65536) } : input.limits,
      context: role === 'requirements'
        ? { ...input.context, currentPlan: undefined, uiPreset: undefined, scopeRevision: undefined }
        : input.context,
    };
    const name = 'agent_' + role;
    const callId = name + '-' + ++step;
    const trace = startTrace(runtime, name);
    const releases = new Set<() => Promise<void>>();
    const scopedRuntime: AiRuntime = {
      ...runtime, traceParent: trace.id,
      onAgentEnd: main ? undefined : (release) => releases.add(release),
      invalidateSession: main ? runtime.invalidateSession : undefined,
      async emit(event) {
        if (!main && (event.type === 'session.bound' || event.type === 'session.restarted')) return;
        if (readOnly && event.type === 'message.delta') return;
        await runtime.emit(event);
      },
    };
    try {
      await runtime.emit({ type: 'tool.started', name, callId, label: roles[role] });
      runtime.signal.throwIfAborted();
      const result = await (readOnly ? decide : deliver)(turn, scopedRuntime);
      runtime.signal.throwIfAborted();
      if ((readOnly && result.delivery) || (!main && result.action)) invalid();
      if (main && (!result.action || !allowedActions(turn).includes(result.action))) invalid();
      if (!readOnly && result.delivery && result.delivery.kind !== role &&
          !(role === 'requirements' && turn.context.storyboardFeedback && result.delivery.kind === 'storyboard')) invalid();
      if (objective && !readOnly && !result.delivery) invalid();
      await runtime.emit({ type: 'tool.finished', callId, ok: true, summary: roles[role] + '完成' });
      trace.finish('succeeded');
      return result;
    } catch (error) {
      trace.fail(error, runtime.signal.aborted);
      if (!runtime.signal.aborted) await runtime.emit({ type: 'tool.finished', callId, ok: false, summary: roles[role] + '失败' });
      throw error;
    } finally {
      for (const release of releases) await release();
    }
  }

  // 明确的页面操作不消耗一次额外的总控推理。继续修复沿用已锁定的候选。
  const direct = input.generationCandidate ? 'system' : input.purpose;
  if (direct !== 'discuss') {
    const result = await run(direct);
    return { ...result, nativeSessionRef: mainSession ?? '' };
  }

  let decision = await run('coordinator');
  mainSession = decision.nativeSessionRef;
  if (decision.action === 'inspect') {
    findings = (await run('inspect', decision.reply)).reply;
    decision = await run('coordinator');
    mainSession = decision.nativeSessionRef;
  }
  if (decision.action === 'reply') {
    await runtime.emit({ type: 'message.delta', text: decision.reply });
    return { reply: decision.reply, delivery: null, nativeSessionRef: mainSession };
  }
  if (decision.action !== 'requirements' && decision.action !== 'system') invalid();
  const result = await run(decision.action, decision.reply);
  return { ...result, nativeSessionRef: mainSession };
}
