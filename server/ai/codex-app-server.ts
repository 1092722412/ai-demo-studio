import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  AiTaskError,
  isScopedSystemTurn,
  type AiAdapter,
  type AiCapabilities,
  type AiEvent,
  type AiInput,
  type AiInputEntry,
  type AiPurpose,
  type AiResult,
  type AiRuntime,
  type ResolvedConnection,
  type SkillReadRef,
} from './contracts.js';
import { JsonRpcClient, RpcRemoteError, type RpcId } from './rpc-client.js';
import {
  mapPlanOutput, mapRequirementsOutput, mapStoryboardOutput, planOutputSchema,
  requirementsOutputSchema, scopedRequirementsOutputSchema, storyboardOutputSchema,
} from './output-schemas.js';
import type { SourceRef } from '../attachments.js';

type SpawnOptions = {
  cwd: string;
  windowsHide: boolean;
  stdio: ['pipe', 'pipe', 'pipe'];
  detached?: boolean;
  env: Record<string, string | undefined>;
};
type LaunchSpec = { command: string; args: string[] };
type TurnRecord = {
  key: string;
  freshSkill: boolean;
  compacted: boolean;
  id: string;
  threadId: string;
  input: AiInput;
  runtime: AiRuntime;
  startedId: string | null;
  startedResolve(id: string): void;
  startedReject(error: Error): void;
  started: Promise<string>;
  completedResolve(turn: Record<string, unknown>): void;
  completedReject(error: Error): void;
  completed: Promise<Record<string, unknown>>;
  buffered: Array<{ method: string; params: Record<string, unknown> }>;
  calls: Map<string, { name: string; server: string; arguments: Record<string, unknown> }>;
  receipts: { brief: boolean; skill: boolean; sources: Set<string>; attachments: SourceRef[] };
  replyStream: ReplyFieldStream;
  emittedReply: string;
  outputBytes: number;
  stepCount: number;
  failure: AiTaskError | null;
  interrupting: Promise<void> | null;
};

export type CodexAppServerOptions = {
  projectRoot: string;
  systemRoot?: string;
  command?: string;
  startupTimeoutMs?: number;
  interruptTimeoutMs?: number;
  terminateTimeoutMs?: number;
  spawnProcess?: (command: string, args: string[], options: SpawnOptions) => any;
  buildLaunch?: (contextFile: string, projectRoot: string) => LaunchSpec;
  terminateProcessTree?: (child: any, timeoutMs: number) => Promise<boolean>;
};

const codexPurposes: AiPurpose[] = ['discuss', 'system', 'requirements', 'plan'];
const codexCapabilities: AiCapabilities = {
  streamText: true,
  resume: true,
  cancel: true,
  tools: true,
  structuredOutput: true,
  purposes: codexPurposes,
};

const toolLabels: Record<string, string> = {
  get_demo_brief: '读取当前项目与任务',
  load_bid_demo_system_skill: '读取 bid-demo-system 技能',
  get_current_source: '读取当前版本源码',
  read_attachment: '读取附件原文',
};

class SkillContextCompacted extends AiTaskError {
  constructor() { super('SOURCE_CHECK_FAILED', 'Codex 压缩了会话上下文，本轮需要重新读取技能。'); }
}

export function createCodexAppServerAdapter(options: CodexAppServerOptions): AiAdapter & { close(): Promise<void>; closeProject(projectId: string): Promise<void> } {
  const manager = new CodexAppServerManager(options);
  return {
    probe: (connection) => manager.probe(connection),
    execute: (input, runtime) => executeCodex(input, runtime, manager),
    close: () => manager.close(),
    closeProject: (projectId) => manager.closeProject(projectId),
  };
}

async function executeCodex(input: AiInput, runtime: AiRuntime, manager: CodexAppServerManager): Promise<AiResult> {
  return manager.execute(input, runtime);
}

export class CodexAppServerManager {
  private readonly sessions = new Map<string, Promise<CodexSession>>();
  private readonly options: Required<Pick<CodexAppServerOptions, 'projectRoot'>> & CodexAppServerOptions;

  constructor(options: CodexAppServerOptions) {
    this.options = options;
  }

  async probe(connection: ResolvedConnection): Promise<{ available: boolean; capabilities: AiCapabilities; detail: string }> {
    if (connection.kind !== 'codex') {
      return { available: false, capabilities: emptyCapabilities(), detail: '此适配器只接受 Codex 连接。' };
    }
    let session: CodexSession | null = null;
    try {
      session = await this.createSession(this.options.projectRoot);
      const info = await session.serverInfo;
      await session.close();
      return {
        available: true,
        capabilities: codexCapabilities,
        detail: `Codex app-server ${info.name} ${info.version} 已完成初始化。`,
      };
    } catch (error) {
      if (session) await session.close().catch(() => {});
      return {
        available: false,
        capabilities: emptyCapabilities(),
        detail: safeErrorDetail(error),
      };
    }
  }

  async execute(input: AiInput, runtime: AiRuntime): Promise<AiResult> {
    validateInput(input, runtime);
    if (runtime.connection.kind !== 'codex') {
      throw new AiTaskError('CONNECTION_UNAVAILABLE', '当前任务选择的不是 Codex 连接。');
    }
    if (!codexPurposes.includes(input.purpose)) {
      throw new AiTaskError('CAPABILITY_UNSUPPORTED', '此 Codex 适配器尚未开放所选任务类型。');
    }
    await verifyCurrentSkill(input, this.options.systemRoot ?? runtime.projectRoot);
    if (runtime.signal.aborted) throw cancelledError();

    const key = JSON.stringify([input.projectId, runtime.connection.id]);
    const session = await this.getSession(key, runtime.projectRoot, input);
    try {
      try { return await session.execute(input, runtime); }
      catch (error) {
        if (!(error instanceof SkillContextCompacted) || runtime.signal.aborted) throw error;
        await verifyCurrentSkill(input, this.options.systemRoot ?? runtime.projectRoot);
        return await session.execute(input, runtime, true);
      }
    } catch (error) {
      if (session.dead) this.sessions.delete(key);
      throw error;
    }
  }

  async close(): Promise<void> {
    const all = await Promise.allSettled([...this.sessions.values()]);
    this.sessions.clear();
    await Promise.allSettled(all.flatMap((item) => item.status === 'fulfilled' ? [item.value.close()] : []));
  }

  async closeProject(projectId: string): Promise<void> {
    for (const [key, pending] of this.sessions) {
      if (JSON.parse(key)[0] !== projectId) continue;
      this.sessions.delete(key);
      await (await pending).close();
    }
  }

  private async getSession(key: string, projectRoot: string, input: AiInput): Promise<CodexSession> {
    let pending = this.sessions.get(key);
    if (!pending) {
      pending = this.createSession(projectRoot, input).catch((error) => {
        this.sessions.delete(key);
        throw error;
      });
      this.sessions.set(key, pending);
    }
    const session = await pending;
    if (session.projectRoot !== resolve(projectRoot)) {
      throw new AiTaskError('REQUEST_CONFLICT', '同一项目标识关联了不同的工作目录，需先关闭当前 Codex 会话。');
    }
    if (session.dead) {
      this.sessions.delete(key);
      return this.getSession(key, projectRoot, input);
    }
    return session;
  }

  private async createSession(projectRoot: string, input?: AiInput): Promise<CodexSession> {
    const mcpDirectory = await mkdtemp(join(tmpdir(), 'ai-demo-studio-codex-'));
    const contextFile = join(mcpDirectory, 'context.json');
    await writeFile(contextFile, input ? JSON.stringify(contextForMcp(input)) : '{}', 'utf8');
    const launch = this.options.buildLaunch?.(contextFile, projectRoot) ?? defaultLaunch(
      this.options.command,
      contextFile,
      projectRoot,
      this.options.systemRoot,
    );
    const spawnProcess = this.options.spawnProcess ?? spawn;
    const env = { ...process.env };
    // 工作台的子进程使用自己的 MCP，避免接入启动者的 Codex 桌面工具和会话指令。
    for (const key of Object.keys(env)) {
      if (key.toUpperCase() === 'CODEX_APP_TOOLS_PIPE_PATH') delete env[key];
    }
    let child: any;
    try {
      child = spawnProcess(launch.command, launch.args, {
        cwd: projectRoot,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        env,
        ...(process.platform === 'win32' ? {} : { detached: true }),
      });
      const client = new JsonRpcClient(child, { requestTimeoutMs: this.options.startupTimeoutMs ?? 15_000 });
      const session = new CodexSession({
        projectRoot,
        systemRoot: this.options.systemRoot ?? projectRoot,
        mcpDirectory,
        contextFile,
        child,
        client,
        startupTimeoutMs: this.options.startupTimeoutMs ?? 15_000,
        interruptTimeoutMs: this.options.interruptTimeoutMs ?? 8_000,
        terminateTimeoutMs: this.options.terminateTimeoutMs ?? 5_000,
        terminateProcessTree: this.options.terminateProcessTree ?? defaultTerminateProcessTree,
      });
      await session.initialize();
      return session;
    } catch (error) {
      if (child) await (this.options.terminateProcessTree ?? defaultTerminateProcessTree)(child, this.options.terminateTimeoutMs ?? 5_000).catch(() => false);
      await rm(mcpDirectory, { recursive: true, force: true }).catch(() => {});
      throw mapConnectionError(error);
    }
  }
}

type CodexSessionOptions = {
  projectRoot: string;
  systemRoot: string;
  mcpDirectory: string;
  contextFile: string;
  child: any;
  client: JsonRpcClient;
  startupTimeoutMs: number;
  interruptTimeoutMs: number;
  terminateTimeoutMs: number;
  terminateProcessTree(child: any, timeoutMs: number): Promise<boolean>;
};

class CodexSession {
  readonly serverInfo: Promise<{ name: string; version: string }>;
  dead = false;
  unavailable = false;
  private loadedThreadId: string | null = null;
  private replacedThreadId: string | null = null;
  private activeTurn: TurnRecord | null = null;
  private busy = false;
  private notificationQueue = Promise.resolve();
  private serverInfoResolve!: (value: { name: string; version: string }) => void;
  private serverInfoReject!: (error: Error) => void;

  constructor(private readonly options: CodexSessionOptions) {
    this.serverInfo = new Promise((resolve, reject) => {
      this.serverInfoResolve = resolve;
      this.serverInfoReject = reject;
    });
    void this.serverInfo.catch(() => {});
    this.options.client.onNotification((method, params) => {
      this.notificationQueue = this.notificationQueue.then(() => this.handleNotification(method, params)).catch((error) => {
        const turn = this.activeTurn;
        if (turn) this.failTurn(turn, error instanceof AiTaskError
          ? error
          : new AiTaskError('CONNECTION_UNAVAILABLE', '处理 Codex app-server 事件失败。'));
      });
      return this.notificationQueue;
    });
    this.options.client.onServerRequest((request) => this.handleServerRequest(request));
    this.options.client.onExit(() => {
      this.dead = true;
      const error = new AiTaskError('WORKER_LOST', 'Codex app-server 意外退出。', true);
      this.serverInfoReject(error);
      if (this.activeTurn) this.activeTurn.completedReject(error);
    });
  }

  get projectRoot(): string {
    return resolve(this.options.projectRoot);
  }

  async initialize(): Promise<void> {
    const response = await this.options.client.request('initialize', {
      clientInfo: { name: 'ai-demo-studio', version: '0.1.0' },
      capabilities: { experimentalApi: true },
    }, this.options.startupTimeoutMs);
    const info = isRecord(response) && isRecord(response.serverInfo) ? response.serverInfo : null;
    if (info && typeof info.name === 'string' && typeof info.version === 'string') {
      this.serverInfoResolve({ name: info.name, version: info.version });
    } else if (isRecord(response) && typeof response.userAgent === 'string') {
      this.serverInfoResolve(parseUserAgent(response.userAgent));
    } else {
      throw new AiTaskError('CONNECTION_UNAVAILABLE', 'Codex app-server 初始化响应缺少版本信息。');
    }
    this.options.client.notify('initialized');
  }

  async execute(input: AiInput, runtime: AiRuntime, reloadSkill = false): Promise<AiResult> {
    if (this.dead || this.unavailable) {
      throw new AiTaskError('WORKER_LOST', 'Codex app-server 已退出或无法确认停止。', true, !this.unavailable);
    }
    if (this.busy) throw new AiTaskError('REQUEST_CONFLICT', '该项目的 Codex app-server 正在处理另一轮任务。', true);
    this.busy = true;
    let contextWritten = false;
    try {
      await writeFile(this.options.contextFile, JSON.stringify(contextForMcp(input)), 'utf8');
      contextWritten = true;
      const spec = await loadProjectSpec(this.options.systemRoot);
      await this.ensureThread(input, runtime);
      const threadId = this.loadedThreadId;
      if (!threadId) throw new AiTaskError('CONNECTION_UNAVAILABLE', 'Codex 没有返回会话标识。');
      await runtime.emit({ type: 'session.bound', nativeSessionRef: threadId });
      const turn = newTurnRecord(input, runtime, threadId);
      this.activeTurn = turn;
      const reusedFrom = reloadSkill ? null : runtime.priorSkill?.(threadId, input.context.skill.digest) ?? null;
      turn.receipts.skill = reusedFrom !== null;
      const request = describeAiRequest(input, runtime.connection.model, spec.conversationSchema, reusedFrom);
      runtime.recordInput?.({ kind: 'request', turnKey: turn.key, ...request, reason: reloadSkill ? 'skill-reload' : request.reason });
      const startRequest = this.options.client.request('turn/start', {
        threadId,
        input: [{ type: 'text', text: request.prompt }],
        model: request.model ?? undefined,
        outputSchema: request.outputSchema,
      }, this.options.startupTimeoutMs);
      let startResponse: unknown;
      let startError: unknown;
      try { startResponse = await startRequest; }
      catch (error) { startError = error; }

      let startedTurnId: string;
      try {
        startedTurnId = await withTimeout(turn.started, this.options.startupTimeoutMs, () =>
          new AiTaskError('CONNECTION_UNAVAILABLE', 'Codex 没有确认本轮已启动。', true));
      } catch (error) {
        const responseTurnId = getTurnId(startResponse);
        if (responseTurnId) {
          turn.id = responseTurnId;
          await this.flushBuffered(turn);
          await this.interruptAndConfirm(turn);
        } else {
          const terminated = await this.terminateOwnedProcessTree();
          if (!terminated) {
            this.unavailable = true;
            throw new AiTaskError('WORKER_LOST', '无法确认未应答的 Codex turn 已停止，项目仍保持占用。', true, false);
          }
          this.dead = true;
        }
        if (startError) throw mapConnectionError(startError);
        throw error;
      }
      const responseTurnId = getTurnId(startResponse);
      if (responseTurnId && responseTurnId !== startedTurnId) {
        const terminated = await this.terminateOwnedProcessTree();
        if (!terminated) {
          this.unavailable = true;
          throw new AiTaskError('WORKER_LOST', 'Codex turn 标识冲突且无法确认进程树已停止。', true, false);
        }
        this.dead = true;
        throw new AiTaskError('CONNECTION_UNAVAILABLE', 'Codex 的 turn/start 响应与启动事件不匹配。');
      }
      if (startError && !turn.startedId) throw mapConnectionError(startError);
      turn.id = startedTurnId;
      runtime.recordInput?.({ kind: 'acknowledged', turnKey: turn.key });
      await this.flushBuffered(turn);

      const wait = await waitForTurn(turn, runtime.signal);
      if (wait.kind === 'error') throw wait.error;
      if (wait.kind === 'cancelled') {
        await this.interruptAndConfirm(turn);
        throw cancelledError();
      }
      const completed = wait.turn;
      const status = typeof completed.status === 'string' ? completed.status : '';
      if (runtime.signal.aborted) {
        throw cancelledError();
      }
      if (turn.failure) throw turn.failure;
      if (status === 'interrupted') throw cancelledError();
      if (status !== 'completed') {
        const failure = isRecord(completed.error) ? completed.error.message : undefined;
        if (typeof failure === 'string' && /invalid_json_schema|invalid schema for response_format/i.test(failure)) {
          throw new AiTaskError('OUTPUT_INVALID', 'Codex 拒绝了工作台发送的输出格式，请确认工作台已更新并重启后重试。', true);
        }
        throw new AiTaskError('CONNECTION_UNAVAILABLE', 'Codex 本轮未正常完成。', true);
      }

      if (reusedFrom && turn.compacted && !turn.receipts.skill) throw new SkillContextCompacted();
      const result = await this.readFinalResult(input, runtime, turn, completed, spec.parseGenerated);
      if (turn.freshSkill) runtime.recordInput?.({ kind: 'skill-state', turnKey: turn.key, threadId, digest: input.context.skill.digest });
      return result;
    } catch (error) {
      if (runtime.signal.aborted && !(error instanceof AiTaskError && error.code === 'WORKER_LOST' && !error.confirmedStopped)) {
        throw cancelledError();
      }
      throw error instanceof AiTaskError ? error : mapConnectionError(error);
    } finally {
      if (this.activeTurn?.input.taskId === input.taskId) this.activeTurn = null;
      if (contextWritten) await writeFile(this.options.contextFile, '{}', 'utf8').catch(() => {});
      this.busy = false;
    }
  }

  async close(): Promise<void> {
    if (this.dead && !this.unavailable) {
      await rm(this.options.mcpDirectory, { recursive: true, force: true }).catch(() => {});
      return;
    }
    this.options.client.endInput();
    const exited = await this.options.client.waitForExit(1_000);
    if (!exited) await this.terminateOwnedProcessTree();
    await rm(this.options.mcpDirectory, { recursive: true, force: true }).catch(() => {});
  }

  private async ensureThread(input: AiInput, runtime: AiRuntime): Promise<void> {
    const priorThreadId = input.nativeSessionRef;
    if (priorThreadId && (priorThreadId === this.loadedThreadId || priorThreadId === this.replacedThreadId)) {
      return;
    }
    const cwd = resolve(runtime.projectRoot);
    const model = runtime.connection.model || undefined;
    if (priorThreadId) {
      if (this.loadedThreadId) {
        throw new AiTaskError('SOURCE_CHECK_FAILED', '会话引用与当前项目 Codex 会话不匹配。');
      }
      try {
        const result = await this.options.client.request('thread/resume', {
          threadId: priorThreadId, cwd, model,
        }, this.options.startupTimeoutMs);
        const id = getThreadId(result) || priorThreadId;
        if (id !== priorThreadId) {
          throw new AiTaskError('CONNECTION_UNAVAILABLE', '恢复的 Codex 会话标识与请求不一致。');
        }
        this.loadedThreadId = id;
        return;
      } catch (error) {
        if (!(error instanceof RpcRemoteError) || !/\balready has an active writer\.?$/i.test(error.message.trim())) throw error;
      }
    }
    if (runtime.signal.aborted) throw cancelledError();
    const result = await this.options.client.request('thread/start', { cwd, model }, this.options.startupTimeoutMs);
    const id = getThreadId(result);
    if (!id) throw new AiTaskError('CONNECTION_UNAVAILABLE', 'Codex thread/start 没有返回会话标识。');
    this.loadedThreadId = id;
    // 替代线程要等任务成功才写入工作台对话，期间允许原引用继续使用它。
    this.replacedThreadId = priorThreadId;
  }

  private async handleNotification(method: string, rawParams: unknown): Promise<void> {
    if (!isRecord(rawParams)) return;
    const turn = this.activeTurn;
    if (!turn) return;
    if (method === 'turn/started') {
      const threadId = rawParams.threadId;
      const turnId = getTurnId(rawParams);
      if (threadId === turn.threadId && turnId) {
        turn.startedId = turnId;
        turn.startedResolve(turnId);
      }
      return;
    }
    if (method === 'turn/completed') {
      if (rawParams.threadId !== turn.threadId || !isRecord(rawParams.turn)) return;
      const completedId = getTurnId(rawParams.turn);
      if (!completedId) return;
      if (!turn.id) {
        turn.buffered.push({ method, params: rawParams });
        return;
      }
      if (completedId === turn.id) turn.completedResolve(rawParams.turn);
      return;
    }
    const eventTurnId = rawParams.turnId;
    if (rawParams.threadId !== turn.threadId || typeof eventTurnId !== 'string') return;
    if (!turn.id) {
      turn.buffered.push({ method, params: rawParams });
      return;
    }
    if (eventTurnId !== turn.id) return;
    if (method === 'item/agentMessage/delta') {
      const delta = rawParams.delta;
      if (typeof delta !== 'string') return;
      turn.outputBytes += byteLength(delta);
      if (turn.outputBytes > turn.input.limits.maxOutputBytes) {
        this.failTurn(turn, new AiTaskError('LIMIT_EXCEEDED', 'Codex 回复超过本轮输出大小限制。'));
        return;
      }
      for (const text of turn.replyStream.push(delta)) {
        turn.emittedReply += text;
        await turn.runtime.emit({ type: 'message.delta', text });
      }
      return;
    }
    if (method === 'item/started' || method === 'item/completed') {
      await this.handleItemEvent(turn, method, rawParams.item);
    }
  }

  private async flushBuffered(turn: TurnRecord): Promise<void> {
    const queued = turn.buffered.splice(0);
    for (const item of queued) {
      if (item.method === 'turn/completed') {
        const terminal = item.params.turn;
        if (isRecord(terminal) && getTurnId(terminal) === turn.id) turn.completedResolve(terminal);
      } else if (item.params.turnId === turn.id) {
        await this.handleNotification(item.method, item.params);
      }
    }
  }

  private async handleItemEvent(turn: TurnRecord, method: string, rawItem: unknown): Promise<void> {
    if (method === 'item/started' && isRecord(rawItem) && rawItem.type === 'contextCompaction') {
      turn.compacted = true;
      turn.freshSkill = false;
      turn.receipts.skill = false;
      turn.runtime.recordInput?.({ kind: 'skill-state', turnKey: turn.key, threadId: turn.threadId, digest: null });
    }
    if (!isRecord(rawItem) || rawItem.type !== 'mcpToolCall' || typeof rawItem.id !== 'string') return;
    const callId = rawItem.id;
    const name = typeof rawItem.tool === 'string' ? rawItem.tool : 'unknown';
    const server = typeof rawItem.server === 'string' ? rawItem.server : '';
    const args = isRecord(rawItem.arguments) ? rawItem.arguments : {};
    if (method === 'item/started') {
      if (turn.calls.has(callId)) return;
      turn.stepCount += 1;
      turn.calls.set(callId, { name, server, arguments: args });
      await turn.runtime.emit({ type: 'tool.started', callId, name, label: toolLabels[name] ?? name });
      if (turn.stepCount > turn.input.limits.maxSteps) {
        this.failTurn(turn, new AiTaskError('LIMIT_EXCEEDED', 'Codex 工具调用超过本轮步数限制。'));
      }
      return;
    }

    let call = turn.calls.get(callId);
    if (!call) {
      call = { name, server, arguments: args };
      turn.calls.set(callId, call);
      await turn.runtime.emit({ type: 'tool.started', callId, name, label: toolLabels[name] ?? name });
    }
    const result = isRecord(rawItem.result) ? rawItem.result : null;
    const resultBytes = result ? byteLength(JSON.stringify(result)) : 0;
    if (resultBytes > turn.input.limits.maxOutputBytes) {
      this.failTurn(turn, new AiTaskError('LIMIT_EXCEEDED', 'Codex 工具返回内容超过大小限制。'));
    }
    const isError = rawItem.status !== 'completed' || Boolean(rawItem.error) || result?.isError === true;
    const resultText = readTextContent(result);
    if (server === 'demo_studio' && Object.hasOwn(toolLabels, name) && resultBytes <= turn.input.limits.maxOutputBytes) {
      turn.runtime.recordInput?.({ kind: 'tool', turnKey: turn.key, name, callId, args: call.arguments, ok: !isError, text: resultText });
    }
    if (!isError && server === 'demo_studio') {
      if (name === 'get_demo_brief') {
        try {
          const brief = JSON.parse(resultText) as Record<string, unknown>;
          turn.receipts.brief = brief.taskId === turn.input.taskId && brief.projectId === turn.input.projectId &&
            brief.messageId === turn.input.messageId;
        } catch { turn.receipts.brief = false; }
      }
      if (name === 'load_bid_demo_system_skill') {
        const digest = createHash('sha256').update(resultText).digest('hex');
        turn.receipts.skill = resultText.length > 0 && digest === turn.input.context.skill.digest &&
          turn.input.context.skill.name === 'bid-demo-system';
        turn.freshSkill = turn.receipts.skill;
      }
      if (name === 'get_current_source') {
        const artifactId = call.arguments.artifactId;
        if (typeof artifactId === 'string' && resultText.length > 0 &&
            turn.input.context.fileIndex.some((file) => file.artifactId === artifactId
              && (!file.path.toLowerCase().endsWith('.zip') || typeof call.arguments.file === 'string'))) {
          turn.receipts.sources.add(artifactId);
        }
      }
      if (name === 'read_attachment') {
        const artifactId = call.arguments.artifactId;
        if (!turn.input.context.attachmentIndex?.some((file) => file.artifactId === artifactId)) return;
        try {
          const data = JSON.parse(resultText) as { sourceRefs?: unknown };
          if (Array.isArray(data.sourceRefs)) {
            for (const ref of data.sourceRefs) {
              if (isRecord(ref) && typeof artifactId === 'string' && ref.artifactId === artifactId
                  && typeof ref.locator === 'string' && typeof ref.quote === 'string') {
                turn.receipts.attachments.push({ artifactId, locator: ref.locator, quote: ref.quote });
              }
            }
          }
        } catch { /* 工具结果格式无效时不登记引用凭据。 */ }
      }
    }
    await turn.runtime.emit({
      type: 'tool.finished',
      callId,
      ok: !isError,
      summary: isError ? '工具执行失败。' : `已完成：${toolLabels[name] ?? name}`,
    });
  }

  private async handleServerRequest(request: { id: RpcId; method: string; params?: unknown }): Promise<unknown> {
    const turn = this.activeTurn;
    const params = isRecord(request.params) ? request.params : {};
    if (!turn || !turn.runtime.awaitPermission) {
      throw new Error('No active human input handler.');
    }
    const activeTurnId = turn.id || turn.startedId || await withTimeout(turn.started, this.options.startupTimeoutMs, () =>
      new AiTaskError('CONNECTION_UNAVAILABLE', '人工输入请求无法关联到当前 turn。'));
    if (params.threadId !== turn.threadId || params.turnId !== activeTurnId) {
      throw new Error('Server request belongs to another turn.');
    }
    const isInput = request.method === 'item/tool/requestUserInput';
    const isApproval = request.method === 'item/commandExecution/requestApproval' ||
      request.method === 'item/fileChange/requestApproval';
    if (!isInput && !isApproval) throw new Error('Unsupported server request.');
    const questions = Array.isArray(params.questions) ? params.questions : [];
    const normalizedQuestions = questions.flatMap((question) => {
      if (!isRecord(question) || typeof question.id !== 'string' || typeof question.question !== 'string') return [];
      const options = Array.isArray(question.options)
        ? question.options.flatMap((option) => isRecord(option) && typeof option.label === 'string'
          ? [{ label: option.label, description: typeof option.description === 'string' ? option.description : '' }]
          : [])
        : null;
      return [{
        id: question.id,
        header: typeof question.header === 'string' ? question.header : '',
        question: question.question,
        isOther: question.isOther === true,
        isSecret: question.isSecret === true,
        options,
      }];
    });
    const description = isInput
      ? questions.map((question) => isRecord(question) && typeof question.question === 'string' ? question.question : '').filter(Boolean).join('\n')
      : 'Codex 请求人工确认一项执行操作。';
    const optionSet = new Set<string>();
    for (const question of questions) {
      if (isRecord(question) && Array.isArray(question.options)) {
        for (const option of question.options) {
          if (isRecord(option) && typeof option.label === 'string') optionSet.add(option.label);
        }
      }
    }
    if (isApproval) for (const option of ['accept', 'decline', 'cancel']) optionSet.add(option);
    const event: Extract<AiEvent, { type: 'permission.requested' }> = {
      type: 'permission.requested',
      requestId: String(request.id),
      description: description || 'Codex 请求补充人工输入。',
      options: [...optionSet],
      ...(normalizedQuestions.length > 0 ? { questions: normalizedQuestions } : {}),
    };
    const responsePromise = turn.runtime.awaitPermission(event);
    void responsePromise.catch(() => {});
    await turn.runtime.emit(event);
    return responsePromise;
  }

  private async readFinalResult(
    input: AiInput,
    runtime: AiRuntime,
    turn: TurnRecord,
    completed: Record<string, unknown>,
    parseGenerated: (result: unknown) => unknown,
  ): Promise<AiResult> {
    const items = Array.isArray(completed.items) ? completed.items : [];
    const finalItem = [...items].reverse().find((item) => isRecord(item) && item.type === 'agentMessage' && typeof item.text === 'string');
    if (!isRecord(finalItem) || typeof finalItem.text !== 'string') {
      throw new AiTaskError('OUTPUT_INVALID', 'Codex 本轮没有返回结构化最终回复。');
    }
    if (byteLength(finalItem.text) > input.limits.maxOutputBytes) {
      throw new AiTaskError('LIMIT_EXCEEDED', 'Codex 最终回复超过本轮输出大小限制。');
    }
    let output: unknown;
    try { output = JSON.parse(finalItem.text); }
    catch { throw new AiTaskError('OUTPUT_INVALID', 'Codex 最终回复不是有效的 JSON。'); }
    if (input.purpose === 'requirements' || input.purpose === 'plan') {
      if (!turn.receipts.brief || !turn.receipts.skill) {
        throw new AiTaskError('SOURCE_CHECK_FAILED', '缺少需求或工程技能的成功读取记录。');
      }
      if (input.purpose === 'requirements' && !input.context.storyboardFeedback &&
          (!input.context.scopeReview || input.context.attachmentIndex?.length) && !turn.receipts.attachments.length) {
        throw new AiTaskError('SOURCE_CHECK_FAILED', '缺少需求、工程技能或附件原文的成功读取记录。');
      }
      const targetId = input.context.storyboardFeedback?.itemId;
      const storedSource = targetId ? input.context.requirements.find(({ id }) => id === targetId)?.sourceRef : undefined;
      const result = input.purpose === 'plan' ? mapPlanOutput(output)
        : targetId ? mapStoryboardOutput(output, turn.receipts.attachments, targetId, storedSource)
        : mapRequirementsOutput(output, turn.receipts.attachments, input.context.scopeReview);
      if (input.purpose === 'plan' && result.delivery && input.context.fileIndex.length && !turn.receipts.sources.size) {
        throw new AiTaskError('SOURCE_CHECK_FAILED', '生成方案前须成功读取当前项目的源码。');
      }
      if (turn.emittedReply.trim() !== result.reply) {
        const tail = result.reply.startsWith(turn.emittedReply) ? result.reply.slice(turn.emittedReply.length) : result.reply;
        if (tail) await runtime.emit({ type: 'message.delta', text: tail });
      }
      return { ...result, nativeSessionRef: turn.threadId };
    }
    const scopedSystem = isScopedSystemTurn(input);
    const scopedDiscussion = input.purpose === 'discuss' && input.context.scopeReview === true;
    if (!isRecord(output) || Object.keys(output).some((key) => !['reply', 'project', ...(scopedDiscussion ? ['items'] : []),
      ...(scopedSystem ? ['planDraftJson', 'previewTargetsJson'] : [])].includes(key)) ||
        typeof output.reply !== 'string' || !output.reply.trim() || !/[\u3400-\u9fff]/.test(output.reply)) {
      throw new AiTaskError('OUTPUT_INVALID', 'Codex 最终回复缺少有效的中文 reply。');
    }
    if (!Object.hasOwn(output, 'project')) throw new AiTaskError('OUTPUT_INVALID', 'Codex 最终回复缺少 project 字段。');
    if (!turn.receipts.brief || !turn.receipts.skill) {
      throw new AiTaskError('SOURCE_CHECK_FAILED', '缺少本轮需求或工程技能的成功读取记录，本次未发布。');
    }
    if (scopedDiscussion && (!Object.hasOwn(output, 'items') || (output.items !== null &&
        (output.project !== null || output.planDraftJson != null || output.previewTargetsJson != null)))) {
      throw new AiTaskError('OUTPUT_INVALID', '本轮只能交付需求更新或系统修订。');
    }
    if (output.project !== null && (input.context.fileIndex.length > 0 || input.context.scopeRevision === 'allowed') && turn.receipts.sources.size === 0) {
      throw new AiTaskError('SOURCE_CHECK_FAILED', '修改已有系统前未成功读取当前源码，本次未发布。');
    }
    const skill = { name: 'bid-demo-system', digest: input.context.skill.digest };
    let delivery: AiResult['delivery'] = null;
    if (scopedDiscussion && output.items !== null) {
      if (input.context.attachmentIndex?.length && !turn.receipts.attachments.length) {
        throw new AiTaskError('SOURCE_CHECK_FAILED', '需求更新缺少本轮附件原文的成功读取记录。');
      }
      delivery = mapRequirementsOutput({ reply: output.reply, items: output.items }, turn.receipts.attachments, true).delivery;
    } else if (output.project !== null) {
      try { parseGenerated({ skill: { name: skill.name, sha256: skill.digest }, project: output.project }); }
      catch { throw new AiTaskError('OUTPUT_INVALID', 'Codex 返回的系统内容未通过工作台校验。'); }
      if (scopedSystem && (typeof output.planDraftJson !== 'string' || typeof output.previewTargetsJson !== 'string')) {
        throw new AiTaskError('OUTPUT_INVALID', '系统交付缺少录制方案或预览对应关系。');
      }
      let planDraft: Record<string, unknown> | null = null;
      let previewTargets: unknown;
      if (scopedSystem) {
        try {
          const draft: unknown = JSON.parse(String(output.planDraftJson));
          if (isRecord(draft)) planDraft = draft;
          else throw new Error();
          previewTargets = JSON.parse(String(output.previewTargetsJson));
          if (!isRecord(previewTargets)) throw new Error();
        } catch {
          throw new AiTaskError('OUTPUT_INVALID', '录制方案和预览对应关系须为 JSON 对象。');
        }
      }
      delivery = { kind: 'system', project: output.project, skill, ...(scopedSystem ? { planDraft, previewTargets } : {}) };
    }
    if (turn.emittedReply.trim() !== output.reply.trim()) {
      const tail = output.reply.startsWith(turn.emittedReply) ? output.reply.slice(turn.emittedReply.length) : output.reply;
      if (tail) await runtime.emit({ type: 'message.delta', text: tail });
    }
    return { reply: output.reply.trim(), nativeSessionRef: turn.threadId, delivery };
  }

  private failTurn(turn: TurnRecord, error: AiTaskError): void {
    if (turn.failure) return;
    turn.failure = error;
    turn.interrupting = this.interruptAndConfirm(turn).then(() => {
      turn.completedResolve({ id: turn.id, status: 'interrupted', items: [] });
    }).catch((interruptError) => {
      turn.completedReject(interruptError instanceof AiTaskError ? interruptError : mapConnectionError(interruptError));
    });
  }

  private async interruptAndConfirm(turn: TurnRecord): Promise<void> {
    if (turn.interrupting) return turn.interrupting;
    const operation = (async () => {
      try {
        await this.options.client.request('turn/interrupt', {
          threadId: turn.threadId,
          turnId: turn.id,
        }, this.options.interruptTimeoutMs);
      } catch {
        // turn/completed 是停止依据；interrupt 响应本身不能证明任务已停止。
      }
      try {
        await withTimeout(turn.completed, this.options.interruptTimeoutMs, () =>
          new AiTaskError('TIMEOUT', 'Codex 未在取消期限内确认 turn 已停止。', true, false));
      } catch (error) {
        const terminated = await this.terminateOwnedProcessTree();
        if (!terminated) {
          this.unavailable = true;
          throw new AiTaskError('WORKER_LOST', '无法确认 Codex app-server 进程树已停止，项目仍保持占用。', true, false);
        }
        this.dead = true;
        if (error instanceof AiTaskError && error.code === 'TIMEOUT') return;
        throw error;
      }
    })();
    turn.interrupting = operation;
    return operation;
  }

  private async terminateOwnedProcessTree(): Promise<boolean> {
    return this.options.terminateProcessTree(this.options.child, this.options.terminateTimeoutMs);
  }
}

function defaultLaunch(commandOverride: string | undefined, contextFile: string, projectRoot: string, systemRoot = projectRoot): LaunchSpec {
  const helper = resolve(systemRoot, 'server/ai/context-mcp.mjs');
  const command = commandOverride || process.env.DEMO_STUDIO_CODEX || (process.platform === 'win32' ? 'codex.exe' : 'codex');
  const args = [
    'app-server',
    '--listen', 'stdio://',
    '--config', 'approval_policy="never"',
    '--config', 'sandbox_mode="read-only"',
    '--config', `mcp_servers.demo_studio.command=${tomlString(process.execPath)}`,
    '--config', `mcp_servers.demo_studio.args=${tomlArray([helper, contextFile, projectRoot, systemRoot])}`,
    '--config', 'mcp_servers.demo_studio.required=true',
  ];
  return { command, args };
}

function tomlString(value: string): string {
  return JSON.stringify(value);
}

function tomlArray(values: string[]): string {
  return `[${values.map(tomlString).join(', ')}]`;
}

function parseUserAgent(value: string): { name: string; version: string } {
  const match = /^(.*?)\/(\S+)/.exec(value);
  return match ? { name: match[1], version: match[2] } : { name: 'Codex app-server', version: value };
}

async function defaultTerminateProcessTree(child: any, timeoutMs: number): Promise<boolean> {
  const pid = child?.pid;
  if (!Number.isInteger(pid)) return false;
  if (process.platform === 'win32') {
    try {
      const killer = spawn('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      const treeKillConfirmed = await new Promise<boolean>((resolveDone) => {
        const timer = setTimeout(() => resolveDone(false), Math.min(timeoutMs, 1_500));
        killer.once('close', (code: number | null) => {
          clearTimeout(timer);
          resolveDone(code === 0);
        });
        killer.once('error', () => {
          clearTimeout(timer);
          resolveDone(false);
        });
      });
      if (!treeKillConfirmed) {
        try { child.kill(); } catch { /* 原进程退出事件仍是最终确认依据。 */ }
      }
    } catch {
      try { child.kill(); } catch { return false; }
    }
  } else {
    try { process.kill?.(-pid, 'SIGKILL'); }
    catch { try { child.kill('SIGKILL'); } catch { return false; } }
  }
  return new Promise<boolean>((resolveDone) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolveDone(true);
      return;
    }
    const timer = setTimeout(() => resolveDone(false), timeoutMs);
    child.once('close', () => {
      clearTimeout(timer);
      resolveDone(true);
    });
  });
}

function newTurnRecord(input: AiInput, runtime: AiRuntime, threadId: string): TurnRecord {
  let startedResolve!: (id: string) => void;
  let startedReject!: (error: Error) => void;
  const started = new Promise<string>((resolveStarted, rejectStarted) => {
    startedResolve = resolveStarted;
    startedReject = rejectStarted;
  });
  let completedResolve!: (turn: Record<string, unknown>) => void;
  let completedReject!: (error: Error) => void;
  const completed = new Promise<Record<string, unknown>>((resolveCompleted, rejectCompleted) => {
    completedResolve = resolveCompleted;
    completedReject = rejectCompleted;
  });
  void started.catch(() => {});
  void completed.catch(() => {});
  return {
    key: randomUUID(), freshSkill: false, compacted: false, id: '', threadId, input, runtime, startedId: null, startedResolve, startedReject, started,
    completedResolve, completedReject, completed, buffered: [], calls: new Map(),
    receipts: { brief: false, skill: false, sources: new Set(), attachments: [] },
    replyStream: new ReplyFieldStream(), emittedReply: '', outputBytes: 0, stepCount: 0,
    failure: null, interrupting: null,
  };
}

class ReplyFieldStream {
  private depth = 0;
  private inString = false;
  private escape = false;
  private stringRole: 'key' | 'value' | 'other' = 'other';
  private keyText = '';
  private expectKey = false;
  private awaitingValue = false;
  private readingReply = false;

  push(chunk: string): string[] {
    const output: string[] = [];
    for (const char of chunk) {
      if (this.inString) {
        if (this.readingReply) {
          this.consumeReplyCharacter(char, output);
          continue;
        }
        if (this.stringRole === 'key') {
          if (this.escape) {
            this.keyText += decodeKeyEscape(char);
            this.escape = false;
          } else if (char === '\\') {
            this.escape = true;
          } else if (char === '"') {
            this.inString = false;
            this.awaitingValue = this.keyText === 'reply';
            this.stringRole = 'other';
          } else this.keyText += char;
          continue;
        }
        if (this.escape) this.escape = false;
        else if (char === '\\') this.escape = true;
        else if (char === '"') this.inString = false;
        continue;
      }
      if (char === '"') {
        this.inString = true;
        if (this.depth === 1 && this.expectKey) {
          this.stringRole = 'key';
          this.keyText = '';
          this.expectKey = false;
        } else if (this.depth === 1 && this.awaitingValue) {
          this.stringRole = 'value';
          this.readingReply = true;
        } else this.stringRole = 'other';
        continue;
      }
      if (char === '{' || char === '[') {
        this.depth += 1;
        if (this.depth === 1 && char === '{') this.expectKey = true;
        this.awaitingValue = false;
        continue;
      }
      if (char === '}' || char === ']') {
        this.depth = Math.max(0, this.depth - 1);
        continue;
      }
      if (this.depth === 1) {
        if (this.awaitingValue && char === ':') continue;
        if (char === ',') {
          this.expectKey = true;
          this.awaitingValue = false;
        }
      }
    }
    return output;
  }

  private consumeReplyCharacter(char: string, output: string[]): void {
    if (this.escape) {
      this.escape = false;
      const escapes: Record<string, string> = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };
      if (char === 'u') {
        this.stringRole = 'value';
        this.keyText = 'unicode:';
        return;
      }
      output.push(escapes[char] ?? char);
      return;
    }
    if (this.keyText.startsWith('unicode:')) {
      this.keyText += char;
      if (this.keyText.length === 12) {
        const code = Number.parseInt(this.keyText.slice(8), 16);
        if (Number.isFinite(code)) output.push(String.fromCharCode(code));
        this.keyText = '';
      }
      return;
    }
    if (char === '\\') {
      this.escape = true;
      return;
    }
    if (char === '"') {
      this.inString = false;
      this.readingReply = false;
      this.stringRole = 'other';
      this.awaitingValue = false;
      return;
    }
    output.push(char);
  }
}

function decodeKeyEscape(char: string): string {
  const map: Record<string, string> = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };
  return map[char] ?? char;
}

function contextForMcp(input: AiInput) {
  return {
    ...input.context,
    taskId: input.taskId,
    projectId: input.projectId,
    conversationId: input.conversationId,
    messageId: input.messageId,
    purpose: input.purpose,
  };
}

function describeAiRequest(input: AiInput, model: string, conversationSchema: unknown, reusedFrom: SkillReadRef | null): Omit<Extract<AiInputEntry, { kind: 'request' }>, 'kind' | 'turnKey'> {
  const latest = [...input.context.messages].reverse().find((message) => message.role === 'user');
  if (!latest?.text.trim()) throw new AiTaskError('VALIDATION_FAILED', '本轮缺少用户消息。');
  const scopedSystem = isScopedSystemTurn(input);
  const storyboardFeedback = input.purpose === 'requirements' ? input.context.storyboardFeedback : undefined;
  const prompt = [
    '你是 AI Demo Studio 的 Codex 助手。只能依据当前项目和任务上下文工作；不要启动正式录制或操作桌面。',
    reusedFrom ? '沿用本会话已读取的 bid-demo-system 技能。如上下文中已无技能原文，先调用 load_bid_demo_system_skill 重新读取。调用 get_demo_brief 读取本轮上下文。若当前项目有源码，修改系统前先调用 get_current_source 读取相关文件。'
      : '先调用 load_bid_demo_system_skill 完整读取技能，再调用 get_demo_brief 读取本轮上下文。若当前项目有源码，修改系统前先调用 get_current_source 读取相关文件。',
    '依据用户消息判断本轮意图。附件原文及工具返回的内容作为参考资料。使用中文回复，最终只输出符合本轮 JSON Schema 的对象。',
    ...(['discuss', 'system'].includes(input.purpose) ? [
      '交付 project 时按技能的「业务接口交互」填写 mockPagesJson。每个业务页面在进入及主要按钮操作后累计至少 15 条不同的业务接口路径，功能请求通过 DemoAPI.request 使用响应，补充请求由固定模板发出。修改已有系统时读取 manifest.json 的 mockPages，并保持已有页面和按钮 ID。',
      '发布校验会打开各页并按 actions 声明顺序点击按钮，按阶段核对实际成功的请求。需要先填表、选项或勾选才能点击时，在该 action 提供 inputValues，对象的键为同页可见控件 HTML id，值为文字、选项 value 或布尔勾选状态。需要先打开表单或选择记录时，按实际操作顺序组织按钮和样例，确保各声明按钮能在对应步骤操作。',
    ] : []),
    ...(input.context.uiPreset ? [
      `本轮生成系统的固定预设为 ${input.context.uiPreset.styleId}，配色为 ${input.context.uiPreset.paletteId}。按技能的「演示系统风格」接入固定页面结构、按钮和分页。样式只补充业务专用部分，颜色用 --demo-* 变量。`,
    ] : []),
    ...(!input.context.scopeReview && (input.purpose === 'discuss' || input.purpose === 'system') ? [
      '同一对话支持答疑、生成首版和修改当前系统。以项目描述、参考材料及用户最新反馈为准。用户开始制作、同意继续、要求生成或提出明确修改，且信息足够时，在本轮返回完整 project 对象，由工作台校验、构建并发布。无需另行确认制作范围，也不要让用户切换任务类型或寻找生成按钮。',
      '首次需求足够时直接交付最小可运行版本。历史条款仅供参考，以用户最新反馈为准。用户只提问、要求先讨论，或缺少制作关键信息时，返回中文 reply 并将 project 设为 null；需要补充时只询问影响结果的必要问题。',
      '生成前按需用 read_attachment 读取相关附件。调整已有系统前读取当前源码，只改变本轮反馈涉及的部分，保留其他行为、样例和稳定页面标识。已选定的方案、首屏和布局继续沿用。需要新界面且用户已要求推进时，可给出可预览的首版供反馈。',
    ] : []),
    ...(input.context.scopeReview && input.purpose === 'discuss' ? [
      '结合本轮消息和聊天上下文，在中文 reply 中说明结果。答疑、征求意见或要求先讨论时，items 和 project 都为 null。明确新增功能、改变业务规则或可见结果、补充待确认信息时，只在 items 中返回变化，project 和方案相关字段填 null。混合请求先整理范围，并请用户在右侧确认。需要排除条目时，引导用户在右侧排除。',
      scopedSystem
        ? '明确要求调整现有界面、修复已确认功能或采纳前一轮的此类建议时，先读取当前源码，再交付完整系统，items 填 null。只有缺少影响结果的信息时才追问。'
        : '本轮无匹配当前确认范围的系统，project 必须为 null。请求修改现有系统时提示先在右侧按当前范围生成系统。',
      input.context.scopeConfirmed
        ? '用户要求按当前范围生成或更新系统时，引导点击右侧确认范围中的「生成演示系统」或「更新演示系统」。已有对应版本时可引导查看预览。'
        : '用户要求生成系统时，请先在右侧补齐并确认演示范围。',
      ...(input.context.generationFeedback?.length || input.context.planFeedback?.length
        ? ['本轮是已有系统交付的校验修复，继续交付系统，items 必须为 null。'] : []),
    ] : []),
    ...(scopedSystem ? [
      '交付系统时，get_demo_brief 的 requirements 是用户已确认的范围。依照其中的系统功能、演示方式和可见结果编写系统和种子数据。超出确认范围的变化须指明需要修改的条目。修改已有系统要先读源码，只改变本轮反馈涉及的部分，保留其他行为、样例、页面和控件的稳定标识。',
      '同时输出 planDraftJson（JSON 对象序列化文本）。按方案 Schema 写实际控件、操作、结果校验、讲解和标注；features[*].requirementId 填确认表对应 ID，一个需求可以有多个功能。每项应有步骤与结果检查，缺项如实说明。源码包实际文件为 page.html、app.js、style.css、seed/data.json、seed/state.json 等。已有 currentPlan 时保留未受影响的条目和人工内容。',
      '输出 previewTargetsJson（JSON 对象序列化文本），键为需求 ID，值为可打开该需求页面的稳定 HTML id，须在 controls 中声明。若页面分区默认隐藏，实现读取 location.hash 后打开对应分区；无法对应的条目省略。',
    ] : []),
    ...((input.purpose === 'requirements' && !storyboardFeedback) || (input.context.scopeReview && input.purpose === 'discuss')
      ? ['更新需求时通过 read_attachment 读取本轮材料。引用必须使用工具返回的 artifactId、locator 和原文摘录。来自用户直接描述的条目使用 null；不得编造引用。'] : []),
    ...(input.context.scopeReview && !storyboardFeedback && (input.purpose === 'requirements' || input.purpose === 'discuss') ? [
      '结合项目文字、附件和用户对话维护需求对应表。每条包含 id（修改已有条目时原样返回其 ID）、text、system（系统功能）、demonstration（演示方式）、outcome（预期可见结果）、question（仍需用户确认的问题，无问题时为空字符串）、recommendation（对问题的建议答复，无问题时为空字符串）。提问时应同时给出你建议采用的方案，避免只抛问题。重新分析时只返回新增条目和确有修正的已有条目；未返回的条目由工作台保留。没有附件时直接按文字分析。',
      '新条目的 id 填 null。修改已有条目时使用当前需求表中该条目的 id。',
      '自动为能呈现业务动作和可见变化的条目起草 scene。首版优先围绕同一流程选最关键的 1–3 条，其余条目或信息不足时可填 null。已有分镜按业务反馈修订，保留仍然适用的画面。',
      ...(input.scopeItemIds?.length ? [
        `本轮用户补充只涉及这些需求编号：${input.scopeItemIds.join('、')}。请在同一次回复中逐项整理，每个编号恰好返回一次，保留原 id，不输出其他条目。`,
        '结合当前需求表和每个编号对应的用户补充，修正系统功能、演示方式和预期结果。能解决的问题清空 question 和 recommendation，仍有歧义时给出下一步问题和建议。用户原话属于上下文，系统功能应描述可演示的业务行为。',
      ] : []),
    ] : []),
    ...(storyboardFeedback ? [
      `本轮只处理需求编号 ${storyboardFeedback.itemId}。读取 get_demo_brief 的 storyboardFeedback、对应需求与当前分镜，按本轮反馈返回完整的新 scene。当前分镜为空时，根据该需求补写一幕。`,
      '只调整样片角色称呼、演示数据、画面、节奏或措辞时，以及为原需求补写样片时，requirement 填 null。只有用户明确新增或修改了该条的业务规则、功能或可见结果时，才返回更新后的完整 requirement，保留原编号、出处和未涉及的字段。请在 reply 中说明变动，业务变更须提示重新确认。',
      '仅调整停留时间时只修改 durationMs，其他字段沿用当前分镜。画面调整和补写样片可直接依据关联需求。沿用已保存的出处时原样返回。新引用或修改引用时，先用 read_attachment 读取对应片段，再按本轮工具返回的 artifactId、locator 和 quote 填写 sourceRef。',
    ] : []),
    ...(input.context.scopeReview && (input.purpose === 'requirements' || input.purpose === 'discuss') ? [
      '分镜是一幕可播放的界面草图。title 写画面主题，role 写操作者，template 从 list、form、detail 选择，action 写用户可看懂的具体操作。fields 用 1–8 个短标签和合成值展示操作前 before 与操作后 after，至少一侧有内容。durationMs 用 1500–60000 的整数毫秒，按可读性安排时长。assumption 用于说明样例角色、数据和表现方式上的假设，无假设时填空字符串。全部字段只写文本，样片假设不能进入需求。',
    ] : []),
    ...(input.purpose === 'system' ? ['本轮是显式生成请求，信息足够时交付完整 project 对象。'] : []),
    ...(input.purpose === 'plan' ? ['依据 get_demo_brief 提供的方案 Schema 核对草稿。draftJson 为序列化的 JSON 对象，若无需给出草稿则为 null。先用 get_current_source 核对源码和页面目标。sourceRef 填已核对的包内路径，也可用“路径#原文片段”。requirementId 填对应需求编号。保留已存在方案的未受影响部分和人工内容，优先解释和修正具体缺项。'] : []),
    ...(input.context.sourceBinding ? ['使用 get_demo_brief 的 sourceBinding.kind 和 sourceBinding.adapterId，覆盖旧草稿的相应值。'] : []),
    ...(input.context.operationPlan ? [
      '每个 features 条目是一个独立审核的演示目的。按实际演示顺序返回完整方案。同一目的的步骤连续，已存在的目的和步骤尽量沿用原编号。',
      '用页面上的业务术语写 steps 的 title、operation 和 expectedResult，操作及结果应让业务人员不用看源码即可照着核对。明确依赖时写 features.prerequisite，框选区域写 layers.label；讲解写 narration.text，单独编写的字幕写 narration.subtitleText。业务文案不使用控件 ID。',
      ...(input.context.operationPlan.featureId ? ['本轮只处理 get_demo_brief 指定的 featureId，保留该编号和其他方案。'] : []),
      ...(input.context.operationPlan.mode === 'repair' || input.context.operationPlan.mode === 'prepare' ? [
        '把已审核步骤转成执行指令，或根据自测记录修正执行指令。保留操作意图、文字内容、步骤顺序、字幕、标注意图及已有检查条件。若无法确定真实操作或可核对的结果，请在 reply 说明并将 draftJson 设为 null。',
      ] : []),
    ] : []),
    ...(input.purpose === 'plan' || scopedSystem ? [
      'get_demo_brief 的 storyboardReferences 按需求关联展示主题及动作。参考其动作顺序和展示侧重点，以已确认的业务规则及可见结果为准；样片假设和示例值不构成新增需求。',
      '对于筛选、切换页面或打开弹窗后才出现的动态控件，使用 availableWhen 描述出现条件。把使其出现的动作和点击它的动作拆成两步，在前一步的 checks 中用目标控件自己的 ID 检查 visible 为 true。检查列表有结果不能替代检查待点击控件可见，当前步骤的 checks 在动作之后执行。',
    ] : []),
    ...(input.context.generationFeedback?.length ? [
      '这是当前生成任务的自动修复。上一轮候选版本尚未发布。按工作台检查结果修复上一轮候选版本，重新交付完整 project，保留需求范围、已有功能、样例、稳定标识及适用的方案和预览对应关系。',
      ...input.context.generationFeedback,
    ] : []),
    ...(input.context.planFeedback?.length ? [
      '这是方案交付前唯一一次自动修正。get_demo_brief 的 currentPlan 是本次待修草稿（如有）。按明细修正所有问题，保留业务范围、原有步骤标识和不受影响的人工内容，返回完整方案。',
      ...(scopedSystem ? ['源码候选已经通过系统检查，保留上一轮完整 project 和 previewTargetsJson，只修正 planDraftJson。'] : []),
      ...input.context.planFeedback,
    ] : []),
    `任务目的：${input.purpose}`,
    `本轮用户消息：\n${latest.text}`,
  ].join('\n\n');
  let outputSchema = storyboardFeedback ? storyboardOutputSchema(storyboardFeedback.itemId)
    : input.purpose === 'requirements' ? (input.context.scopeReview ? scopedRequirementsOutputSchema : requirementsOutputSchema)
    : input.purpose === 'plan' ? planOutputSchema
    : scopedSystem ? scopedSystemSchema(conversationSchema, input.purpose === 'discuss') : conversationSchema;
  if (input.purpose === 'discuss' && input.context.scopeReview) {
    const schema = outputSchema as { properties: Record<string, unknown>; required: string[] };
    outputSchema = { ...schema, required: [...schema.required, 'items'], properties: { ...schema.properties,
      items: { ...scopedRequirementsOutputSchema.properties.items, type: ['array', 'null'] } } };
  }
  return { prompt, model: model || null, outputSchema, purpose: input.purpose, reusedFrom, userMessage: latest.text,
    textSource: input.textSource ?? (input.purpose === 'discuss' ? 'user' : 'action'),
    reason: input.context.planFeedback?.length ? 'plan-repair' : input.context.generationFeedback?.length ? 'system-repair' : 'initial' };
}

function scopedSystemSchema(value: unknown, allowReplyOnly: boolean) {
  const schema = value as { properties: Record<string, unknown>; required: string[] };
  const field = { type: allowReplyOnly ? ['string', 'null'] : 'string' };
  const extra = { planDraftJson: field, previewTargetsJson: field };
  return { ...schema, properties: { ...schema.properties, ...extra }, required: [...schema.required, ...Object.keys(extra)] };
}

async function loadProjectSpec(projectRoot: string): Promise<{
  conversationSchema: unknown;
  parseGenerated(result: unknown): unknown;
}> {
  try {
    const moduleUrl = pathToFileURL(resolve(projectRoot, 'server/spec.mjs')).href;
    const module = await import(moduleUrl) as { conversationSchema?: unknown; parseGenerated?: (result: unknown) => unknown };
    if (!module.conversationSchema || typeof module.parseGenerated !== 'function') throw new Error('missing validator');
    return { conversationSchema: module.conversationSchema, parseGenerated: module.parseGenerated };
  } catch {
    throw new AiTaskError('CONNECTION_UNAVAILABLE', '项目缺少可复用的系统输出校验器。');
  }
}

function validateInput(input: AiInput, runtime: AiRuntime): void {
  if (!input.taskId || !input.projectId || !input.conversationId || !input.messageId || !runtime.projectRoot) {
    throw new AiTaskError('VALIDATION_FAILED', 'AI 任务缺少必要的项目或会话标识。');
  }
  if (!Number.isInteger(input.limits.maxSteps) || input.limits.maxSteps < 1 ||
      !Number.isInteger(input.limits.maxOutputBytes) || input.limits.maxOutputBytes < 1) {
    throw new AiTaskError('VALIDATION_FAILED', 'AI 任务限制配置无效。');
  }
  if (input.context.skill.name !== 'bid-demo-system' || !input.context.skill.text ||
      !/^[a-f0-9]{64}$/.test(input.context.skill.digest) ||
      createHash('sha256').update(input.context.skill.text).digest('hex') !== input.context.skill.digest) {
    throw new AiTaskError('SOURCE_CHECK_FAILED', '当前工程技能缺失或摘要不匹配。');
  }
}

async function verifyCurrentSkill(input: AiInput, projectRoot: string): Promise<void> {
  try {
    const skillPath = resolve(projectRoot, '.agents/skills/bid-demo-system/SKILL.md');
    const currentText = await readFile(skillPath, 'utf8');
    const currentDigest = createHash('sha256').update(currentText).digest('hex');
    if (currentDigest !== input.context.skill.digest || currentText !== input.context.skill.text) {
      throw new Error('digest mismatch');
    }
  } catch {
    throw new AiTaskError('SOURCE_CHECK_FAILED', '当前项目技能缺失或已变化，请重新载入技能后再运行。');
  }
}

function getThreadId(result: unknown): string | null {
  if (!isRecord(result)) return null;
  const thread = isRecord(result.thread) ? result.thread : result;
  return typeof thread.id === 'string' && thread.id ? thread.id : null;
}

function getTurnId(result: unknown): string | null {
  if (!isRecord(result)) return null;
  const turn = isRecord(result.turn) ? result.turn : result;
  return typeof turn.id === 'string' && turn.id ? turn.id : null;
}

function readTextContent(result: Record<string, unknown> | null): string {
  if (!result || !Array.isArray(result.content)) return '';
  return result.content.flatMap((item) => isRecord(item) && item.type === 'text' && typeof item.text === 'string' ? [item.text] : []).join('\n');
}

type TurnWait =
  | { kind: 'completed'; turn: Record<string, unknown> }
  | { kind: 'cancelled' }
  | { kind: 'error'; error: Error };

async function waitForTurn(turn: TurnRecord, signal: AbortSignal): Promise<TurnWait> {
  if (signal.aborted) return { kind: 'cancelled' };
  let removeAbort: (() => void) | undefined;
  const outcome = new Promise<TurnWait>((resolveWait) => {
    const abort = () => resolveWait({ kind: 'cancelled' });
    signal.addEventListener('abort', abort, { once: true });
    removeAbort = () => signal.removeEventListener('abort', abort);
    void turn.completed.then(
      (result) => resolveWait({ kind: 'completed', turn: result }),
      (error: Error) => resolveWait({ kind: 'error', error }),
    );
  });
  const result = await outcome;
  removeAbort?.();
  return result;
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, makeError: () => Error): Promise<T> {
  return new Promise<T>((resolveValue, rejectValue) => {
    const timer = setTimeout(() => rejectValue(makeError()), timeoutMs);
    promise.then((value) => {
      clearTimeout(timer);
      resolveValue(value);
    }, (error) => {
      clearTimeout(timer);
      rejectValue(error);
    });
  });
}

function cancelledError(): AiTaskError {
  return new AiTaskError('TASK_CANCELLED', 'Codex 本轮任务已停止。');
}

function mapConnectionError(error: unknown): AiTaskError {
  if (error instanceof AiTaskError) return error;
  const message = error instanceof Error ? error.message : '';
  if (/auth|login|unauthorized|401/i.test(message)) return new AiTaskError('AUTH_REQUIRED', 'Codex 登录状态无效，请重新登录后再试。', true);
  if (error instanceof RpcRemoteError) {
    return new AiTaskError('CONNECTION_UNAVAILABLE', 'Codex app-server 拒绝了当前请求，请检查安装版本与协议支持。', true);
  }
  return new AiTaskError('CONNECTION_UNAVAILABLE', 'Codex app-server 暂时不可用，请检查安装、登录和连接状态。', true);
}

function safeErrorDetail(error: unknown): string {
  if (error instanceof AiTaskError) return error.message;
  if (error instanceof RpcRemoteError) return 'Codex app-server 协议初始化失败。';
  const message = error instanceof Error ? error.message : '';
  if (/ENOENT|not found/i.test(message)) return '未找到 Codex CLI；请安装 Codex 后重新检查连接。';
  if (/auth|login|unauthorized|401/i.test(message)) return 'Codex 未登录或授权已失效。';
  return '无法初始化 Codex app-server，请检查连接和版本。';
}

function emptyCapabilities(): AiCapabilities {
  return { streamText: false, resume: false, cancel: false, tools: false, structuredOutput: false, purposes: [] };
}

function byteLength(value: string): number {
  return new TextEncoder().encode(value).length;
}

function isRecord(value: unknown): value is Record<string, any> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}
