import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdir, readFile, readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { createHttpApp } from '../dist-server/http.js';
import { createAcpAdapter } from './ai/acp-adapter.mjs';
import { safeTraceSpan } from '../dist-server/run-trace.js';
import { canUseConnection } from '../dist-server/ai/agent-registry.js';
import { initializeStore } from '../dist-server/store/repository.js';
import { TaskService } from '../dist-server/tasks.js';
import { resolveConnection } from '../dist-server/connections.js';
import { workspaceConnectionId } from '../dist-server/settings.js';
import { credentialStore, createCredentialService } from '../dist-server/credentials.js';
import { AiTaskError } from '../dist-server/ai/contracts.js';
import { currentProfile, validatePlan } from '../dist-server/plans.js';
import { recoverScriptPublications, sourceBindingIssue } from '../dist-server/scripts.js';
import { recoverZipPublications } from '../dist-server/artifacts.js';
import { recoverAttachmentExtractions } from '../dist-server/services/artifact-jobs.js';
import { conversationInstruction } from '../dist-server/services/projects.js';
import { checkGeneratedSystem } from './generation-check.mjs';
import generationRules from '../shared/generation-rules.json' with { type: 'json' };

const applicationRoot = fileURLToPath(new URL('..', import.meta.url));
const skillRelativePath = '.agents/skills/bid-demo-system/SKILL.md';

async function loadFrontend(directory) {
  try {
    const html = await readFile(join(directory, 'index.html'), 'utf8');
    const names = new Set([...html.matchAll(/\b(?:src|href)="\/assets\/([A-Za-z0-9_-]+\.(?:js|css))"/g)].map((match) => match[1]));
    const assets = new Map(await Promise.all([...names].map(async (name) => [name, await readFile(join(directory, 'assets', name))])));
    const sampleDirectory = join(directory, 'voice-samples');
    const entries = await readdir(sampleDirectory, { withFileTypes: true }).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
      return [];
    });
    const audioNames = entries.filter((entry) => entry.isFile() && /^zh-CN-[A-Za-z]+Neural\.mp3$/.test(entry.name));
    const voiceSamples = new Map(await Promise.all(audioNames.map(async ({ name }) => [name, await readFile(join(sampleDirectory, name))])));
    return { html, assets, voiceSamples };
  } catch {
    return null;
  }
}

export async function createStudio({ dataRoot = process.env.DEMO_STUDIO_DATA_DIR || join(applicationRoot, '.studio'), ...options } = {}) {
  const dataDirectory = resolve(dataRoot);
  await mkdir(dataDirectory, { recursive: true });
  // 锁使用独立数据库，持有到服务关闭，避免同一数据根的进程互相当作重启遗留任务。
  const lease = new DatabaseSync(join(dataDirectory, 'instance.sqlite'));
  try {
    lease.exec('PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE;');
  } catch (error) {
    lease.close();
    if (error.errcode === 5) throw Object.assign(new Error('此数据目录已有工作台实例，请打开原实例。'), { code: 'STUDIO_BUSY' });
    throw error;
  }
  try {
    const studio = await setupStudio(dataDirectory, options);
    let closing;
    return { ...studio, close() { return closing ??= studio.close().finally(() => lease.close()); } };
  } catch (error) {
    lease.close();
    throw error;
  }
}

async function setupStudio(dataDirectory, { adapter: injectedAdapter, acpAdapter = createAcpAdapter(applicationRoot),
  credentialStorage = credentialStore, systemSourceBuilder, recordingOptions,
  systemGenerationCheck = checkGeneratedSystem, frontendDirectory = join(applicationRoot, 'dist') }) {
  const repository = await initializeStore(dataDirectory);
  // 在接收配置请求前重试，避免系统凭据操作受到 HTTP 就绪钩子时限影响。
  await createCredentialService(credentialStorage, repository).retryCleanup();
  const defaultConnection = injectedAdapter ? { id: 'codex-local', kind: 'codex', provider: 'codex', model: '' } : null;
  const runners = { ...(injectedAdapter ? { codex: injectedAdapter } : {}), 'api-key': acpAdapter, acp: acpAdapter };
  const managedRunners = [...new Set(Object.values(runners))];
  function runner(connection) {
    const selected = Object.hasOwn(runners, connection.kind) ? runners[connection.kind] : null;
    if (!selected) throw new AiTaskError('CAPABILITY_UNSUPPORTED', '此 AI 连接需要重新配置。');
    return selected;
  }
  const executeAdapter = {
    probe: (connection, options) => runner(connection).probe(connection, connection.kind === 'api-key' ? { full: true } : options),
    execute: (input, runtime) => runner(runtime.connection).execute(input, runtime),
  };
  const tools = { call: async () => ({ ok: false, error: { code: 'CAPABILITY_UNSUPPORTED', message: '当前工作台未开放此工具。' } }) };

  const tasks = new TaskService({
    adapter: executeAdapter,
    checkPlan(input, draft) {
      const projectId = input.projectId;
      const issues = validatePlan({ ...draft, profile: currentProfile(repository, projectId) });
      if (typeof draft.projectId === 'string' && draft.projectId !== projectId) {
        issues.push({ path: '/projectId', code: 'REFERENCE_MISSING', message: '方案项目编号应与当前项目一致。' });
      }
      if (input.purpose === 'plan') {
        const currentSourceId = repository.getProject(projectId)?.currentSourceId;
        const source = currentSourceId ? repository.getArtifact(currentSourceId, projectId) : null;
        const binding = source && sourceBindingIssue(draft, source.metadata);
        if (binding) issues.push(binding);
      }
      return issues;
    },
    async checkSystem(delivery, signal, uiPreset) {
      const issues = await systemGenerationCheck(delivery.project, signal, uiPreset, { requireMockPages: true });
      return issues.map(({ rule, page, element, reason, check }) => {
        const title = generationRules.find(({ id }) => id === rule)?.title || '生成校验';
        return {
          rule,
          key: JSON.stringify([rule, page, element, check ?? reason.replace(/^窄宽视口下，/, '')]),
          message: `${title}（${[page, element].filter(Boolean).join(' / ')}）${reason}`,
        };
      });
    },
    createRuntime: async (input) => {
      const projectRoot = repository.getProjectRoot(input.projectId);
      const task = repository.getTask(input.taskId);
      const id = task?.kind === 'script' ? task.connectionId
        : task?.connectionId ?? workspaceConnectionId(repository, repository.getProject(input.projectId)?.connectionId) ?? defaultConnection?.id;
      const connection = id ? repository.getConnection(id) : null;
      const resolved = connection ? resolveConnection(connection) : null;
      if (!resolved) throw new AiTaskError('CONNECTION_UNAVAILABLE', '请在「设置 → AI 连接」中选择可用连接。');
      if (resolved.kind === 'api-key' || (resolved.kind === 'acp' && resolved.authMethod === 'key')) {
        try { resolved.credential = connection.credentialRef ? await credentialStorage.get(connection.credentialRef) : null; }
        catch { throw new AiTaskError('CONNECTION_UNAVAILABLE', '无法读取 AI 连接的凭据。'); }
        if (!resolved.credential) throw new AiTaskError('AUTH_REQUIRED', '请先配置该 AI 连接的凭据。');
      }
      return { connection: resolved, projectRoot, tools,
        invalidateSession: (ref) => {
          const conversation = repository.getConversation(input.conversationId, input.projectId);
          if (conversation?.nativeSessionRef === ref) repository.saveConversation({
            ...conversation, nativeSessionRef: null, updatedAt: new Date().toISOString(),
          });
        },
        recordInput: (entry) => repository.appendAiInput(input.taskId, entry),
        recordTrace: (entry) => {
          try {
            const payload = safeTraceSpan(entry);
            if (!payload) return;
            repository.appendEvent({ taskId: input.taskId, type: 'trace.span', payload, createdAt: new Date().toISOString() });
          } catch {
            console.warn('运行轨迹写入失败。');
          }
        },
        priorSkill: (threadId, digest) => repository.priorAiSkill(input.projectId, input.conversationId, threadId, digest),
      };
    },
    onEvent: (taskId, event) => {
      const task = repository.getTask(taskId);
      if (!task) return;
      const now = new Date().toISOString();
      if (event.type === 'session.bound') {
        if (!task.conversationId) return;
        const conversation = repository.getConversation(task.conversationId, task.projectId);
        if (conversation) repository.saveConversation({ ...conversation, nativeSessionRef: event.nativeSessionRef, updatedAt: now });
        return;
      }
      const type = event.type === 'permission.requested' ? 'input.required' : event.type;
      const payload = event.type === 'message.delta' ? {
        text: event.text, ...(task.connectionId && repository.getConnection(task.connectionId)?.kind === 'acp' ? { showText: true } : {}),
      }
        : event.type === 'permission.requested' ? {
            requestId: event.requestId,
            description: event.description,
            options: event.options,
            choices: event.choices,
            questions: event.questions ?? [],
          }
          : event;
      repository.transaction((tx) => {
        if (event.type === 'permission.requested') {
          tx.saveTask({ ...task, state: 'waiting_input', phase: 'waiting_input', waitingInput: payload });
        }
        tx.appendEvent({ taskId, type, payload, createdAt: now });
      });
    },
  });

  const adapters = {
    defaultConnection,
    systemSourceBuilder,
    supportsConnection: (connection) => (Boolean(injectedAdapter) && connection.kind === 'codex_app_server') || canUseConnection(connection),
    closeProjectAi: async (projectId) => { await Promise.all(managedRunners.map((item) => item?.closeProject?.(projectId))); },
    getProjectRoot(projectId) { return repository.getProjectRoot(projectId); },
    async buildContext(project, _conversation, messages) {
      const skillText = await readFile(join(applicationRoot, skillRelativePath), 'utf8');
      let source;
      if (project.currentSourceId) {
        try { source = repository.getArtifactPath(project.id, project.currentSourceId)?.artifact; }
        catch { /* 当前文件不在安全读取范围内，生成任务仍可按确认范围重新构建。 */ }
      }
      return {
        instruction: conversationInstruction,
        brief: `${project.title}\n\n${project.brief}`,
        requirements: [],
        messages: messages.slice(-50).map(({ role, text }) => ({ role: role === 'assistant' ? 'assistant' : 'user', text })),
        fileIndex: source?.state === 'available' && source.kind === 'source'
          ? [{ artifactId: source.id, path: source.relativePath, bytes: source.bytes }] : [],
        attachmentIndex: repository.listArtifacts(project.id, 'attachment')
          .filter((artifact) => artifact.state === 'available' && artifact.taskId && repository.getTask(artifact.taskId)?.state === 'succeeded')
          .map((artifact) => ({ artifactId: artifact.id, path: artifact.relativePath, bytes: artifact.bytes,
            mime: artifact.mime, name: artifact.metadata?.name ?? artifact.id })),
        skill: { name: 'bid-demo-system', text: skillText, digest: createHash('sha256').update(skillText).digest('hex') },
        toolNames: ['get_demo_brief', 'load_bid_demo_system_skill', 'get_current_source'],
      };
    },
  };

  recoverAttachmentExtractions(repository);
  recoverScriptPublications(repository);
  recoverZipPublications(repository, 'source', (task) => task.kind === 'ai',
    'AI 任务因工作台重启中断，请重新发起任务。');
  const deferredDirectories = repository.migrateProjectDirectories();
  if (deferredDirectories) console.warn(`有 ${deferredDirectories} 个项目目录待迁移，保留原目录并在下次启动重试。`);
  const app = createHttpApp({ repository, tasks, adapters, credentialStorage, recordingOptions,
    connectionProbes: { ...(injectedAdapter ? { codex_app_server: executeAdapter } : {}), api_key: executeAdapter, acp: executeAdapter } });
  // 与进程内 API 固定在同一版本，构建中的磁盘更新在下次启动时加载。
  const frontend = await loadFrontend(frontendDirectory);
  app.get('/', async (_request, reply) => {
    if (frontend) return reply.type('text/html; charset=utf-8').send(frontend.html);
    return reply.code(503).type('text/plain; charset=utf-8').send('前端资源不可用，请先构建并重新启动工作台。');
  });
  app.get('/assets/:asset', async (request, reply) => {
    const { asset } = request.params;
    const bytes = frontend?.assets.get(asset);
    if (!bytes) return reply.code(404).send({ error: { code: 'VALIDATION_FAILED', message: '未找到资源。', retryable: false } });
    const contentType = asset.endsWith('.js') ? 'text/javascript; charset=utf-8' : 'text/css; charset=utf-8';
    return reply.type(contentType).send(bytes);
  });
  app.get('/voice-samples/:sample', async (request, reply) => {
    const bytes = frontend?.voiceSamples.get(request.params.sample);
    if (!bytes) return reply.code(404).send({ error: { code: 'VALIDATION_FAILED', message: '未找到试听音频。', retryable: false } });
    return reply.type('audio/mpeg').send(bytes);
  });
  return {
    app,
    repository,
    tasks,
    listen(port) { return app.listen({ port, host: '127.0.0.1' }); },
    async close() {
      try {
        await app.close();
      } finally {
        try { await Promise.all(managedRunners.map((item) => item?.close?.())); }
        finally { repository.close(); }
      }
    },
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let studio;
  const port = Number(process.env.DEMO_STUDIO_PORT || 17860);
  try {
    studio = await createStudio();
    const url = await studio.listen(port);
    let closing;
    const close = () => {
      closing ??= studio.close().catch(() => {
        console.error('工作台未能完整关闭。');
        process.exitCode = 1;
      });
    };
    process.on('SIGINT', close);
    process.on('SIGTERM', close);
    console.log('AI Demo Studio 已启动：' + url);
    if (process.platform === 'win32' && process.env.DEMO_STUDIO_OPEN === '1') {
      const browser = spawn('explorer.exe', [url], { windowsHide: true, stdio: 'ignore', detached: true });
      browser.on('error', () => console.warn('浏览器未能自动打开，请访问上方地址。'));
      browser.unref();
    }
  } catch (error) {
    console.error(error.code === 'EADDRINUSE'
      ? `工作台端口 ${port} 已占用。若工作台已在运行，可打开 http://127.0.0.1:${port}。其他情况下请释放端口后重试。`
      : `工作台服务启动失败。 ${error.message}`);
    await studio?.close().catch(() => {});
    process.exitCode = 1;
  }
}
