import { client, ndJsonStream, PROTOCOL_VERSION } from '@agentclientprotocol/sdk';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { AiTaskError, isScopedSystemTurn } from '../../dist-server/ai/contracts.js';
import { advisory } from '../../dist-server/ai/orchestration.js';
import { findAcpAgent } from '../../dist-server/ai/agent-registry.js';
import { startTrace } from '../../dist-server/run-trace.js';
import { contextForMcp, describeAiRequest, loadProjectSpec, parseAiDelivery, recordProjectRead } from '../../dist-server/ai/project-exchange.js';
import { callProjectTool, demoSystemTool, operationPlanTool, requirementsToolName } from './project-tools.mjs';
import { launchAcpAgent, spawnAcpProcess, stopAcpProcess } from './acp-launch.mjs';

const helper = fileURLToPath(new URL('./context-mcp.mjs', import.meta.url));
const cancelled = () => new AiTaskError('TASK_CANCELLED', 'ACP 任务已停止。');
const stopUnconfirmed = () => new AiTaskError('WORKER_LOST', '无法确认 ACP 进程树已退出，任务已中断。', false, false);
const authError = () => new AiTaskError('AUTH_REQUIRED', '请完成该 Agent 的 CLI 登录，或检查配置的凭据。');
const delayError = (message) => new AiTaskError('TIMEOUT', message, true);
const noPermission = { outcome: { outcome: 'cancelled' } };
const startupMs = 10000;
const extendedSessionMs = 25000;
const cancelMs = 3500;
const systemToolLimit = 120;
const probeAttachmentId = 'probe-attachment';

function isProbeAttachmentRead(args) {
  return args?.artifactId === probeAttachmentId && args.offset === 0 && args.limit === 1 && Object.keys(args).length === 3;
}

function acpDeliveryText(output) {
  const text = output.trim();
  if (text.startsWith('{')) return text;

  // 进度和交付可能紧接在一起。只提取唯一的候选起点，完整内容仍由 JSON 解析器检查。
  const boundaries = text.matchAll(/(?:(\x60{3})(?:json)?[\t ]*\r?\n[\t ]*)?(\{\s*"reply"\s*:)/gi);
  const boundary = boundaries.next().value;
  if (!boundary || !boundaries.next().done) return text;
  const start = boundary.index + boundary[0].length - boundary[2].length;
  if (!boundary[1]) return text.slice(start);

  const closingFence = /\r?\n[\t ]*\x60{3}$/.exec(text);
  return closingFence ? text.slice(start, closingFence.index) : text;
}

function selectTextDelivery(messages, output, parse) {
  if (!messages.size) return { result: parse(acpDeliveryText(output)), deliverySource: 'legacy_text' };
  let delivery;
  let failure;
  for (const [messageId, message] of [...messages, [null, output]]) {
    const text = acpDeliveryText(message);
    if (!text.startsWith('{')) continue;
    let candidate;
    try {
      candidate = parse(text);
    } catch (error) {
      if (!(error instanceof AiTaskError)) throw error;
      failure = error;
      continue;
    }
    if (delivery && !isDeepStrictEqual(delivery.result, candidate)) {
      throw new AiTaskError('OUTPUT_INVALID', 'Agent 返回了多份不同的有效交付，无法确定本轮结果。', true);
    }
    delivery ??= { result: candidate, deliverySource: messageId ? 'messages' : 'legacy_text' };
  }
  if (delivery) return delivery;
  throw failure ?? new AiTaskError('OUTPUT_INVALID', 'Agent 未提供可识别的交付消息。', true);
}

export function createAcpAdapter(systemRoot, { launch = launchAcpAgent, findAgent = findAcpAgent } = {}) {
  const active = new Map();
  const workspaces = new Map();

  async function run(input, runtime, probe) {
    const { connection } = runtime;
    const pi = connection.kind === 'api-key';
    const readOnlyTurn = advisory(input);
    const agent = pi ? { id: 'pi-studio', platforms: [process.platform] } : findAgent(connection.agentId);
    if (!agent?.platforms.includes(process.platform)) throw new AiTaskError('CAPABILITY_UNSUPPORTED', '此 Agent 暂不支持当前操作系统。');
    const key = JSON.stringify([input.projectId, connection.id, input.conversationId]);
    if (active.has(key)) throw new AiTaskError('REQUEST_CONFLICT', '当前会话已有 ACP 任务。');
    const controller = new AbortController();
    const signal = AbortSignal.any([runtime.signal, controller.signal]);
    let promptTraceId;
    const promptTraceRuntime = () => ({ ...runtime, traceParent: promptTraceId ?? runtime.traceParent });
    async function traceCall(name, invoke) {
      const trace = startTrace(runtime, name);
      if (name === 'session/prompt') promptTraceId = trace.id;
      try {
        const result = await invoke();
        if (signal.aborted || (name === 'session/prompt' && result.stopReason === 'cancelled')) {
          trace.finish('cancelled', { errorCode: 'TASK_CANCELLED' });
        } else if (name === 'session/prompt' && result.stopReason !== 'end_turn') {
          trace.finish('failed', { errorCode: 'OUTPUT_INVALID' });
        } else trace.finish('succeeded');
        return result;
      } catch (error) {
        trace.fail(error, signal.aborted);
        throw error;
      }
    }
    let markDone;
    const done = new Promise((resolve) => { markDone = resolve; });
    active.set(key, { projectId: input.projectId, controller, done });
    let directory;
    let child;
    let rpc;
    let bridge;
    let payload;
    let sessionId;
    let promptActive = false;
    let cancelTimer;
    let rejectStop;
    let shutdown;
    let quit;
    let quitCalled = false;
    let failure;
    let updates = Promise.resolve();
    const failed = new Promise((_, reject) => { quit = reject; });
    failed.catch(() => {});
    const interruption = new Promise((_, reject) => { rejectStop = reject; });
    interruption.catch(() => {});
    const fail = (error) => {
      if (quitCalled) return;
      quitCalled = true;
      failure = error;
      quit(error);
    };
    function stopChild() {
      if (!shutdown && child) shutdown = stopAcpProcess(child);
      return shutdown ?? Promise.resolve(true);
    }
    function stop() {
      bridge?.revoke();
      if (!promptActive) {
        rejectStop(cancelled());
        return;
      }
      Promise.resolve().then(() => rpc.agent.notify('session/cancel', { sessionId })).catch(() => {});
      cancelTimer = setTimeout(() => {
        void stopChild().then((confirmed) => rejectStop(confirmed ? cancelled() : stopUnconfirmed()), () => rejectStop(stopUnconfirmed()));
      }, cancelMs);
    }
    signal.addEventListener('abort', stop, { once: true });
    try {
      if (signal.aborted) throw cancelled();
      directory = !pi && !probe && workspaces.get(key)?.directory;
      if (!directory) {
        directory = await mkdtemp(join(tmpdir(), 'studio-acp-'));
        if (!probe && !pi) {
          workspaces.set(key, { directory, projectId: input.projectId });
          // 保留到本次专业任务的校验和修复结束，不占用主会话目录。
          runtime.onAgentEnd?.(async () => {
            if (workspaces.get(key)?.directory !== directory) return;
            workspaces.delete(key);
            await removeWorkspace(directory);
          });
        }
      }
      const executable = await traceCall('acp_launch', () => launch(agent, connection, directory, pi ? {
        projectRoot: runtime.projectRoot, conversationId: input.conversationId, ...input.limits,
      } : { readOnly: !!probe || readOnlyTurn || input.purpose === 'handoff' || input.purpose === 'plan' }));
      if (probe) probe.version = executable.version;
      else if (!pi && (connection.checkedVersion || launch === launchAcpAgent) && connection.checkedVersion !== executable.version) {
        throw new AiTaskError('CONNECTION_UNAVAILABLE', 'CLI 版本已变更或尚未连接，请在「设置 → AI 连接」中点击「重新连接」。');
      }
      if ((pi || connection.authMethod === 'key') && !connection.credential) throw authError();
      if (signal.aborted) throw cancelled();
      const checks = probe?.checks;
      const receipts = { sources: new Set(), attachments: [] };
      const callIds = new Set();
      const callTraces = new Map();
      // 生成系统包含 Agent 自带的读写、搜索和执行，项目资料读取仍受通用额度约束。
      const scopedSystem = isScopedSystemTurn(input);
      const systemTurn = !probe && !readOnlyTurn && (input.purpose === 'system' || scopedSystem || input.context.generationFeedback?.length);
      const maxToolCalls = systemTurn ? Math.max(systemToolLimit, input.limits.maxSteps) : input.limits.maxSteps;
      const planTurn = !probe && input.purpose === 'plan';
      const requirementsTurn = !probe && !readOnlyTurn && (input.purpose === 'requirements' ||
        (input.purpose === 'discuss' && input.context.scopeReview && !input.context.generationFeedback?.length && !input.context.planFeedback?.length));
      const submissionTools = [planTurn && operationPlanTool.name, systemTurn && demoSystemTool.name,
        requirementsTurn && requirementsToolName].filter(Boolean);
      const turnKey = randomUUID();
      let output = '';
      const messages = new Map();
      let submittedDelivery;
      let spec;
      let outputBytes = 0;
      let fragmentCount = 0;
      let submissionSource;
      let toolReads = 0;
      let probeReadAllowed = false;
      if (input.purpose !== 'handoff' && (!probe || probe.full)) {
        const context = contextForMcp(input);
        async function executeProjectTool({ name, arguments: args = {} }, trace) {
          if (readOnlyTurn && !['get_demo_brief', 'get_current_source', 'read_attachment'].includes(name)) {
            return { isError: true, content: [{ type: 'text', text: '本轮仅允许核对项目资料。' }] };
          }
          if (probe && (name !== 'read_attachment' || !isProbeAttachmentRead(args))) {
            return { isError: true, content: [{ type: 'text', text: '完整检查仅可读取指定的合成附件片段。' }] };
          }
          if (++toolReads > input.limits.maxSteps) {
            const error = new AiTaskError('LIMIT_EXCEEDED', '项目工具调用超过本轮限制。');
            trace.fail(error);
            fail(error);
            return null;
          }
          if (requirementsTurn && name === requirementsToolName) {
            let error;
            try {
              if (submittedDelivery) throw new AiTaskError('OUTPUT_INVALID', '本轮已有一份交付。');
              let envelope = args;
              if (input.purpose === 'discuss') {
                if (!args || Object.keys(args).length !== 2 || !Object.hasOwn(args, 'reply') ||
                    !Array.isArray(args.items)) {
                  throw new AiTaskError('OUTPUT_INVALID', '请提交中文 reply 和 items 数组。');
                }
                envelope = { ...args, project: null, ...(scopedSystem && { planDraftJson: null, previewTargetsJson: null }) };
              }
              const candidate = JSON.stringify(envelope);
              parseAiDelivery(candidate, input, receipts, sessionId, spec.parseGenerated);
              submittedDelivery = candidate;
              submissionSource = name;
            } catch (cause) {
              error = cause instanceof AiTaskError ? cause.message : '需求候选未能接收。';
            }
            const text = error ?? '已接收需求候选，工作台将在本轮正常结束后保存。';
            runtime.recordInput?.({ kind: 'tool', turnKey, name, callId: randomUUID(), args: {}, ok: !error, text });
            return { ...(error ? { isError: true } : {}), content: [{ type: 'text', text }] };
          }
          if (planTurn && name === operationPlanTool.name) {
            const { reply, draft } = args ?? {};
            let error;
            if (submittedDelivery) error = '本轮已有一份方案提交。';
            else if (typeof reply !== 'string' || !/[\u3400-\u9fff]/.test(reply)
                || !draft || typeof draft !== 'object' || Array.isArray(draft) || Object.keys(args).length !== 2) {
              error = '请提交中文 reply 和完整的 draft 对象。';
            } else {
              const candidate = JSON.stringify({ reply, draftJson: JSON.stringify(draft) });
              if (Buffer.byteLength(candidate) > input.limits.maxOutputBytes) error = '方案超过本轮输出大小限制。';
              else {
                submittedDelivery = candidate;
                submissionSource = name;
              }
            }
            const text = error ?? '已接收草稿，工作台将在本轮正常结束后校验。';
            runtime.recordInput?.({ kind: 'tool', turnKey, name, callId: randomUUID(), args: {}, ok: !error, text });
            return { ...(error ? { isError: true } : {}), content: [{ type: 'text', text }] };
          }
          if (systemTurn && name === demoSystemTool.name) {
            const { reply, project, planDraft, previewTargets } = args ?? {};
            let error;
            try {
              if (submittedDelivery) throw new AiTaskError('OUTPUT_INVALID', '本轮已有一份系统提交。');
              if (!project || typeof project !== 'object' || Array.isArray(project) ||
                  Object.keys(args).some((key) => !['reply', 'project', 'planDraft', 'previewTargets'].includes(key))) {
                throw new AiTaskError('OUTPUT_INVALID', '请提交中文 reply 和完整的 project 对象。');
              }
              const candidate = JSON.stringify({ reply, project,
                ...(scopedSystem && { planDraftJson: JSON.stringify(planDraft), previewTargetsJson: JSON.stringify(previewTargets) }),
                ...(input.purpose === 'discuss' && input.context.scopeReview && { items: null }),
              });
              parseAiDelivery(candidate, input, receipts, sessionId, spec.parseGenerated);
              if (signal.aborted || !promptActive) return null;
              if (submittedDelivery) throw new AiTaskError('OUTPUT_INVALID', '本轮已有一份系统提交。');
              submittedDelivery = candidate;
              submissionSource = name;
            } catch (cause) {
              error = cause instanceof AiTaskError ? cause.message : '系统候选未能接收。';
            }
            const text = error ?? '已接收系统候选，工作台将在本轮正常结束后继续校验。';
            runtime.recordInput?.({ kind: 'tool', turnKey, name, callId: randomUUID(), args: {}, ok: !error, text });
            return { ...(error ? { isError: true } : {}), content: [{ type: 'text', text }] };
          }
          const result = await callProjectTool(context, runtime.projectRoot, systemRoot, { name, arguments: args });
          if (signal.aborted || !promptActive) return null;
          const resultText = result.content?.filter(({ type }) => type === 'text').map(({ text }) => text).join('\n') ?? '';
          runtime.recordInput?.({ kind: 'tool', turnKey, name, callId: randomUUID(), args, ok: !result.isError, text: resultText });
          if (!result.isError) recordProjectRead(input.context, receipts, name, args, resultText);
          if (checks && receipts.attachments.some(({ quote }) => quote === probe.quote)) checks.tools = true;
          return result;
        }
        bridge = await bindProjectTools(async (params) => {
          const args = params.arguments;
          const trace = startTrace(promptTraceRuntime(), 'project_tool', {
            tool: params.name, argumentCount: args && typeof args === 'object' ? Object.keys(args).length : 0,
          });
          try {
            const result = await executeProjectTool(params, trace);
            if (result) trace.finish(result.isError ? 'failed' : 'succeeded',
              result.isError ? { errorCode: 'TOOL_FAILED' } : {});
            else if (signal.aborted) trace.finish('cancelled');
            return result;
          } catch (error) {
            trace.fail(error, signal.aborted);
            throw error;
          }
        }, () => promptActive && !signal.aborted && !failure, submissionTools, input.limits.maxOutputBytes);
      }
      const spawnTrace = startTrace(runtime, 'acp_spawn');
      try {
        child = spawnAcpProcess(executable, directory);
      } catch (error) {
        spawnTrace.finish('failed', { errorCode: 'WORKER_LOST' });
        throw error;
      }
      child.stderr.resume();
      child.once('spawn', () => spawnTrace.finish('succeeded'));
      child.once('error', () => {
        spawnTrace.finish('failed', { errorCode: 'WORKER_LOST' });
        fail(new AiTaskError('WORKER_LOST', '无法启动 ACP 进程。'));
      });
      child.once('close', () => fail(new AiTaskError('WORKER_LOST', 'ACP 进程已退出。请检查连接后手动重试。')));
      const app = client({ name: 'AI Demo Studio' })
        .onRequest('session/request_permission', ({ params }) => {
          if (params.sessionId !== sessionId || !promptActive || signal.aborted || input.purpose === 'handoff') return noPermission;
          // Codex 的 workspace-write 已允许隔离目录内的操作，请求额外权限时保留沙箱边界。
          if (agent.id === 'codex-acp') return noPermission;
          const choice = params.options.find(({ kind, optionId }) => kind === 'allow_once' && optionId);
          if (!choice) return noPermission;
          // 项目任务的权限只批准当前工具调用，避免写入 Agent 的永久授权。
          const allowOnce = { outcome: { outcome: 'selected', optionId: choice.optionId } };
          if (readOnlyTurn) {
            const { rawInput, _meta } = params.toolCall;
            return agent.id === 'workbuddy' && _meta?.['codebuddy.ai/toolName'] === 'DeferExecuteTool' &&
              ['get_demo_brief', 'get_current_source', 'read_attachment'].some(name => rawInput?.toolName === 'mcp__demo_studio__' + name)
              ? allowOnce : noPermission;
          }
          if (!probe) return allowOnce;
          if (probe?.full && agent.id === 'workbuddy' && !probeReadAllowed) {
            // WorkBuddy 通过延迟工具转发 MCP 调用，授权时核对实际目标和读取参数。
            const { rawInput, _meta } = params.toolCall;
            if (_meta?.['codebuddy.ai/toolName'] === 'DeferExecuteTool' &&
                rawInput?.toolName === 'mcp__demo_studio__read_attachment' && isProbeAttachmentRead(rawInput.params)) {
              probeReadAllowed = true;
              return allowOnce;
            }
          }
          return noPermission;
        })
        .onNotification('session/update', ({ params }) => {
          if (params.sessionId !== sessionId || !promptActive || signal.aborted || failure) return;
          const update = params.update;
          if (update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text') {
            const text = update.content.text;
            fragmentCount++;
            outputBytes += Buffer.byteLength(text);
            if (outputBytes > input.limits.maxOutputBytes) {
              fail(new AiTaskError('LIMIT_EXCEEDED', 'ACP 回复超过本轮输出大小限制。'));
              bridge?.revoke();
              return;
            }
            // 完整检查只校验合成附件读取完成后的回复，读取前的进度说明仍计入输出限额。
            if (submittedDelivery || (probe?.full && !checks.tools)) return;
            if (update.messageId) {
              messages.set(update.messageId, (messages.get(update.messageId) ?? '') + text);
              return;
            }
            output += text;
          } else if (update.sessionUpdate === 'tool_call' && !callIds.has(update.toolCallId)) {
            callIds.add(update.toolCallId);
            if (callIds.size > maxToolCalls) {
              fail(new AiTaskError('LIMIT_EXCEEDED', `本轮 ACP 工具调用已达到 ${maxToolCalls} 次上限。`));
              return;
            }
            const callId = update.toolCallId;
            callTraces.set(callId, startTrace(promptTraceRuntime(), 'acp_tool', { tool: update.kind ?? update.title }));
            const terminal = update.status === 'completed' || update.status === 'failed';
            if (terminal) finishToolTrace(update);
            updates = updates.then(async () => {
              if (signal.aborted) return;
              await runtime.emit({ type: 'tool.started', callId, name: update.kind ?? 'tool', label: 'ACP 工具调用' });
              if (terminal) await finishTool(update);
            });
          } else if (update.sessionUpdate === 'tool_call_update' && callIds.has(update.toolCallId) &&
              (update.status === 'completed' || update.status === 'failed')) {
            finishToolTrace(update);
            updates = updates.then(() => finishTool(update));
          }
          void updates.catch(fail);
        });
      function finishToolTrace(update) {
        const ok = update.status === 'completed';
        callTraces.get(update.toolCallId)?.finish(ok ? 'succeeded' : 'failed', ok ? {} : { errorCode: 'TOOL_FAILED' });
        callTraces.delete(update.toolCallId);
      }
      async function finishTool(update) {
        if (signal.aborted) return;
        const ok = update.status === 'completed';
        await runtime.emit({ type: 'tool.finished', callId: update.toolCallId, ok, summary: ok ? '工具调用完成。' : '工具调用失败。' });
      }
      const stream = ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout), {
        maxMessageBytes: Math.max(65536, input.limits.maxOutputBytes + 16384),
      });
      rpc = app.connect(stream);
      const requestSetup = (method, params, timeoutMessage, timeoutMs = startupMs) =>
        traceCall(method, () => bounded(Promise.race([rpc.agent.request(method, params), failed, interruption]), timeoutMs, timeoutMessage));
      const init = await requestSetup('initialize', { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {},
        clientInfo: { name: 'ai-demo-studio', title: 'AI Demo Studio', version: '1.0.0' } }, 'ACP 握手超时。');
      if (init.protocolVersion !== PROTOCOL_VERSION) throw new AiTaskError('CAPABILITY_UNSUPPORTED', 'CLI 返回的 ACP 版本不受支持。');
      const resumeMethod = init.agentCapabilities?.sessionCapabilities?.resume ? 'session/resume'
        : init.agentCapabilities?.loadSession ? 'session/load' : null;
      if (probe) {
        checks.startup = true;
        probe.resume = Boolean(resumeMethod);
      }
      const mcpMode = probe ? '--acp-probe' : readOnlyTurn ? '--acp-read' : planTurn ? '--acp-plan' : systemTurn ? '--acp-system' : '--acp';
      const requirementsShape = input.context.storyboardFeedback ? 'storyboard' : input.context.scopeReview ? 'scoped' : 'plain';
      const mcpServers = bridge ? [{ name: 'demo_studio', command: process.execPath,
        args: [helper, mcpMode, ...(requirementsTurn ? [requirementsShape] : [])], env: [
        { name: 'STUDIO_MCP_ENDPOINT', value: bridge.endpoint }, { name: 'STUDIO_MCP_TOKEN', value: bridge.token },
      ] }] : [];
      const setup = { cwd: directory, mcpServers };
      // Pi 会加载 SDK 和 MCP 工具，Codex 桥接还要准备线程及模型列表。
      const sessionMs = pi || agent.id === 'codex-acp' ? extendedSessionMs : startupMs;
      if (input.nativeSessionRef && resumeMethod) {
        try {
          await requestSetup(resumeMethod, { ...setup, sessionId: input.nativeSessionRef }, 'ACP 恢复会话超时。', sessionMs);
          sessionId = input.nativeSessionRef;
        } catch (error) {
          if (error.code !== -32601 && error.code !== -32602 && error.code !== -32002) throw error;
        }
      }
      if (!sessionId) {
        const created = await requestSetup('session/new', setup, 'ACP 新建会话超时。', sessionMs);
        sessionId = created.sessionId;
        if (input.nativeSessionRef) await runtime.emit({ type: 'session.restarted', description: '已新建 Agent 会话，并带入工作台保存的项目上下文。' });
      }
      if (!sessionId) throw new AiTaskError('CONNECTION_UNAVAILABLE', 'ACP 没有返回会话编号。');
      if (probe && !probe.full) return;
      if (signal.aborted) throw cancelled();
      await runtime.emit({ type: 'session.bound', nativeSessionRef: sessionId });
      spec = await loadProjectSpec(systemRoot);
      const request = await describeAiRequest(input, connection.model, spec.conversationSchema, null);
      if (probe) request.prompt += '\n请调用 read_attachment（artifactId=' + probeAttachmentId +
        '，offset=0，limit=1），再返回 {"reply":"合成项目说明","project":null}。';
      if (planTurn) {
        request.prompt += '\n本段覆盖上文的最终输出格式要求。读完当前源码后，优先调用 submit_operation_plan。reply 写中文摘要，draft 直接传完整的方案对象。'
          + '收到工具接收回执后结束本轮即可。工具不可用或未接收时才按下方 JSON Schema 返回文本交付。';
        if (agent.id === 'codex-acp') {
          request.prompt += '\n本轮只交付操作方案。使用 demo_studio 的 get_current_source 核对相关源码，依据已提供的方案和失败证据直接修正；无需运行终端、搜索其他目录或写入文件。';
        }
      }
      if (systemTurn) {
        request.prompt += '\n本段覆盖上文的最终输出格式要求。有系统成果时优先调用 submit_demo_system，reply 写中文摘要，project 传完整的系统对象。'
          + (scopedSystem ? 'planDraft 和 previewTargets 直接传对象。' : '')
          + '收到接收回执后即可结束本轮。工具不可用或未接收时，按下方 JSON Schema 返回文本交付。';
      }
      if (requirementsTurn) {
        request.prompt += '\n有需求更新或分镜成果时，优先调用 submit_requirements，按工具参数结构提交。本批补充须一次提交全部目标编号。'
          + '工具拒绝时按返回原因修正后再次提交，收到接收回执即可结束本轮。工具不可用或未接收时，按下方 JSON Schema 返回文本交付。';
      }
      request.prompt += '\n文本交付只返回 JSON，reply 放在首字段。\nJSON Schema:\n' + JSON.stringify(request.outputSchema);
      runtime.recordInput?.({ kind: 'request', turnKey, ...request });
      if (signal.aborted) throw cancelled();
      promptActive = true;
      payload = await traceCall('session/prompt', () => Promise.race([rpc.agent.request('session/prompt', {
        sessionId, prompt: [{ type: 'text', text: request.prompt }],
      }), failed, interruption]));
      runtime.recordInput?.({ kind: 'acknowledged', turnKey });
      promptActive = false;
      bridge?.revoke();
      if (signal.aborted) {
        if (payload.stopReason === 'cancelled' || payload.stopReason === 'end_turn') throw cancelled();
        throw await stopChild() ? cancelled() : stopUnconfirmed();
      }
      if (payload.stopReason === 'cancelled') throw cancelled();
      if (payload.stopReason !== 'end_turn') throw new AiTaskError('OUTPUT_INVALID', 'ACP 未正常完成本轮回复。');
      await updates;
      if (signal.aborted) throw cancelled();
      if (probe?.full && !checks.tools) {
        throw new AiTaskError('SOURCE_CHECK_FAILED', '完整检查未成功读取合成附件。');
      }
      const deliveryTrace = startTrace(promptTraceRuntime(), 'acp_delivery', {
        tool: submissionSource, deliverySource: submittedDelivery ? 'tool' : messages.size ? 'messages' : 'legacy_text',
        fragmentCount,
      });
      const parse = (text) => parseAiDelivery(text, input, receipts, sessionId, spec.parseGenerated);
      let result;
      try {
        const delivery = submittedDelivery ? { result: parse(submittedDelivery), deliverySource: 'tool' }
          : selectTextDelivery(messages, output, parse);
        result = delivery.result;
        // 验收胜出的回复后才展示，避免把进度或另一候选的内容拼进正式答复。
        for (const text of result.reply.match(/[\s\S]{1,16384}/gu) ?? []) {
          if (signal.aborted) throw cancelled();
          await runtime.emit({ type: 'message.delta', text });
        }
        deliveryTrace.finish('succeeded', { deliverySource: delivery.deliverySource });
      } catch (error) {
        deliveryTrace.fail(error, signal.aborted);
        throw error;
      }
      if (checks) checks.structuredOutput = result.reply === input.context.brief && result.delivery === null;
      return result;
    } catch (error) {
      const piResult = pi && piTurnError(error);
      const mapped = piResult || mapAcpError(error);
      if ((promptActive && !piResult) || !mapped.confirmedStopped) {
        bridge?.revoke();
        const confirmed = await stopChild();
        const ref = sessionId ?? input.nativeSessionRef;
        if (ref) runtime.invalidateSession?.(ref);
        if (!confirmed) throw stopUnconfirmed();
      }
      if (signal.aborted) throw cancelled();
      throw mapped;
    } finally {
      promptActive = false;
      clearTimeout(cancelTimer);
      signal.removeEventListener('abort', stop);
      bridge?.revoke();
      try {
        await stopChild();
      } finally {
        rpc?.close();
        await bridge?.close();
        if (directory && (probe || pi)) await removeWorkspace(directory);
        active.delete(key);
        markDone();
      }
    }
  }

  async function close(projectId) {
    const matches = [...active.values()].filter((run) => projectId == null || run.projectId === projectId);
    for (const job of matches) job.controller.abort();
    await Promise.all(matches.map(({ done }) => done));
    await Promise.all([...workspaces].filter(([, value]) => projectId == null || value.projectId === projectId)
      .map(async ([key, { directory }]) => {
        workspaces.delete(key);
        await removeWorkspace(directory);
      }));
  }
  return {
    execute: run,
    close: () => close(),
    closeProject: (projectId) => close(projectId),
    async probe(connection, { full = false } = {}) {
      const id = randomUUID();
      const directory = await mkdtemp(join(tmpdir(), 'studio-acp-probe-'));
      const state = { full, checks: { startup: false, structuredOutput: false, tools: false }, quote: '合成附件目标。' };
      let status;
      let detail;
      try {
        const skill = full ? await readFile(join(systemRoot, '.agents/skills/bid-demo-system/SKILL.md'), 'utf8') : '';
        if (full) await writeFile(join(directory, 'probe.txt'), state.quote);
        await run({
          taskId: id, projectId: id, conversationId: id, messageId: id, purpose: 'discuss', nativeSessionRef: null,
          limits: { maxSteps: 10, maxOutputBytes: 100000 },
          context: { instruction: '连接检查。', brief: '合成项目说明', requirements: [], fileIndex: [],
            attachmentIndex: full ? [{ artifactId: probeAttachmentId, name: 'probe.txt', path: 'probe.txt',
              mime: 'text/plain', bytes: Buffer.byteLength(state.quote) }] : [],
            skill: { name: 'bid-demo-system', text: skill, digest: createHash('sha256').update(skill).digest('hex') },
            messages: [{ role: 'user', text: '检查项目连接。' }], toolNames: ['read_attachment'] },
        }, { connection, projectRoot: directory, signal: AbortSignal.timeout(55000), emit: async () => {} }, state);
        status = !full ? 'startup' : state.checks.structuredOutput && state.checks.tools ? 'ready' : 'failed';
        detail = {
          startup: '已完成版本检测和 ACP 握手，未调用模型。',
          ready: '已验证模型回复及项目读取，可以用于项目。',
          failed: '模型已响应，结构化回复或项目读取未通过。',
        }[status];
      } catch (error) {
        status = error.code === 'AUTH_REQUIRED' ? 'auth_required' : 'failed';
        detail = error.code === 'TASK_CANCELLED' ? 'ACP 连接检查超时。' : mapAcpError(error).message;
      } finally {
        await rm(directory, { recursive: true, force: true, maxRetries: 2 }).catch(() => {});
      }
      return { available: status === 'ready', status, detail, version: state.version,
        ...(connection.kind === 'api-key' ? { model: connection.model } : {}), checks: state.checks, capabilities: {
        streamText: state.checks.structuredOutput, resume: Boolean(state.resume), cancel: status === 'ready',
        tools: state.checks.tools, structuredOutput: state.checks.structuredOutput,
        purposes: status === 'ready' ? ['discuss', 'requirements', 'system', 'plan', 'handoff'] : [],
      } };
    },
  };
}

function piTurnError(error) {
  if (error?.code === -32099 && ['AUTH_REQUIRED', 'CAPABILITY_UNSUPPORTED', 'CONNECTION_UNAVAILABLE',
    'LIMIT_EXCEEDED', 'OUTPUT_INVALID', 'SOURCE_CHECK_FAILED', 'VALIDATION_FAILED'].includes(error.data?.studioPiCode)) {
    return new AiTaskError(error.data.studioPiCode, error.message, error.data.retryable === true);
  }
}

function mapAcpError(error) {
  if (error instanceof AiTaskError) return error;
  const message = String(error?.message ?? '');
  if (/missing optional dependency @openai\/codex-/.test(message)) {
    return new AiTaskError('CONNECTION_UNAVAILABLE', 'Codex ACP 缺少当前平台的运行依赖，请在工作台目录运行 npm ci。');
  }
  if (error?.code === -32022) return new AiTaskError('CAPABILITY_UNSUPPORTED', 'CLI 与工作台没有共同支持的 ACP 协议版本。');
  if (error?.code === -32000 || /authentication (?:is )?required|login required|not logged in|invalid api key|\b401\b/i.test(message)) return authError();
  if (/quota|credits|rate limit|\b429\b/i.test(message)) return new AiTaskError('QUOTA_EXCEEDED', 'Agent 额度不足或已达到请求频率限制。', true);
  if (/forbidden|access denied|\b403\b/i.test(message)) return new AiTaskError('ACCESS_DENIED', '账号没有访问此 Agent 或模型的权限。');
  return new AiTaskError('WORKER_LOST', 'ACP 通信失败。请检查 CLI 版本和连接状态后手动重试。');
}

function removeWorkspace(directory) {
  return rm(directory, { recursive: true, force: true, maxRetries: 2 }).catch(() => {});
}

async function bounded(operation, milliseconds, message) {
  let timer;
  try {
    return await Promise.race([operation, new Promise((_, reject) => { timer = setTimeout(() => reject(delayError(message)), milliseconds); })]);
  } finally {
    clearTimeout(timer);
  }
}

async function bindProjectTools(call, isActive, submissionTools, maxOutputBytes) {
  const token = randomUUID() + randomUUID();
  let revoked = false;
  const server = createServer(async (request, response) => {
    function send(status, result) {
      response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      response.end(JSON.stringify(result));
    }
    if (request.method !== 'POST' || request.url !== '/tools' || request.headers.authorization !== 'Bearer ' + token ||
        request.headers.origin || revoked || !isActive()) {
      send(403, {});
      return;
    }
    try {
      let raw = '';
      let bytes = 0;
      request.setEncoding('utf8');
      for await (const chunk of request) {
        bytes += Buffer.byteLength(chunk);
        if (bytes > (submissionTools.length ? Math.max(32768, maxOutputBytes + 1024) : 32768)) { send(413, {}); return; }
        raw += chunk;
      }
      if (revoked || !isActive()) { send(403, {}); return; }
      const params = JSON.parse(raw);
      if (bytes > 32768 && !submissionTools.includes(params?.name)) { send(413, {}); return; }
      const result = await call(params);
      if (!result || revoked || !isActive()) { send(403, {}); return; }
      send(200, result);
    } catch {
      send(400, {});
    }
  });
  server.requestTimeout = 20000;
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    token, endpoint: 'http://127.0.0.1:' + server.address().port + '/tools',
    revoke: () => { revoked = true; },
    close: () => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }),
  };
}
