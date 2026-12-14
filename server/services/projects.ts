import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { AiInput, AiInputEntry, AiPurpose, ContextBundle, ResolvedConnection, SystemDelivery, ToolCallContext } from '../ai/contracts.js';
import { AiTaskError } from '../ai/contracts.js';
import type {
  ArtifactRecord,
  ConnectionRecord,
  ConversationRecord,
  MessageRecord,
  ProjectRecord,
  StudioRepository,
  TaskRecord,
} from '../store/repository.js';
import type { TaskService, TaskState } from '../tasks.js';
import { artifactAvailability, createArtifactService } from '../artifacts.js';
import { checkRenderManifest, invalidatePlan, PlanError, planObject } from '../plans.js';
import { buildSystemSource } from '../system-source.js';
import { availableFile, isMediaTask, retryableCaptureRender } from '../media.js';
import type { RenderManifest } from '../media-timeline.js';
import { applyScopeAnalysis, applyStoryboardFeedback, confirmedScope, latestScopeBatch, scopeToken as scopeEditToken, sourceScope,
  storyboardToken, validatedPreviewTargets } from '../scope.js';
import type { ScopeItem } from '../store/repository.js';
import { projectTemplateScope, resolveDemoUiSnapshot } from '../demo-ui-presets.js';
import { parseDemoUiPreset, parseDemoUiSnapshot } from '../../shared/demo-ui-presets.mjs';
import { operationSourceBinding } from '../operation-plans.js';
import { workspaceConnectionId, validateSettings } from '../settings.js';

const activeStates = new Set(['queued', 'running', 'waiting_input', 'cancelling']);
const supportedPurposes = new Set<AiPurpose>(['discuss', 'requirements', 'system', 'plan', 'handoff']);
type Playback = { videoArtifactId: string; timeMs: number };
const canPublishSystem = (purpose: string | null | undefined) => purpose === 'discuss' || purpose === 'system';
export const conversationInstruction = '依据项目描述、参考材料和本轮反馈，回答问题或生成可预览的系统。沿用用户在对话中已决定的内容。';

export type HttpServiceError = Error & {
  code: string;
  statusCode: number;
  field?: string;
  retryable?: boolean;
  taskId?: string;
};

export type ProjectAdapterContext = {
  defaultConnection?: ResolvedConnection | null;
  supportsConnection?: (connection: ConnectionRecord) => boolean;
  getProjectRoot?: (projectId: string) => string;
  skill?: { name: string; text: string; digest: string };
  systemSourceBuilder?: typeof buildSystemSource;
  closeProjectAi?: (projectId: string) => Promise<void>;
  buildContext?: (project: ProjectRecord, conversation: ConversationRecord, messages: MessageRecord[]) => AiInput['context'] | Promise<AiInput['context']>;
  tools?: { call(name: string, args: unknown, context: ToolCallContext): Promise<{ ok: boolean; data?: unknown; error?: { code: string; message: string } }> };
};

export type ProjectsService = ReturnType<typeof createProjectsService>;

type OperationPlanInput = {
  source: NonNullable<ContextBundle['sourceBinding']>;
  featureId?: string;
  currentPlan?: Record<string, unknown>;
  instruction: string;
};
type OperationPlanRequest = OperationPlanInput & {
  requestId: string;
  editToken?: string;
  assertCurrent(repository: StudioRepository): void;
  apply(repository: StudioRepository, draft: Record<string, unknown>): void;
};

export function createProjectsService(
  repository: StudioRepository,
  tasks: TaskService,
  adapters: ProjectAdapterContext = {},
  retirePreview?: (projectId: string, force?: boolean) => Promise<void>,
  closeProjectStudio?: (projectId: string) => Promise<void>,
) {
  const defaultConnection = adapters.defaultConnection === undefined ? {
    id: 'codex-local', kind: 'codex', provider: 'codex', model: '',
  } as const : adapters.defaultConnection;
  const historicalConnectionId = defaultConnection?.id ?? 'codex-local';
  const supportsConnection = adapters.supportsConnection ?? ((connection: ConnectionRecord) => connection.kind === 'codex_app_server');
  const deletingProjects = new Set<string>();
  if (defaultConnection) ensureDefaultConnection(repository, defaultConnection);
  const artifacts = createArtifactService(repository);

  const service = {
    assertNotDeleting(projectId: string) {
      if (deletingProjects.has(projectId)) throw httpError('RESOURCE_BUSY', 409, '项目正在删除。');
    },
    defaultConnectionId: defaultConnection?.id,
    createProject(body: unknown) {
      const input = asRecord(body);
      const title = requiredText(input.title, 'title', 80);
      const brief = requiredText(input.brief, 'brief', 12_000);
      const template = input.template === undefined ? null : planObject(input.template);
      const uiPreset = parseDemoUiPreset(template?.uiPreset);
      if (input.template !== undefined && (!template || !uiPreset || !template.recording
        || Object.keys(template).some((key) => key !== 'uiPreset' && key !== 'recording'))) {
        throw httpError('VALIDATION_FAILED', 422, '项目模板格式无效。', 'template');
      }
      const recording = template ? validateSettings(template.recording) : null;
      const inheritConnection = input.connectionId === undefined;
      const connectionId = workspaceConnectionId(repository, optionalId(input.connectionId, 'connectionId'));
      if (inheritConnection && !connectionId && !defaultConnection) {
        throw httpError('CONNECTION_UNAVAILABLE', 503, '请先在「设置 → AI 连接」中选择工作台使用的连接。');
      }
      if (connectionId) {
        const connection = repository.getConnection(connectionId);
        if (inheritConnection && (!connection?.enabled || !supportsConnection(connection))) {
          throw httpError('CONNECTION_UNAVAILABLE', 503, '工作台的 AI 连接不可用，请在「设置 → AI 连接」中重新选择。');
        }
        if (!connection) throw httpError('VALIDATION_FAILED', 422, '找不到此连接。', 'connectionId');
      }
      const now = new Date().toISOString();
      const project: ProjectRecord = {
        id: `p-${randomUUID()}`, title, brief, stage: 'requirements', connectionId,
        currentSourceId: null, currentVideoId: null, createdAt: now, updatedAt: now,
      };
      repository.transaction((tx) => {
        tx.saveProject(project);
        if (uiPreset && recording) {
          const scope = projectTemplateScope(project.id);
          const { editToken } = tx.ensureSettings(scope);
          if (!tx.compareAndSaveSettings({ scope, expectedEditToken: editToken, values: { uiPreset, recording }, updatedAt: now }).saved) {
            throw httpError('EDIT_CONFLICT', 409, '无法应用项目模板，请重试。');
          }
        }
        if (input.scopeReview === true) tx.saveScope(project.id, { items: [], confirmedToken: null });
      });
      return projectDto(repository, project, historicalConnectionId);
    },

    listProjects() {
      return repository.listProjects().map((project) => projectDto(repository, project, historicalConnectionId));
    },

    getProject(projectId: string) {
      const project = repository.getProject(projectId);
      if (!project) throw httpError('VALIDATION_FAILED', 404, '找不到此项目。');
      return projectDto(repository, project, historicalConnectionId);
    },

    async deleteProject(projectId: string) {
      const current = repository.getProject(projectId);
      if (!current) throw httpError('VALIDATION_FAILED', 404, '找不到此项目。');
      if (deletingProjects.has(projectId) || repository.listTasks(projectId).some((task) => activeStates.has(task.state))) {
        throw httpError('RESOURCE_BUSY', 409, '项目有任务正在执行，暂时不能删除。');
      }
      deletingProjects.add(projectId);
      try {
        await closeProjectStudio?.(projectId);
        await retirePreview?.(projectId, true);
        await adapters.closeProjectAi?.(projectId);
        if (repository.listTasks(projectId).some((task) => activeStates.has(task.state))) {
          throw httpError('RESOURCE_BUSY', 409, '项目有任务正在执行，暂时不能删除。');
        }
        await repository.deleteProject(projectId);
      } finally {
        deletingProjects.delete(projectId);
      }
    },

    updateProject(projectId: string, body: unknown) {
      const current = repository.getProject(projectId);
      if (!current) throw httpError('VALIDATION_FAILED', 404, '找不到此项目。');
      if (repository.listTasks(projectId).some((task) => activeStates.has(task.state))) {
        throw httpError('RESOURCE_BUSY', 409, '项目有任务正在执行，暂时不能修改。');
      }
      const input = asRecord(body);
      const title = input.title === undefined ? current.title : requiredText(input.title, 'title', 80);
      const brief = input.brief === undefined ? current.brief : requiredText(input.brief, 'brief', 12_000);
      let connectionId = current.connectionId;
      if (input.connectionId !== undefined) {
        connectionId = optionalId(input.connectionId, 'connectionId');
        if (workspaceConnectionId(repository, connectionId) !== connectionId) {
          throw httpError('EDIT_CONFLICT', 409, '所有项目统一使用工作台连接，请在「设置 → AI 连接」中切换。');
        }
        if (connectionId && !repository.getConnection(connectionId)) {
          throw httpError('VALIDATION_FAILED', 422, '找不到此连接。', 'connectionId');
        }
      }
      const updated = repository.transaction((tx) => {
        const updatedAt = new Date().toISOString();
        const scopeChanged = brief !== current.brief;
        if (scopeChanged) {
          tx.clearRequirementConfirmations(projectId);
          invalidatePlan(tx, projectId, updatedAt);
        }
        const selectedConnection = connectionId ?? defaultConnection?.id;
        if (selectedConnection && selectedConnection !== (current.connectionId ?? defaultConnection?.id)) {
          tx.saveConversation({ id: 'c-' + randomUUID(), projectId, connectionId: selectedConnection,
            nativeSessionRef: null, contextSummary: null, createdAt: updatedAt, updatedAt });
        }
        return tx.updateProject({ ...current, title, brief, connectionId,
          stage: scopeChanged ? 'requirements' : current.stage, updatedAt });
      });
      return projectDto(repository, updated, historicalConnectionId);
    },

    listMessages(projectId: string, query: URLSearchParams) {
      const project = repository.getProject(projectId);
      if (!project) throw httpError('VALIDATION_FAILED', 404, '找不到此项目。');
      const conversationId = query.get('conversationId') || currentConversation(repository, project, historicalConnectionId);
      if (!conversationId) return { items: [], nextAfterId: null };
      const conversation = repository.getConversation(conversationId, projectId);
      if (!conversation) throw httpError('VALIDATION_FAILED', 404, '找不到此项目的对话。');
      const afterId = query.get('afterId');
      const limit = parseLimit(query.get('limit'), 50, 200);
      const items = !afterId && query.get('recent') === 'true'
        ? repository.listRecentMessages(conversation.id, limit)
        : repository.listMessages(conversation.id, afterId, limit);
      const playbackByTask = new Map<string, Playback | undefined>();
      return { conversationId, items: items.map((item) => {
        if (!item.taskId) return item;
        if (!playbackByTask.has(item.taskId)) {
          const task = repository.getTask(item.taskId);
          playbackByTask.set(item.taskId, task?.purpose === 'handoff' ? planObject(task.request)?.playback as Playback | undefined : undefined);
        }
        const playback = playbackByTask.get(item.taskId);
        return playback ? { ...item, playback } : item;
      }), nextAfterId: items.at(-1)?.id ?? null };
    },

    async postMessage(projectId: string, body: unknown, operation?: OperationPlanRequest, retryOf?: string): Promise<ReturnType<typeof acceptedTask>> {
      service.assertNotDeleting(projectId);
      const project = repository.getProject(projectId);
      if (!project) throw httpError('VALIDATION_FAILED', 404, '找不到此项目。');
      const input = asRecord(body);
      const requestId = requiredId(input.requestId, 'requestId', 128);
      if (input.retryScopeTaskId !== undefined) {
        const originalId = requiredId(input.retryScopeTaskId, 'retryScopeTaskId', 128);
        const original = repository.getTask(originalId);
        const saved = planObject(original?.request);
        if (original?.projectId !== projectId || original.kind !== 'ai' || original.purpose !== 'requirements' ||
            original.state !== 'failed' || !Array.isArray(saved?.scopeAnswers) || typeof saved.scopeToken !== 'string') {
          throw httpError('VALIDATION_FAILED', 404, '找不到可重试的补充批次。');
        }
        const prior = planObject(repository.getTaskByRequest(projectId, requestId)?.request);
        const conversationId = prior?.retryOf === originalId ? prior.conversationId
          : original.connectionId === (workspaceConnectionId(repository, project.connectionId) ?? historicalConnectionId) ? original.conversationId
          : currentConversation(repository, project, historicalConnectionId);
        return service.postMessage(projectId, { requestId, purpose: 'requirements', text: saved.text,
          textSource: saved.textSource, scopeToken: saved.scopeToken, scopeAnswers: saved.scopeAnswers,
          conversationId: conversationId ?? undefined }, undefined, originalId);
      }
      if (typeof input.purpose !== 'string' || !supportedPurposes.has(input.purpose as AiPurpose)) {
        throw httpError('VALIDATION_FAILED', 422, 'purpose 无效。', 'purpose');
      }
      const purpose = input.purpose as AiPurpose;
      const text = requiredText(input.text, 'text', 12_000);
      const playback = parsePlayback(input.playback, purpose);
      const textSource = input.textSource;
      if (textSource !== undefined && textSource !== 'user' && textSource !== 'project' && textSource !== 'action') {
        throw httpError('VALIDATION_FAILED', 422, '消息来源无效。', 'textSource');
      }
      const scopeItemId = input.scopeItemId === undefined ? undefined : requiredId(input.scopeItemId, 'scopeItemId', 128);
      const resumeId = input.generationHandoffTaskId === undefined ? undefined
        : requiredId(input.generationHandoffTaskId, 'generationHandoffTaskId', 128);
      const scopeAnswers = parseScopeAnswers(input.scopeAnswers);
      const storyboard = parseStoryboardFeedback(input.storyboardFeedback);
      if (storyboard && (purpose !== 'requirements' || scopeAnswers || scopeItemId)) {
        throw httpError('VALIDATION_FAILED', 422, '分镜反馈只能单独提交到需求分析。', 'storyboardFeedback');
      }
      const scopeItemIds = scopeAnswers?.map(({ id }) => id) ?? (scopeItemId ? [scopeItemId] : []);
      const requestedConnection = optionalId(input.connectionId, 'connectionId');
      const selected = workspaceConnectionId(repository, requestedConnection ?? project.connectionId);
      if (requestedConnection && requestedConnection !== selected) {
        throw httpError('EDIT_CONFLICT', 409, '工作台的 AI 连接已切换，请刷新后重试。');
      }
      const connectionId = selected ?? historicalConnectionId;
      const connection = repository.getConnection(connectionId);
      if (!connection?.enabled || !supportsConnection(connection)) throw httpError('CONNECTION_UNAVAILABLE', 503, '所选连接不可用。');
      const request = {
        operation: 'POST /projects/:id/messages',
        conversationId: input.conversationId ?? null,
        purpose,
        text,
        ...(textSource ? { textSource } : {}),
        connectionId: input.connectionId ?? null,
        ...(playback ? { playback } : {}),
        ...(scopeItemId ? { scopeItemId } : {}),
        ...(scopeAnswers ? { scopeAnswers } : {}),
        ...(storyboard ? { storyboardFeedback: storyboard } : {}),
        ...(resumeId ? { generationHandoffTaskId: resumeId } : {}),
        ...(input.scopeToken !== undefined ? { scopeToken: input.scopeToken } : {}),
        ...(retryOf ? { retryOf } : {}),
        ...(operation ? { operationPlan: operation.featureId ? 'feedback' : 'confirm', sourceId: operation.source.sourceId,
          operationFeatureId: operation.featureId, operationEditToken: operation.editToken } : {}),
      };
      const existing = repository.getTaskByRequest(projectId, requestId);
      if (existing) {
        if (stableStringify(existing.request) !== stableStringify(request)) {
          throw httpError('REQUEST_CONFLICT', 409, '同一 requestId 已用于不同请求。');
        }
        return acceptedTask(existing);
      }
      if (retryOf && latestScopeBatch(repository, projectId)?.id !== retryOf) {
        throw httpError('EDIT_CONFLICT', 409, '这批补充已有更新的提交，请核对当前待确认项。');
      }
      const projectTasks = repository.listTasks(projectId);
      if (projectTasks.some((task) => activeStates.has(task.state))) {
        throw httpError('RESOURCE_BUSY', 409, '该项目已有任务正在执行。');
      }
      const requirements = repository.listRequirements(projectId);
      const scope = repository.getScope(projectId);
      const scopeToken = confirmedScope(project, scope);
      if (scope && purpose === 'system' && (!scopeToken || input.scopeToken !== scopeToken)) {
        throw httpError('SCOPE_UNCONFIRMED', 409, '请先确认当前需求对应表，再生成演示系统。');
      }
      const scopeRevision = scope && purpose === 'discuss' && project.currentSourceId
        ? (scopeToken && sourceScope(repository, projectId).token === scopeToken ? 'allowed' : 'stale') : undefined;
      const scopedSystem = scope && (purpose === 'system' || scopeRevision === 'allowed');
      const paused = resumeId ? repository.getTask(resumeId) : null;
      const pausedInput = planObject(paused?.input);
      let generationCandidate: SystemDelivery | undefined;
      if (resumeId) {
        if (!paused || paused.projectId !== projectId || paused.phase !== 'generation_handoff' || paused.purpose !== purpose
          || !canPublishSystem(purpose) || (scope && !scopedSystem) || pausedInput?.generationBaseSourceId !== project.currentSourceId
          || (pausedInput.scopeToken ?? null) !== scopeToken || operation || scopeItemId || scopeAnswers || storyboard) {
          throw httpError('EDIT_CONFLICT', 409, '候选交接已失效，请按当前需求范围重新生成。');
        }
        generationCandidate = await readGenerationCandidate(repository, paused);
      }
      const scopeItems = scope?.items.filter((item) => !item.excluded) ?? [];
      const sceneItem = storyboard ? scopeItems.find((item) => item.id === storyboard.itemId) : undefined;
      if (storyboard && (!sceneItem || storyboardToken(sceneItem) !== storyboard.token)) {
        throw httpError('EDIT_CONFLICT', 409, '这一幕或对应需求已更新，请重新读取后再修改。', 'storyboardFeedback');
      }
      if (scopeItemId && (purpose !== 'requirements' || !scopeItems.some((item) => item.id === scopeItemId))) {
        throw httpError('VALIDATION_FAILED', 422, '待更正的需求条目不存在或已排除。', 'scopeItemId');
      }
      if (scopeAnswers) {
        if (scope && input.scopeToken !== scopeEditToken(project, scope.items)) {
          throw httpError('EDIT_CONFLICT', 409, '需求表已更新，请刷新后核对待确认项。', 'scopeToken');
        }
        if (scopeItemId || purpose !== 'requirements' || !scope || scopeItemIds.some((id) => !scopeItems.some((item) =>
          item.id === id && (item.question || !item.system || !item.demonstration || !item.outcome)))) {
          throw httpError('VALIDATION_FAILED', 422, '本批补充必须对应当前项目的待确认条目。', 'scopeAnswers');
        }
      }
      const now = new Date().toISOString();
      let conversation: ConversationRecord;
      // 方案入口没有对话参数，按当前项目和连接续接用户可见的主对话。
      const conversationId = operation ? currentConversation(repository, project, historicalConnectionId)
        : input.conversationId === undefined ? null : requiredId(input.conversationId, 'conversationId', 128);
      if (conversationId) {
        const found = repository.getConversation(conversationId, projectId);
        if (!found) throw httpError('VALIDATION_FAILED', 404, '找不到此项目的对话。');
        if (found.connectionId !== connectionId) throw httpError('REQUEST_CONFLICT', 409, '更换连接后需新建对话。');
        conversation = { ...found, updatedAt: now };
        const previous = projectTasks.find((task) => task.conversationId === conversationId && task.kind === 'ai');
        // 已确认停止的超时讨论从新的原生线程续做，保留工作台对话及其消息。
        if (previous?.purpose === 'discuss' && previous.state === 'failed' && planObject(previous.error)?.code === 'TIMEOUT') {
          conversation.nativeSessionRef = null;
        }
      } else {
        conversation = {
          id: `c-${randomUUID()}`, projectId, connectionId, nativeSessionRef: null,
          contextSummary: null, createdAt: now, updatedAt: now,
        };
      }
      const message: MessageRecord = {
        id: `m-${randomUUID()}`, conversationId: conversation.id, taskId: null,
        role: 'user', text: scopeAnswers ? [text, ...scopeAnswers.map(({ id, answer }) => `需求编号 ${id}\n${answer}`)].join('\n\n') : text,
        toolCallId: null, state: 'pending', createdAt: now,
      };
      const task: TaskRecord = {
        id: `t-${randomUUID()}`, projectId, conversationId: conversation.id, connectionId,
        kind: 'ai', purpose, state: 'queued', phase: 'queued', input: { messageId: message.id },
        runtime: null, result: null, error: null, waitingInput: null,
        requestId, request, createdAt: now, startedAt: null, endedAt: null,
      };
      const formalFromStoryboard = scope && (purpose === 'system' || purpose === 'plan') &&
        (scopeItems.some(({ scene }) => scene) || projectTasks.some(({ result }) => planObject(result)?.storyboardChanged === true));
      const history = formalFromStoryboard ? [] : repository.listRecentMessages(conversation.id, 49);
      const messages = [...history, { ...message, taskId: task.id }];
      const plan = purpose === 'plan' || scopedSystem ? repository.getPlan(projectId) : null;
      const context = await buildContext(adapters, project, conversation, messages);
      if (purpose === 'handoff') {
        const savedPlan = repository.getPlan(projectId);
        const recorded = projectTasks.find(({ kind }) => kind === 'record');
        const message = planObject(recorded?.error)?.message;
        context.currentPlan = savedPlan?.body;
        context.handoff = { stage: project.stage,
          scriptReady: service.listArtifacts(projectId, 'script').some((artifact) => artifact.state === 'available' &&
            'stale' in artifact && !artifact.stale),
          ...(recorded ? { recording: { state: recorded.state, ...(typeof message === 'string' ? { message } : {}) } } : {}),
          ...(playback ? { video: await handoffVideo(repository, project, playback) } : {}) };
        context.fileIndex = [];
        context.attachmentIndex = [];
        context.toolNames = [];
      }
      context.requirements = (purpose === 'plan' ? requirements.filter(({ confirmed }) => confirmed) : requirements)
        .map(({ id, text, outcome, sourceRef }) => ({ id, text, outcome, sourceRef }));
      if (scope) context.scopeReview = true;
      if (scopeRevision) context.scopeRevision = scopeRevision;
      if (scope && purpose === 'discuss') context.scopeConfirmed = Boolean(scopeToken);
      if (scope && (purpose === 'requirements' || purpose === 'discuss')) context.requirements = scopeItems;
      if (sceneItem) {
        context.storyboardFeedback = { itemId: sceneItem.id, scene: sceneItem.scene ?? null };
        context.requirements = [sceneItem];
      }
      if (scopedSystem) context.requirements = scopeItems;
      if (plan) context.currentPlan = plan.body;
      if (scopeRevision === 'allowed' && !Object.keys(planObject(plan?.body) ?? {}).length) {
        context.currentPlan = sourceScope(repository, projectId).proposal ?? context.currentPlan;
      }
      if (scope && purpose === 'plan' && project.currentSourceId) {
        const binding = sourceScope(repository, projectId);
        if (binding.token) context.requirements = binding.items;
        if (!Object.keys(planObject(plan?.body) ?? {}).length && binding.proposal) context.currentPlan = binding.proposal;
      }
      if (purpose === 'plan') context.sourceBinding = operation?.source ?? operationSourceBinding(repository, projectId, project.currentSourceId);
      if (operation) {
        context.currentPlan = operation.currentPlan;
        context.operationPlan = { mode: operation.featureId ? 'feedback' : 'confirm', featureId: operation.featureId };
      }
      const aiInput: AiInput = {
        taskId: task.id,
        projectId,
        conversationId: conversation.id,
        purpose,
        textSource,
        ...(scopeItemIds.length ? { scopeItemIds } : {}),
        messageId: message.id,
        context,
        ...(generationCandidate ? { generationCandidate } : {}),
        nativeSessionRef: formalFromStoryboard ? null : conversation.nativeSessionRef,
        limits: { maxSteps: 30, maxOutputBytes: 1_048_576 },
      };
      if (!scope && purpose === 'requirements' && !aiInput.context.attachmentIndex?.length) {
        throw httpError('VALIDATION_FAILED', 422, '请先上传附件并等待提取成功。');
      }
      task.input = { messageId: message.id, purpose, text,
        ...(storyboard ? { storyboardFeedback: storyboard } : {}),
        ...(purpose === 'plan' ? { sourceArtifactId: project.currentSourceId, planEditToken: plan?.editToken } : {}),
        ...(scopeItemIds.length ? { scopeItemIds } : {}),
        ...(scope ? { scopeReview: true } : {}),
        ...(scopedSystem ? { scopeToken, scopeItems } : {}),
        ...(scopeRevision === 'allowed' ? { sourceArtifactId: project.currentSourceId } : {}),
        ...(purpose === 'system' ? { requirements: context.requirements } : {}) };
      if (operation) task.input = { ...planObject(task.input), operationPlan: operation.featureId ? 'feedback' : 'confirm',
        operationFeatureId: operation.featureId, operationEditToken: operation.editToken };
      const duplicate = repository.transaction((tx) => {
        service.assertNotDeleting(projectId);
        const previous = tx.getTaskByRequest(projectId, requestId);
        if (previous) {
          if (stableStringify(previous.request) !== stableStringify(request)) {
            throw httpError('REQUEST_CONFLICT', 409, '同一 requestId 已用于不同请求。');
          }
          return previous;
        }
        if (JSON.stringify(tx.getConnection(connectionId)) !== JSON.stringify(connection)) {
          throw httpError('EDIT_CONFLICT', 409, '任务所用连接已变更，请重试。');
        }
        if (tx.listTasks(projectId).some((entry) => activeStates.has(entry.state))) {
          throw httpError('RESOURCE_BUSY', 409, '该项目已有任务正在执行。');
        }
        if (retryOf && latestScopeBatch(tx, projectId)?.id !== retryOf) {
          throw httpError('EDIT_CONFLICT', 409, '这批补充已有更新的提交，请核对当前待确认项。');
        }
        const latestProject = tx.getProject(projectId);
        if (!latestProject) throw httpError('VALIDATION_FAILED', 404, '找不到此项目。');
        if (workspaceConnectionId(tx, requestedConnection ?? latestProject.connectionId) !== selected) {
          throw httpError('EDIT_CONFLICT', 409, '工作台的 AI 连接已切换，请刷新后重试。');
        }
        if (playback && latestProject.currentVideoId !== playback.videoArtifactId) {
          throw httpError('VIDEO_STALE', 409, '当前成片已更新，请确认时间点后重新发送。', 'playback');
        }
        if (JSON.stringify(tx.getScope(projectId)) !== JSON.stringify(scope) || ((scopeAnswers || storyboard) && latestProject.brief !== project.brief)) {
          throw httpError('EDIT_CONFLICT', 409, '需求对应表已变更，请重新发起任务。');
        }
        if (canPublishSystem(purpose) && (latestProject.brief !== project.brief
          || latestProject.currentSourceId !== project.currentSourceId
          || JSON.stringify(tx.listRequirements(projectId)) !== JSON.stringify(requirements))) {
          throw httpError('EDIT_CONFLICT', 409, '需求或当前源码已变更，请重新发送消息。');
        }
        if (plan && (latestProject.currentSourceId !== project.currentSourceId || tx.getPlan(projectId)?.editToken !== plan.editToken)) {
          throw httpError('PLAN_STALE', 409, '当前方案或源码已改变，请重新读取。');
        }
        operation?.assertCurrent(tx);
        if (canPublishSystem(purpose) && (!scope || scopedSystem)) {
          const uiPreset = parseDemoUiSnapshot(pausedInput?.uiPreset) ?? resolveDemoUiSnapshot(tx, latestProject);
          context.uiPreset = uiPreset;
          task.input = { ...planObject(task.input), uiPreset, generationBaseSourceId: latestProject.currentSourceId };
        }
        const updatedProject = { ...latestProject, updatedAt: now };
        tx.updateProject(updatedProject);
        tx.saveConversation(conversation);
        tx.saveTask(task);
        tx.saveMessage({ ...message, taskId: task.id });
        tx.appendEvent({ taskId: task.id, type: 'task.started', payload: { state: 'queued' }, createdAt: now });
        return null;
      });
      if (duplicate) return acceptedTask(duplicate);
      try {
        // 先登记运行态，避免写入失败时已经发出无人收尾的模型请求。
        const runningTask: TaskRecord = { ...task, state: 'running', phase: 'running', startedAt: now };
        repository.saveTask(runningTask);
        await tasks.startAi(aiInput);
        void finishTask(repository, tasks, artifacts, adapters.systemSourceBuilder ?? buildSystemSource, runningTask, conversation, message,
          retirePreview, operation);
        return acceptedTask(runningTask);
      } catch (error) {
        const failure = mapTaskError(error);
        const failedAt = new Date().toISOString();
        repository.transaction((tx) => {
          tx.saveTask({ ...task, state: 'failed', phase: 'failed', error: failure, endedAt: failedAt });
          tx.saveMessage({ ...message, taskId: task.id, state: 'complete' });
          tx.appendEvent({ taskId: task.id, type: 'task.failed', payload: failure, createdAt: failedAt });
        });
        throw httpError(failure.code, statusForCode(failure.code), failure.message, undefined, failure.retryable, task.id);
      }
    },

    async requestOperationPlan(projectId: string, operation: OperationPlanRequest): Promise<void> {
      await service.postMessage(projectId, { purpose: 'plan', text: operation.instruction,
        textSource: operation.featureId ? 'user' : 'action', requestId: operation.requestId }, operation);
    },

    async repairOperationPlan(projectId: string, operation: OperationPlanInput & {
      taskId: string; body: Record<string, unknown>; signal?: AbortSignal; mode?: 'prepare' | 'repair';
    }): Promise<Record<string, unknown> | null> {
      const project = repository.getProject(projectId);
      const parent = repository.getTask(operation.taskId);
      if (!project || project.currentSourceId !== operation.source.sourceId || parent?.projectId !== projectId ||
          parent.kind !== 'script' || parent.purpose !== 'rehearsal' || parent.state !== 'running') {
        throw new PlanError('PLAN_STALE', '脚本任务或当前系统已改变。', 409);
      }
      const connectionId = parent.connectionId;
      const connection = connectionId && repository.getConnection(connectionId);
      if (!connectionId || !connection || !connection.enabled || !supportsConnection(connection)) {
        throw new AiTaskError('CONNECTION_UNAVAILABLE', '脚本自测需要 AI，请选择可用的 AI 连接后重新生成脚本。');
      }
      const now = new Date().toISOString();
      const conversation: ConversationRecord = { id: 'c-' + randomUUID(), projectId, connectionId, nativeSessionRef: null,
        contextSummary: null, createdAt: now, updatedAt: now };
      const message: MessageRecord = { id: 'm-' + randomUUID(), conversationId: conversation.id, taskId: parent.id,
        role: 'user', text: operation.instruction, toolCallId: null, state: 'complete', createdAt: now };
      const context = await buildContext(adapters, project, conversation, [message]);
      const source = sourceScope(repository, projectId);
      context.requirements = source.token ? source.items : repository.listRequirements(projectId).filter(({ confirmed }) => confirmed);
      context.currentPlan = operation.body;
      context.sourceBinding = operation.source;
      context.operationPlan = { mode: operation.mode ?? 'repair', featureId: operation.featureId };
      const result = await tasks.executeOperationPlanRepair({
        taskId: parent.id, projectId, conversationId: conversation.id, messageId: message.id,
        purpose: 'plan', textSource: 'action', context, nativeSessionRef: null, limits: { maxSteps: 30, maxOutputBytes: 1_048_576 },
      }, operation.signal);
      return result.delivery?.kind === 'plan' ? result.delivery.draft : null;
    },

    getTask(taskId: string) {
      const task = repository.getTask(taskId);
      if (!task) throw httpError('VALIDATION_FAILED', 404, '找不到此任务。');
      return taskDto(repository, task);
    },

    getAiInput(projectId: string, taskId: string) {
      const task = repository.getTask(taskId);
      if (!task || task.projectId !== projectId || task.kind !== 'ai') throw httpError('VALIDATION_FAILED', 404, '未找到此项目的 AI 任务。');
      const turns = new Map<string, Extract<AiInputEntry, { kind: 'request' }> & {
        acknowledged: boolean; tools: Extract<AiInputEntry, { kind: 'tool' }>[];
      }>();
      for (const entry of repository.listAiInput(taskId)) {
        if (entry.kind === 'request') turns.set(entry.turnKey, { ...entry, acknowledged: false, tools: [] });
        const turn = turns.get(entry.turnKey);
        if (entry.kind === 'acknowledged' && turn) turn.acknowledged = true;
        if (entry.kind === 'tool' && turn) turn.tools.push(entry);
      }
      return { state: task.state, turns: [...turns.values()] };
    },

    async respondInput(taskId: string, body: unknown) {
      const stored = repository.getTask(taskId);
      if (!stored) throw httpError('VALIDATION_FAILED', 404, '找不到此任务。');
      if (stored.state !== 'waiting_input') throw httpError('REQUEST_CONFLICT', 409, '任务当前没有等待人工输入。');
      const input = asRecord(body);
      const requestId = requiredId(input.requestId, 'requestId', 128);
      const response = permissionResponse(stored.waitingInput, input);
      let summary;
      try { summary = await tasks.respondInput(taskId, requestId, response); }
      catch (error) {
        const failure = mapTaskError(error);
        throw httpError(failure.code, statusForCode(failure.code), failure.message, undefined, failure.retryable, taskId);
      }
      const now = new Date().toISOString();
      const updated = repository.transaction((tx) => {
        const current = tx.getTask(taskId) ?? stored;
        if (current.state !== 'waiting_input' || !current.waitingInput || asRecord(current.waitingInput).requestId !== requestId) return current;
        const updated: TaskRecord = { ...current, state: summary.state, phase: 'running', waitingInput: null };
        tx.saveTask(updated);
        tx.appendEvent({ taskId, type: 'task.phase', payload: { phase: 'running', label: '已提交人工输入', answeredRequestId: requestId }, createdAt: now });
        return updated;
      });
      return taskDto(repository, updated);
    },

    async cancelTask(taskId: string) {
      const stored = repository.getTask(taskId);
      if (!stored) throw httpError('VALIDATION_FAILED', 404, '找不到此任务。');
      if (isTerminal(stored.state)) return { statusCode: 200, data: taskDto(repository, stored) };
      let summary;
      try { summary = await tasks.cancel(taskId); }
      catch { throw httpError('WORKER_LOST', 409, '当前服务未持有此任务，需先核对任务状态。', undefined, true, taskId); }
      const latest = repository.getTask(taskId) ?? stored;
      // 模型返回后，系统任务仍可能处在源码构建和发布阶段。
      if (isTerminal(latest.state) || (isTerminal(summary.state)
        && !(canPublishSystem(latest.purpose) && summary.state === 'succeeded'))) {
        return { statusCode: 200, data: taskDto(repository, latest) };
      }
      if (latest.state === 'cancelling') return { statusCode: 202, data: taskDto(repository, latest) };
      const now = new Date().toISOString();
      const updated: TaskRecord = { ...latest, state: 'cancelling', phase: 'cancelling' };
      repository.transaction((tx) => {
        tx.saveTask(updated);
        tx.appendEvent({ taskId, type: 'task.phase', payload: { phase: 'cancelling', label: '正在停止' }, createdAt: now });
      });
      return { statusCode: 202, data: taskDto(repository, updated) };
    },

    listArtifacts(projectId: string, kind?: string) {
      const project = repository.getProject(projectId);
      if (!project) throw httpError('VALIDATION_FAILED', 404, '找不到此项目。');
      if (kind && !['attachment', 'source', 'plan', 'script', 'capture', 'media', 'video', 'log'].includes(kind)) {
        throw httpError('VALIDATION_FAILED', 422, '成果类型无效。', 'kind');
      }
      const plan = repository.getPlan(projectId);
      const operation = repository.getOperationDraft(projectId);
      return repository.listArtifacts(projectId, kind as ArtifactRecord['kind'] | undefined)
        .filter((artifact) => artifact.kind !== 'source' || artifact.state !== 'available' || artifact.id === project.currentSourceId)
        .map((artifact) => {
          const dto = artifactDto(artifactAvailability(repository, artifact));
          if (artifact.kind === 'source' || artifact.kind === 'video') {
            return { ...dto, current: artifact.id === (artifact.kind === 'source' ? project.currentSourceId : project.currentVideoId) };
          }
          if (artifact.kind === 'script') {
            const metadata = planObject(artifact.metadata);
            const stale = plan?.state !== 'ready' || metadata?.planToken !== plan.editToken
              || !project.currentSourceId || metadata?.sourceArtifactId !== project.currentSourceId
              || Boolean(operation && (operation.sourceId !== project.currentSourceId || metadata.operationPlanToken !== operation.editToken));
            return { ...dto, stale };
          }
          if (artifact.kind !== 'attachment' || !artifact.taskId) return dto;
          const task = repository.getTask(artifact.taskId);
          return { ...dto, extractionState: task?.state ?? null, extractionError: task?.error ?? null };
        });
    },

    getArtifact(projectId: string, artifactId: string, download: boolean) {
      let file;
      try { file = repository.getArtifactPath(projectId, artifactId); }
      catch { throw httpError('VALIDATION_FAILED', 404, '找不到此项目中的文件。'); }
      if (!file || (file.artifact.state !== 'available' && !(download && file.artifact.state === 'partial'))) {
        throw httpError('VALIDATION_FAILED', 404, '此文件当前不可读取。');
      }
      return file;
    },
  };
  return service;
}

async function buildContext(
  adapters: ProjectAdapterContext,
  project: ProjectRecord,
  conversation: ConversationRecord,
  messages: MessageRecord[],
): Promise<AiInput['context']> {
  if (adapters.buildContext) return adapters.buildContext(project, conversation, messages);
  return {
    instruction: conversationInstruction,
    brief: `${project.title}\n\n${project.brief}`,
    requirements: [],
    messages: messages.slice(-50).map(({ role, text }) => ({ role: role === 'assistant' ? 'assistant' : 'user', text })),
    fileIndex: [],
    skill: adapters.skill ?? { name: 'bid-demo-system', text: '', digest: '' },
    toolNames: ['get_demo_brief', 'load_bid_demo_system_skill', 'get_current_source'],
  };
}

async function readGenerationCandidate(repository: StudioRepository, task: TaskRecord): Promise<SystemDelivery> {
  try {
    const artifactId = planObject(planObject(task.result)?.generationHandoff)?.candidateArtifactId;
    const entry = typeof artifactId === 'string' ? repository.getArtifactPath(task.projectId, artifactId) : null;
    if (!entry || entry.artifact.taskId !== task.id || entry.artifact.kind !== 'log' || entry.artifact.state !== 'available'
      || planObject(entry.artifact.metadata)?.subtype !== 'generation_handoff') throw new Error();
    const { candidate } = JSON.parse(await readFile(entry.path, 'utf8'));
    if (candidate?.kind !== 'system') throw new Error();
    const validator = new URL('../../server/spec.mjs', import.meta.url);
    const { parseGenerated } = await import(validator.href);
    parseGenerated({ project: candidate.project, skill: { name: candidate.skill.name, sha256: candidate.skill.digest } });
    return candidate;
  } catch {
    throw httpError('OUTPUT_INVALID', 422, '无法读取上次交接的候选源码。');
  }
}

async function finishTask(
  repository: StudioRepository,
  tasks: TaskService,
  artifacts: ReturnType<typeof createArtifactService>,
  buildSource: typeof buildSystemSource,
  task: TaskRecord,
  conversation: ConversationRecord,
  userMessage: MessageRecord,
  retirePreview?: (projectId: string) => Promise<void>,
  operation?: OperationPlanRequest,
): Promise<void> {
  try {
    const summary = await tasks.wait(task.id);
    const delivered = tasks.getResult(task.id);
    const result = delivered && task.purpose === 'handoff' ? { ...delivered, delivery: null } : delivered;
    const now = new Date().toISOString();
    let state = summary.state;
    let failure = summary.error;
    if (state === 'succeeded' && result) {
      const assistant: MessageRecord = {
        id: `m-${randomUUID()}`, conversationId: conversation.id, taskId: task.id, role: 'assistant',
        text: result.delivery?.kind === 'requirements' && planObject(task.input)?.scopeReview !== true
          ? [result.reply, '附件需求摘要', ...result.delivery.items.map((item, index) =>
            [`${index + 1}. ${item.text}`, `预期结果：${item.outcome}`, item.sourceRef
              ? `出处：${item.sourceRef.artifactId} ${item.sourceRef.locator}\n${item.sourceRef.quote}` : '来源：项目描述或对话'].join('\n')
          )].join('\n\n') : result.reply,
        toolCallId: null, state: 'complete', createdAt: now,
      };
      const taskInput = planObject(task.input);
      const scoped = taskInput?.scopeReview === true;
      const systemDelivery = result.delivery?.kind === 'system' ? result.delivery : null;
      const generatedPlan = planObject(systemDelivery?.planDraft);
      const planDraft = generatedPlan ? { ...generatedPlan, projectId: task.projectId } : null;
      const complete = (tx: StudioRepository, sourceArtifactId?: string, scopeChanged = false, storyboardChanged = false) => {
        const completedAt = new Date().toISOString();
        const current = tx.getTask(task.id)!;
        const changes = { ...(scopeChanged ? { scopeChanged } : {}), ...(storyboardChanged ? { storyboardChanged } : {}) };
        tx.saveConversation({ ...conversation, nativeSessionRef: result.nativeSessionRef || conversation.nativeSessionRef, updatedAt: completedAt });
        tx.saveMessage({ ...userMessage, taskId: task.id, state: 'complete' });
        tx.saveMessage(assistant);
        tx.saveTask({ ...current, state: 'succeeded', phase: 'complete', waitingInput: null,
          result: sourceArtifactId ? { reply: result.reply, sourceArtifactId,
            ...(scoped ? { planDraft, planIssues: result.planIssues } : {}) }
            : { ...result, ...changes }, endedAt: completedAt });
        tx.appendEvent({ taskId: task.id, type: 'task.succeeded',
          payload: { messageId: assistant.id, ...(sourceArtifactId ? { sourceArtifactId } : {}),
            ...changes }, createdAt: completedAt });
      };
      if (task.purpose !== 'system' && result.delivery?.kind !== 'system') {
        try {
          repository.transaction((tx) => {
            if (tx.getTask(task.id)?.state !== 'running') throw new PlanError('TASK_CANCELLED', '任务已停止。');
            const storyboard = planObject(taskInput?.storyboardFeedback);
            if (storyboard || result.delivery?.kind === 'storyboard') {
              if (typeof storyboard?.itemId !== 'string' || typeof storyboard.token !== 'string' ||
                  result.delivery?.kind !== 'storyboard' || task.purpose !== 'requirements') {
                throw new PlanError('OUTPUT_INVALID', '本轮未返回与目标分镜匹配的修改。');
              }
              const changed = applyStoryboardFeedback(tx, task.projectId, storyboard.itemId, storyboard.token,
                result.delivery.scene, result.delivery.requirement);
              complete(tx, undefined, changed, true);
              return;
            }
            if (operation) {
              const operationDraft = result.delivery?.kind === 'plan' ? result.delivery.draft : null;
              if (!operationDraft) throw new PlanError('OUTPUT_INVALID', 'AI 未返回可审核的操作方案。');
              operation.assertCurrent(tx);
              operation.apply(tx, operationDraft);
            }
            const targetIds = Array.isArray(taskInput?.scopeItemIds) ? taskInput.scopeItemIds : [];
            if (targetIds.length) {
              const edits = result.delivery?.kind === 'requirements' ? result.delivery.items : [];
              if (edits.length !== targetIds.length || targetIds.some((id) => !edits.some((item) => item.id === id))) {
                throw new PlanError('OUTPUT_INVALID', 'AI 未完整返回本批条目。需求表已保留，可重试提交。');
              }
            }
            const analysis = scoped && (task.purpose === 'requirements' || task.purpose === 'discuss') &&
              result.delivery?.kind === 'requirements' ? result.delivery : null;
            const changes = analysis ? applyScopeAnalysis(tx, task.projectId, analysis.items) : null;
            complete(tx, undefined, changes?.scopeChanged, changes?.storyboardChanged);
          });
          return;
        } catch (error) {
          failure = { code: error instanceof PlanError ? error.code : 'OUTPUT_INVALID',
            message: error instanceof PlanError ? error.message : operation ? '无法保存操作方案。' : '无法保存需求分析结果。', retryable: true };
          state = 'failed';
        }
      }
      if (state === 'succeeded') try {
        if (repository.getTask(task.id)?.state === 'running') {
          if (!canPublishSystem(task.purpose) || result.delivery?.kind !== 'system') {
            throw new PlanError('OUTPUT_INVALID', '本轮缺少可发布的系统交付。');
          }
          assertScopedPublication(repository, task, taskInput);
          repository.transaction((tx) => {
            tx.saveTask({ ...tx.getTask(task.id)!, phase: 'build_system' });
            tx.appendEvent({ taskId: task.id, type: 'task.phase',
              payload: { phase: 'build_system', label: '正在构建源码包' }, createdAt: now });
          });
          const file = await buildSource(result.delivery, parseDemoUiSnapshot(taskInput?.uiPreset));
          if (scoped) file.metadata = { ...planObject(file.metadata), scopeToken: taskInput?.scopeToken,
            previewTargets: validatedPreviewTargets(result.delivery.previewTargets,
              taskInput?.scopeItems as ScopeItem[], result.delivery.project.controls) };
          if (repository.getTask(task.id)?.state === 'running') {
            assertScopedPublication(repository, task, taskInput);
            const artifact = await artifacts.publishArtifact(task.id, file, (tx, entry) => complete(tx, entry.id));
            if (artifact.state === 'available') {
              await retirePreview?.(task.projectId).catch(() => {
                console.error('已发布源码，旧预览未能完整清理。');
              });
              return;
            }
          }
        }
      } catch (error) {
        failure = error instanceof PlanError ? { code: error.code, message: error.message, retryable: false }
          : { code: 'OUTPUT_INVALID', message: '无法完成系统源码的构建或发布。', retryable: true };
      }
      state = 'failed';
    } else if (state === 'succeeded') {
      state = 'failed';
      failure = { code: 'OUTPUT_INVALID', message: '任务未返回有效结果。', retryable: false };
    }
    const handoff = tasks.takeGenerationHandoff(task.id);
    const finishFailure = (tx: StudioRepository, candidateArtifactId?: string) => {
      const current = tx.getTask(task.id)!;
      if (state !== 'interrupted' && current.state === 'cancelling') state = 'cancelled';
      const error = state === 'cancelled' ? { code: 'TASK_CANCELLED', message: '任务已停止。', retryable: false }
        : failure ?? { code: 'WORKER_LOST', message: '任务未能完成。', retryable: true };
      const endedAt = new Date().toISOString();
      const generationHandoff = candidateArtifactId && { candidateArtifactId, message: error.message, taskId: task.id, purpose: task.purpose };
      tx.saveMessage({ ...userMessage, taskId: task.id, state: 'complete' });
      tx.saveTask({ ...current, state, phase: generationHandoff ? 'generation_handoff' : state,
        waitingInput: null, error, endedAt, ...(generationHandoff ? { result: { generationHandoff } } : {}) });
      tx.appendEvent({ taskId: task.id, type: 'task.' + state,
        payload: generationHandoff ? { ...error, generationHandoff } : error, createdAt: endedAt });
    };
    if (state === 'failed' && handoff && repository.getTask(task.id)?.state === 'running') {
      try {
        const saved = await artifacts.publishArtifact(task.id, {
          kind: 'log', extension: '.json', mime: 'application/json',
          bytes: Buffer.from(JSON.stringify({ ...handoff, error: failure }, null, 2)),
          metadata: { subtype: 'generation_handoff' },
        }, (tx, artifact) => finishFailure(tx, artifact.id));
        if (saved.state === 'available') return;
      } catch {
        if (failure) failure = { ...failure, message: failure.message + ' 未能保存候选交接文件。' };
      }
    }
    repository.transaction((tx) => finishFailure(tx));
  } catch {
    // 终态持久化失败时保持原任务记录，后续 GET/SSE 可继续揭示最后一次成功写入。
  } finally {
    tasks.release(task.id);
  }
}

function assertScopedPublication(repository: StudioRepository, task: TaskRecord, input: ReturnType<typeof planObject>) {
  if (input?.scopeReview !== true) return;
  const project = repository.getProject(task.projectId)!;
  const token = confirmedScope(project, repository.getScope(task.projectId));
  if (!token || input.scopeToken !== token || (task.purpose === 'discuss' &&
      (typeof input.sourceArtifactId !== 'string' || project.currentSourceId !== input.sourceArtifactId ||
        sourceScope(repository, task.projectId).token !== token))) {
    throw new PlanError('SCOPE_UNCONFIRMED', '请确认需求范围，并从范围页更新演示系统后再修改。');
  }
}

function ensureDefaultConnection(repository: StudioRepository, connection: ResolvedConnection): ConnectionRecord {
  const found = repository.getConnection(connection.id);
  if (found) return found;
  const now = new Date().toISOString();
  return repository.saveConnection({
    id: connection.id, name: '本机 Codex', kind: 'codex_app_server', provider: connection.provider,
    model: connection.model || null, baseUrl: connection.baseUrl ?? null, credentialRef: null,
    options: {}, enabled: true, createdAt: now, updatedAt: now,
  });
}

function currentConversation(repository: StudioRepository, project: ProjectRecord, defaultConnectionId: string) {
  const selected = workspaceConnectionId(repository, project.connectionId) ?? defaultConnectionId;
  return repository.listConversations(project.id).find((item) => item.connectionId === selected)?.id ?? null;
}

function projectDto(repository: StudioRepository, project: ProjectRecord, defaultConnectionId: string) {
  const tasks = repository.listTasks(project.id);
  const lastGeneration = tasks.find((task) => task.purpose === 'system' || task.phase === 'generation_handoff'
    || typeof planObject(task.result)?.sourceArtifactId === 'string' && task.purpose === 'discuss');
  return {
    id: project.id,
    title: project.title,
    brief: project.brief,
    stage: project.stage,
    connectionId: workspaceConnectionId(repository, project.connectionId),
    currentSourceId: project.currentSourceId,
    sourceUiPreset: project.currentSourceId ? resolveDemoUiSnapshot(repository, project) : null,
    templateUiPreset: parseDemoUiPreset((repository.getSettings(projectTemplateScope(project.id))?.values as { uiPreset?: unknown } | undefined)?.uiPreset),
    currentVideoId: project.currentVideoId,
    currentConversationId: currentConversation(repository, project, defaultConnectionId),
    activeTasks: tasks.filter((task) => activeStates.has(task.state)).map((task) => task.id),
    generationHandoff: planObject(lastGeneration?.result)?.generationHandoff ?? null,
    latestRecordingTaskId: tasks.find((task) => task.kind === 'record')?.id ?? null,
    latestRenderTaskId: tasks.find(isMediaTask)?.id ?? null,
    createdAt: project.createdAt,
    updatedAt: project.updatedAt,
  };
}

function acceptedTask(task: TaskRecord) {
  return {
    taskId: task.id,
    projectId: task.projectId,
    conversationId: task.conversationId,
    state: task.state,
    requestId: task.requestId,
  };
}

function taskDto(repository: StudioRepository, task: TaskRecord) {
  return {
    taskId: task.id,
    projectId: task.projectId,
    conversationId: task.conversationId ?? null,
    kind: task.kind,
    purpose: task.purpose ?? null,
    state: task.state,
    phase: task.phase,
    ...(task.kind === 'script' && task.purpose === 'rehearsal' ? { waitingInput: task.waitingInput ?? null } : {}),
    uiPreset: parseDemoUiSnapshot(planObject(task.input)?.uiPreset),
    result: task.result,
    error: task.error,
    canRetryCaptureRender: Boolean(retryableCaptureRender(task)),
    lastSeq: repository.getLastEventSeq(task.id),
    createdAt: task.createdAt,
    startedAt: task.startedAt ?? null,
    endedAt: task.endedAt ?? null,
  };
}

function artifactDto(artifact: ArtifactRecord) {
  return {
    id: artifact.id, projectId: artifact.projectId, taskId: artifact.taskId ?? null,
    kind: artifact.kind, mime: artifact.mime, bytes: artifact.bytes, state: artifact.state,
    metadata: artifact.metadata, createdAt: artifact.createdAt,
  };
}

function mapTaskError(error: unknown) {
  if (error instanceof AiTaskError) return { code: error.code, message: error.message, retryable: error.retryable };
  const candidate = error as { code?: string; message?: string; retryable?: boolean };
  return { code: candidate?.code ?? 'CONNECTION_UNAVAILABLE', message: candidate?.message ?? 'AI 任务执行失败。', retryable: candidate?.retryable ?? true };
}

function permissionResponse(waitingInput: unknown, input: Record<string, unknown>): unknown {
  if (input.response !== undefined) {
    if (!input.response || typeof input.response !== 'object' || Array.isArray(input.response)) {
      throw httpError('VALIDATION_FAILED', 422, 'response 必须是 JSON 对象。', 'response');
    }
    return input.response;
  }
  const choice = typeof input.choice === 'string' ? input.choice : '';
  const text = typeof input.text === 'string' ? input.text.trim() : '';
  const waiting = waitingInput && typeof waitingInput === 'object' ? waitingInput as Record<string, unknown> : {};
  const options = Array.isArray(waiting.options) ? waiting.options.filter((option): option is string => typeof option === 'string') : [];
  const questions = Array.isArray(waiting.questions) ? waiting.questions.filter((question): question is Record<string, unknown> =>
    Boolean(question && typeof question === 'object' && !Array.isArray(question))) : [];
  if (questions.length > 0) {
    const answers: Record<string, { answers: string[] }> = {};
    for (const question of questions) {
      const id = typeof question.id === 'string' ? question.id : '';
      const questionOptions = Array.isArray(question.options) ? question.options.filter((item): item is { label: string } =>
        Boolean(item && typeof item === 'object' && typeof (item as Record<string, unknown>).label === 'string')) : [];
      const selected = questionOptions.some((item) => item.label === choice) ? choice
        : question.isOther === true && text ? text
          : questionOptions.length === 0 && text ? text : '';
      if (!id || !selected) throw httpError('VALIDATION_FAILED', 422, '请为所有问题提供有效答案。', 'choice');
      answers[id] = { answers: [selected] };
    }
    return { answers };
  }
  if (!choice || !options.includes(choice)) throw httpError('VALIDATION_FAILED', 422, '请选择一个有效选项。', 'choice');
  return { decision: choice };
}

function httpError(code: string, statusCode: number, message: string, field?: string, retryable = false, taskId?: string): HttpServiceError {
  return Object.assign(new Error(message), { code, statusCode, ...(field ? { field } : {}), retryable, ...(taskId ? { taskId } : {}) });
}

function statusForCode(code: string): number {
  if (code === 'AUTH_REQUIRED') return 401;
  if (code === 'CONNECTION_UNAVAILABLE' || code === 'WORKER_LOST') return 503;
  if (['RESOURCE_BUSY', 'EDIT_CONFLICT', 'REQUEST_CONFLICT', 'PLAN_STALE'].includes(code)) return 409;
  return 422;
}

function parsePlayback(value: unknown, purpose: AiPurpose): Playback | undefined {
  if (value === undefined) return undefined;
  const target = planObject(value);
  if (purpose !== 'handoff' || typeof target?.timeMs !== 'number' || !Number.isSafeInteger(target.timeMs) || target.timeMs < 0) {
    throw httpError('VALIDATION_FAILED', 422, '成片时间点无效。', 'playback');
  }
  return { videoArtifactId: requiredId(target.videoArtifactId, 'playback.videoArtifactId', 128), timeMs: target.timeMs };
}

async function handoffVideo(repository: StudioRepository, project: ProjectRecord, playback: Playback) {
  const { videoArtifactId, timeMs } = playback;
  if (project.currentVideoId !== videoArtifactId) {
    throw httpError('VIDEO_STALE', 409, '当前成片已更新，请确认时间点后重新发送。', 'playback');
  }
  const video = availableFile(repository, project.id, videoArtifactId)?.artifact;
  const durationMs = planObject(video?.metadata)?.durationMs;
  if (video?.kind !== 'video' || typeof durationMs !== 'number' || timeMs > durationMs) {
    throw httpError('VALIDATION_FAILED', 422, '此成片或时间点不可用。', 'playback');
  }
  const render = video.taskId ? repository.getTask(video.taskId) : null;
  const manifestId = planObject(render?.result)?.renderManifestArtifactId;
  const manifest = typeof manifestId === 'string' ? availableFile(repository, project.id, manifestId) : null;
  let cues: NonNullable<NonNullable<ContextBundle['handoff']>['video']>['cues'] = [];
  if (render?.state === 'succeeded' && isMediaTask(render) && manifest?.artifact.taskId === render.id &&
      planObject(manifest.artifact.metadata)?.subtype === 'render_manifest' && manifest.artifact.bytes <= 16 * 1024 * 1024) {
    // 旧成片可能没有媒体清单，仍允许围绕时间点对话。
    const document: unknown = await readFile(manifest.path, 'utf8').then(JSON.parse).catch(() => null);
    if (checkRenderManifest(document)) {
      const timeline = document as RenderManifest;
      if (timeline.projectId === project.id && timeline.videoArtifactId === videoArtifactId && timeline.taskId === render.id) {
        cues = timeline.segments.flatMap(({ cues }) => cues)
          .filter(({ startMs, endMs }) => startMs <= timeMs + 5000 && endMs >= timeMs - 5000).slice(0, 24);
      }
    }
  }
  return { ...playback, durationMs, cues };
}

function parseScopeAnswers(value: unknown) {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || !value.length || value.length > 200) {
    throw httpError('VALIDATION_FAILED', 422, '请选择 1 到 200 个待确认条目。', 'scopeAnswers');
  }
  const answers = value.map((entry) => {
    const row = asRecord(entry);
    return { id: requiredId(row.id, 'scopeAnswers.id', 128), answer: requiredText(row.answer, 'scopeAnswers.answer', 2_000) };
  });
  if (new Set(answers.map(({ id }) => id)).size !== answers.length) {
    throw httpError('VALIDATION_FAILED', 422, '同一条目只能提交一次补充。', 'scopeAnswers');
  }
  return answers;
}

function parseStoryboardFeedback(value: unknown) {
  if (value === undefined) return undefined;
  const data = asRecord(value);
  return { itemId: requiredId(data.itemId, 'storyboardFeedback.itemId', 128),
    token: requiredId(data.token, 'storyboardFeedback.token', 128) };
}

function requiredText(value: unknown, field: string, max: number): string {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max) {
    throw httpError('VALIDATION_FAILED', 422, `${field} 必填且不能超过 ${max} 个字符。`, field);
  }
  return value.trim();
}

function requiredId(value: unknown, field: string, max = 100): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(value) || value.length > max) {
    throw httpError('VALIDATION_FAILED', 422, `${field} 格式无效。`, field);
  }
  return value;
}

function optionalId(value: unknown, field: string): string | null {
  if (value === undefined || value === null || value === '') return null;
  return requiredId(value, field);
}

function parseLimit(value: string | null, fallback: number, maximum: number): number {
  if (value === null) return fallback;
  if (!/^\d+$/.test(value)) throw httpError('VALIDATION_FAILED', 400, 'limit 必须是非负整数。', 'limit');
  return Math.max(1, Math.min(maximum, Number(value)));
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw httpError('VALIDATION_FAILED', 422, '请求内容必须是 JSON 对象。');
  return value as Record<string, unknown>;
}

function stableStringify(value: unknown): string {
  return JSON.stringify(sortValue(value));
}

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortValue);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, nested]) => [key, sortValue(nested)]));
  }
  return value;
}

function isTerminal(state: TaskState): boolean {
  return ['succeeded', 'failed', 'cancelled', 'interrupted'].includes(state);
}
