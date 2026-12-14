import { agent, ndJsonStream, PROTOCOL_VERSION, RequestError } from '@agentclientprotocol/sdk';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { mkdir, realpath } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { AiTaskError } from '../../dist-server/ai/contracts.js';
import { compatibleApis } from '../../dist-server/ai/model-providers.js';

const config = JSON.parse(process.env.STUDIO_PI_SESSION || '{}');
delete process.env.STUDIO_PI_SESSION;
const refPrefix = 'pi-acp:';
let current;

const app = agent({ name: 'AI Demo Studio Pi' })
  .onRequest('initialize', () => ({
    protocolVersion: PROTOCOL_VERSION,
    agentCapabilities: { loadSession: true },
    agentInfo: { name: 'studio-pi', title: 'AI Demo Studio Pi', version: '1.0.0' },
  }))
  .onRequest('session/new', async ({ params }) => {
    current = await openSession(params);
    return { sessionId: current.id };
  })
  .onRequest('session/load', async ({ params }) => {
    current = await openSession(params, params.sessionId);
    return {};
  })
  .onRequest('session/prompt', async ({ params, client }) => {
    if (!current || params.sessionId !== current.id) throw RequestError.sessionNotFound(params.sessionId);
    if (current.running) throw RequestError.invalidRequest();
    current.running = true;
    try {
      return await prompt(current, params.prompt, client);
    } finally {
      current.running = false;
    }
  })
  .onNotification('session/cancel', async ({ params }) => {
    if (current?.id !== params.sessionId || !current.running) return;
    current.cancelled = true;
    await current.session.abort();
  });

const rpc = app.connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)));
process.stdin.once('end', () => {
  rpc.close();
  current?.session.dispose();
  void current?.mcp?.close().catch(() => {});
});

async function openSession({ mcpServers }, sessionId) {
  try {
    const sdk = await import('@earendil-works/pi-coding-agent');
    const { ModelRuntime, SettingsManager, SessionManager, DefaultResourceLoader } = sdk;
    const projectRoot = await realpath(config.projectRoot);
    const directory = await sessionPath(projectRoot, config.connection.id, config.conversationId);
    const options = { cwd: projectRoot, agentDir: directory };
    const settingsManager = SettingsManager.inMemory();
    settingsManager.setRetryEnabled(false);
    const resourceLoader = new DefaultResourceLoader({
      ...options, settingsManager, noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true,
      noContextFiles: true, extensionsOverride: (base) => ({ ...base, extensions: [] }),
      systemPrompt: '你是 AI Demo Studio 的项目助手。请按工作台任务使用受控工具，并遵循本轮交付要求。',
    });
    await resourceLoader.reload();
    const modelRuntime = await ModelRuntime.create({
      modelsPath: null, authPath: join(directory, 'auth.json'), allowModelNetwork: false, refreshOnCreate: false,
    });
    const model = await selectModel(modelRuntime, config.connection);
    const sessionManager = await openSessionFile(SessionManager, projectRoot, directory, sessionId);
    const server = mcpServers.find(({ name }) => name === 'demo_studio');
    let mcp;
    let session;
    try {
      if (server) {
        mcp = new Client({ name: 'studio-pi', version: '1.0.0' });
        await mcp.connect(new StdioClientTransport({
          command: server.command, args: server.args, cwd: projectRoot,
          env: Object.fromEntries(server.env.map(({ name, value }) => [name, value])),
          stderr: 'ignore',
        }));
      }
      const { tools } = mcp ? await mcp.listTools() : { tools: [] };
      const customTools = tools.map(({ name, description, inputSchema }) => ({
        name, label: description || name, description: description || name, parameters: inputSchema,
        async execute(callId, args, signal) {
          const result = await mcp.callTool({ name, arguments: args }, undefined, { signal });
          if (signal?.aborted) throw new Error('任务已停止。');
          if (Buffer.byteLength(JSON.stringify(result.content)) > config.maxOutputBytes) {
            throw new Error('Pi 工具返回内容超过大小限制。');
          }
          if (result.isError) {
            const reason = result.content[0];
            throw new Error(name === 'submit_requirements' && reason?.type === 'text' ? reason.text : '项目工具调用失败。');
          }
          return { content: result.content, details: null };
        },
      }));
      ({ session } = await sdk.createAgentSession({
        ...options, modelRuntime, model, sessionManager, resourceLoader, settingsManager, customTools, noTools: 'builtin',
      }));
      const enabled = session.getActiveToolNames();
      if (enabled.length !== customTools.length || enabled.some((name) => !customTools.some((tool) => tool.name === name))) {
        throw new AiTaskError('CONNECTION_UNAVAILABLE', 'Pi 启用的工具与工作台允许列表不一致。');
      }
      const file = sessionManager.getSessionFile();
      if (!file) throw new AiTaskError('CONNECTION_UNAVAILABLE', 'Pi 未建立会话文件。');
      return { id: refPrefix + basename(file), session, mcp };
    } catch (error) {
      session?.dispose();
      await mcp?.close().catch(() => {});
      throw error;
    }
  } catch (error) {
    throw rpcError(error);
  }
}

async function prompt(state, content, client) {
  const { session, id } = state;
  let finalMessage;
  let exceeded = false;
  let turns = 0;
  let outputBytes = 0;
  let updates = Promise.resolve();
  const update = (value) => {
    updates = updates.then(() => client.notify('session/update', { sessionId: id, update: value }));
    void updates.catch(() => {});
  };
  const unsubscribe = session.subscribe((event) => {
    if (state.cancelled || exceeded) return;
    if (event.type === 'message_update' && event.assistantMessageEvent.type === 'text_delta') {
      outputBytes += Buffer.byteLength(event.assistantMessageEvent.delta);
    }
    if (event.type === 'turn_start') turns += 1;
    if (turns > config.maxSteps || outputBytes > config.maxOutputBytes) {
      exceeded = true;
      void session.abort().catch(() => {});
    } else if (event.type === 'message_end' && event.message.role === 'assistant') {
      finalMessage = event.message;
    } else if (event.type === 'tool_execution_start') {
      update({ sessionUpdate: 'tool_call', toolCallId: event.toolCallId, title: event.toolName, status: 'in_progress' });
    } else if (event.type === 'tool_execution_end') {
      update({ sessionUpdate: 'tool_call_update', toolCallId: event.toolCallId, status: event.isError ? 'failed' : 'completed' });
    }
  });
  try {
    await session.prompt(content.filter(({ type }) => type === 'text').map(({ text }) => text).join('\n'));
    if (state.cancelled) return { stopReason: 'cancelled' };
    if (exceeded) throw new AiTaskError('LIMIT_EXCEEDED', 'Pi 超过本轮执行或输出上限。');
    if (finalMessage?.stopReason === 'error') throw modelError(finalMessage.errorMessage ?? '');
    if (finalMessage?.stopReason === 'aborted') return { stopReason: 'cancelled' };
    if (finalMessage?.stopReason === 'length') throw new AiTaskError('LIMIT_EXCEEDED', '模型在完成交付前达到输出上限。');
    const text = finalMessage?.content.filter((part) => part.type === 'text').map((part) => part.text).join('');
    // 结构化工具已提交时，模型可直接结束，由适配器判断是否已有可用候选。
    for (const chunk of text?.match(/[\s\S]{1,8192}/gu) ?? []) {
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: chunk } });
    }
    await updates;
    return { stopReason: 'end_turn' };
  } catch (error) {
    if (state.cancelled) return { stopReason: 'cancelled' };
    throw rpcError(error);
  } finally {
    unsubscribe();
  }
}

function modelError(message) {
  if (/\b(401|403)\b|invalid[_ ]api[_ ]key|unauthorized/i.test(message)) {
    return new AiTaskError('AUTH_REQUIRED', 'Pi 模型认证失败，请检查 API Key 和服务权限。');
  }
  if (/\bmodel[_ -]not[_ -]found\b|\bmodel\b[^\r\n]{0,120}(?:does not exist|not found|not available|not supported)|模型(?:不存在|不可用|不支持)/i.test(message)) {
    return new AiTaskError('CAPABILITY_UNSUPPORTED', '该服务下的模型不可用，请核对模型 ID 及账号权限。');
  }
  return new AiTaskError('CONNECTION_UNAVAILABLE', 'Pi 模型请求失败，请检查服务地址、模型及服务状态。', true);
}

function rpcError(error) {
  if (error instanceof RequestError) return error;
  const failure = error instanceof AiTaskError ? error : new AiTaskError('CONNECTION_UNAVAILABLE', 'Pi 执行失败，请检查连接、模型及服务地址。');
  return new RequestError(-32099, failure.message, { studioPiCode: failure.code, retryable: failure.retryable });
}

async function sessionPath(projectRoot, connectionId, conversationId) {
  if (![connectionId, conversationId].every((id) => /^[a-z0-9-]+$/i.test(id))) {
    throw new AiTaskError('VALIDATION_FAILED', 'Pi 会话标识无效。');
  }
  const directory = join(projectRoot, '.pi-acp-sessions', connectionId, conversationId);
  await mkdir(directory, { recursive: true });
  if (await realpath(directory) !== directory) throw new AiTaskError('SOURCE_CHECK_FAILED', 'Pi 会话目录超出项目范围。');
  return directory;
}

async function openSessionFile(SessionManager, projectRoot, directory, sessionId) {
  if (!sessionId) return SessionManager.create(projectRoot, directory);
  const ref = sessionId.slice(refPrefix.length);
  if (!sessionId.startsWith(refPrefix) || !/^[a-z0-9_.-]+\.jsonl$/i.test(ref)) {
    throw RequestError.sessionNotFound(sessionId);
  }
  const file = join(directory, ref);
  const actual = await realpath(file).catch((error) => { if (error.code !== 'ENOENT') throw error; return null; });
  if (!actual) throw RequestError.sessionNotFound(sessionId);
  if (actual !== file) throw new AiTaskError('SOURCE_CHECK_FAILED', 'Pi 会话文件超出项目范围。');
  return SessionManager.open(file, directory, projectRoot);
}

async function selectModel(runtime, { provider, model, baseUrl, credential }) {
  if (!model?.trim()) throw new AiTaskError('VALIDATION_FAILED', '请填写 Pi 连接的模型名称。');
  if (!credential) throw new AiTaskError('AUTH_REQUIRED', '请先配置 Pi 连接的 API Key。');
  const builtin = runtime.getModel(provider, model);
  if (!baseUrl && builtin) {
    await runtime.setRuntimeApiKey(provider, credential);
    return builtin;
  }
  // 目录外的模型也可手填 ID。使用所选服务的原生协议，保留旧兼容地址的调用方式。
  const customApi = compatibleApis.get(provider);
  const defaults = baseUrl || customApi ? [] : runtime.getModels(provider);
  const fallback = defaults.find((entry) => entry.api === 'openai-completions') ?? defaults[0];
  const url = baseUrl || fallback?.baseUrl;
  if (!url) throw new AiTaskError('VALIDATION_FAILED', '该模型需要填写服务地址。');
  const providerId = builtin ? provider : 'studio-compatible';
  runtime.registerProvider(providerId, {
    baseUrl: url.replace(/\/+$/, ''), api: customApi ?? builtin?.api ?? fallback?.api ?? 'openai-completions',
    apiKey: 'STUDIO_PI_CONNECTION_KEY',
    models: [{
      id: model, name: model, input: ['text'], reasoning: builtin?.reasoning ?? false,
      cost: builtin?.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: builtin?.contextWindow ?? 64_000, maxTokens: builtin?.maxTokens ?? 8_192,
      ...(builtin?.compat ? { compat: builtin.compat } : {}),
    }],
  });
  await runtime.setRuntimeApiKey(providerId, credential);
  const selected = runtime.getModel(providerId, model);
  if (!selected) throw new AiTaskError('VALIDATION_FAILED', 'Pi 无法加载所选模型。');
  return selected;
}
