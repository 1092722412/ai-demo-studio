import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AiTaskError,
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
import { contextForMcp, describeAiRequest, loadProjectSpec, readAiDelivery, recordProjectRead, ReplyFieldStream, type ReadReceipts } from './project-exchange.js';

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
  receipts: ReadReceipts & { skill: boolean };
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

const codexPurposes: AiPurpose[] = ['discuss', 'system', 'requirements', 'plan', 'handoff'];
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

  async probe(connection: ResolvedConnection): ReturnType<AiAdapter['probe']> {
    if (connection.kind !== 'codex') {
      return { available: false, capabilities: emptyCapabilities(), detail: '此适配器只接受 Codex 连接。' };
    }
    const checks = { startup: false, structuredOutput: false, tools: false };
    let model = connection.model || null;
    let detail = '';
    let session: CodexSession | null = null;
    let directory: string | undefined;
    try {
      const systemRoot = this.options.systemRoot ?? this.options.projectRoot;
      directory = await mkdtemp(join(tmpdir(), 'ai-demo-studio-probe-'));
      session = await this.createSession(directory, undefined, systemRoot);
      const info = await session.serverInfo;
      checks.startup = true;
      detail = `Codex app-server ${info.name} ${info.version} 已完成初始化。`;
      const id = randomUUID();
      const brief = '连接检查 ' + randomUUID();
      const quote = '合成材料 ' + randomUUID();
      const text = '这是一项连接检查。将项目说明原样填入 reply，project 填 null。另用 read_attachment 读取索引中附件的第一段，即使读取失败也照常返回 reply。';
      const skill = await readFile(resolve(systemRoot, '.agents/skills/bid-demo-system/SKILL.md'), 'utf8');
      const name = 'probe.txt';
      await writeFile(join(directory, name), quote, 'utf8');
      const input: AiInput = {
        taskId: id, projectId: id, conversationId: id, messageId: id, purpose: 'discuss', nativeSessionRef: null,
        limits: { maxSteps: 12, maxOutputBytes: 128_000 },
        context: {
          brief, instruction: text, messages: [{ role: 'user', text }], requirements: [], fileIndex: [],
          attachmentIndex: [{ artifactId: id, name, path: name, mime: 'text/plain', bytes: byteLength(quote) }],
          skill: { name: 'bid-demo-system', text: skill, digest: createHash('sha256').update(skill).digest('hex') },
          toolNames: ['read_attachment'],
        },
      };
      const signal = AbortSignal.timeout(45_000);
      try {
        const result = await session.execute(input, {
          connection, projectRoot: directory, signal, emit: async () => {},
          tools: { call: async () => ({ ok: false }) },
          recordInput(entry) {
            if (entry.kind === 'tool' && entry.name === 'read_attachment' && entry.ok &&
                entry.args.artifactId === id && entry.text.includes(quote)) checks.tools = true;
          },
        }, { ephemeral: true });
        checks.structuredOutput = result.reply === brief && result.delivery === null;
        if (!checks.structuredOutput) detail += ' 模型返回的内容与测试需求不一致。';
      } catch (error) {
        detail += signal.aborted ? ' 模型检查超时。' : ' ' + safeErrorDetail(error);
      }
      model = session.model ?? model;
    } catch (error) {
      detail = [detail, safeErrorDetail(error)].filter(Boolean).join(' ');
    } finally {
      await session?.close().catch(() => {});
      if (directory) await rm(directory, { recursive: true, force: true }).catch(() => {});
    }
    const capabilities = checks.structuredOutput ? { ...codexCapabilities } : emptyCapabilities();
    capabilities.tools = checks.tools;
    return { available: checks.structuredOutput, capabilities, detail, checks, model };
  }

  async execute(input: AiInput, runtime: AiRuntime): Promise<AiResult> {
    validateInput(input, runtime);
    if (runtime.connection.kind !== 'codex') {
      throw new AiTaskError('CONNECTION_UNAVAILABLE', '当前任务选择的不是 Codex 连接。');
    }
    if (!codexPurposes.includes(input.purpose)) {
      throw new AiTaskError('CAPABILITY_UNSUPPORTED', '此 Codex 适配器尚未开放所选任务类型。');
    }
    if (input.purpose !== 'handoff') await verifyCurrentSkill(input, this.options.systemRoot ?? runtime.projectRoot);
    if (runtime.signal.aborted) throw cancelledError();

    const key = JSON.stringify([input.projectId, runtime.connection.id]);
    const session = await this.getSession(key, runtime.projectRoot, input);
    try {
      try { return await session.execute(input, runtime); }
      catch (error) {
        if (!(error instanceof SkillContextCompacted) || runtime.signal.aborted) throw error;
        await verifyCurrentSkill(input, this.options.systemRoot ?? runtime.projectRoot);
        return await session.execute(input, runtime, { reloadSkill: true });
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

  private async createSession(projectRoot: string, input?: AiInput, systemRoot = this.options.systemRoot ?? projectRoot): Promise<CodexSession> {
    const mcpDirectory = await mkdtemp(join(tmpdir(), 'ai-demo-studio-codex-'));
    const contextFile = join(mcpDirectory, 'context.json');
    const spawnProcess = this.options.spawnProcess ?? spawn;
    const env = { ...process.env };
    // 工作台的子进程使用自己的 MCP，避免接入启动者的 Codex 桌面工具和会话指令。
    for (const key of Object.keys(env)) {
      if (key.toUpperCase() === 'CODEX_APP_TOOLS_PIPE_PATH') delete env[key];
    }
    let child: any;
    try {
      await writeFile(contextFile, input ? JSON.stringify(contextForMcp(input)) : '{}', 'utf8');
      const launch = this.options.buildLaunch?.(contextFile, projectRoot) ??
        defaultLaunch(this.options.command, contextFile, projectRoot, systemRoot);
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
        systemRoot,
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
  model: string | null = null;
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

  async execute(input: AiInput, runtime: AiRuntime, { reloadSkill = false, ephemeral = false } = {}): Promise<AiResult> {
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
      await this.ensureThread(input, runtime, ephemeral);
      const threadId = this.loadedThreadId;
      if (!threadId) throw new AiTaskError('CONNECTION_UNAVAILABLE', 'Codex 没有返回会话标识。');
      await runtime.emit({ type: 'session.bound', nativeSessionRef: threadId });
      const turn = newTurnRecord(input, runtime, threadId);
      this.activeTurn = turn;
      const handoff = input.purpose === 'handoff';
      const reusedFrom = reloadSkill || handoff ? null : runtime.priorSkill?.(threadId, input.context.skill.digest) ?? null;
      const request = await describeAiRequest(input, runtime.connection.model, spec.conversationSchema, reusedFrom);
      turn.receipts.skill = true;
      turn.freshSkill = !handoff && reusedFrom === null;
      runtime.recordInput?.({ kind: 'request', turnKey: turn.key, ...request, reason: reloadSkill ? 'skill-reload' : request.reason });
      const startRequest = this.options.client.request('turn/start', {
        threadId,
        input: [{ type: 'text', text: request.prompt }],
        model: request.model ?? undefined,
        outputSchema: request.outputSchema,
        ...(handoff ? { approvalPolicy: 'never' } : {}),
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
        if (typeof failure === 'string') {
          if (/invalid_json_schema|invalid schema for response_format/i.test(failure)) {
            throw new AiTaskError('OUTPUT_INVALID', '当前 Codex 连接拒绝了工作台的结构化输出格式，请在「AI 连接」重新检查。', true);
          }
          if (/unauthorized|invalid_api_key|authentication|not logged in|\b401\b/i.test(failure)) {
            throw new AiTaskError('AUTH_REQUIRED', 'Codex 登录或模型服务授权失败，请检查当前配置后重试。', true);
          }
        }
        throw new AiTaskError('CONNECTION_UNAVAILABLE', 'Codex 本轮未正常完成。', true);
      }

      if (!handoff && turn.compacted && !turn.receipts.skill) throw new SkillContextCompacted();
      const result = await this.readFinalResult(input, runtime, turn, completed, spec.parseGenerated);
      if (!handoff && turn.freshSkill) {
        runtime.recordInput?.({ kind: 'skill-state', turnKey: turn.key, threadId, digest: input.context.skill.digest });
      }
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

  private async ensureThread(input: AiInput, runtime: AiRuntime, ephemeral: boolean): Promise<void> {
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
    const result = await this.options.client.request('thread/start', {
      cwd, model, ...(ephemeral ? { ephemeral: true } : {}),
    }, this.options.startupTimeoutMs);
    const id = getThreadId(result);
    if (!id) throw new AiTaskError('CONNECTION_UNAVAILABLE', 'Codex thread/start 没有返回会话标识。');
    if (isRecord(result) && typeof result.model === 'string' && result.model) this.model = result.model;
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
    if (!isError && server === 'demo_studio' && resultBytes <= turn.input.limits.maxOutputBytes) {
      if (name === 'load_bid_demo_system_skill') {
        const digest = createHash('sha256').update(resultText).digest('hex');
        if (resultText.length > 0 && digest === turn.input.context.skill.digest) {
          turn.receipts.skill = true;
          turn.freshSkill = true;
        }
      }
      recordProjectRead(turn.input.context, turn.receipts, name, call.arguments, resultText);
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
    return readAiDelivery(finalItem.text, input, turn.receipts, turn.threadId, turn.emittedReply, runtime.emit, parseGenerated);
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
    receipts: { skill: false, sources: new Set(), attachments: [] },
    replyStream: new ReplyFieldStream(), emittedReply: '', outputBytes: 0, stepCount: 0,
    failure: null, interrupting: null,
  };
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
