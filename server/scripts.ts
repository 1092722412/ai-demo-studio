import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { scopePlanIssues, sourceRequirementIds } from './scope.js';
import { AiTaskError } from './ai/contracts.js';
import { workspaceConnectionId } from './settings.js';
import { readFile, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { strFromU8, strToU8, zipSync } from 'fflate';
import { createArtifactService, isSourcePath, openSourceArchive, recoverZipPublications, sourceArchiveLimit } from './artifacts.js';
import { checkPreparation, checkScriptManifest, currentPlan, currentProfile, planObject, PlanError, supportedActions, validatePlan, type Issue } from './plans.js';
import type { StudioRepository, TaskRecord } from './store/repository.js';
import { generatedStateLimit } from './system-source.js';
import { acceptedScenario, applyScenario, orderScenarios, planRecords, retargetExpiredMarkers, scenarioKey, scriptScenarios, type Scenario } from './script-scenarios.js';

type SourceRef = {
  projectId: string;
  artifactId: string;
  planToken: string;
  kind: 'generated' | 'imported';
  adapterId: string;
  archive: Uint8Array;
  confirmedRequirementIds?: readonly string[];
};

export type Preparation = { mode: 'projectData'; strategy: 'keep' | 'seed' | 'custom'; state?: unknown };
export type Manifest = {
  kind: 'script'; projectId: string; sourceArtifactId: string; planToken: string;
  entry: 'execute.py'; planFile: 'plan.json'; preparationFile: 'preparation.json'; supportedActions: readonly string[];
};
export type ScriptPackage = { manifest: Manifest; archive: Uint8Array };
type PlanSubmission = { draft: Record<string, unknown>; editToken: string };
type OperationDraft = { sourceId: string; editToken: string; body: Record<string, unknown>; generated?: Record<string, unknown> };
type RepairInput = { taskId: string; editToken: string; featureId: string; body: Record<string, unknown>; instruction: string; signal: AbortSignal };
type PreflightData = { initialState?: unknown };
export type RehearsalResult = { ok: true } | { ok: false; code: string; message: string; stepId?: string; checks?: unknown };
type OperationOptions = {
  defaultConnectionId?: string;
  draft(projectId: string, editToken: string): OperationDraft;
  preflight?(projectId: string, input: ReturnType<typeof compileInputs>, signal: AbortSignal,
    onStep: (stepId: string) => void, data: PreflightData): Promise<RehearsalResult>;
  rehearse?(projectId: string, taskId: string, input: ReturnType<typeof compileInputs>, signal: AbortSignal,
    onStep: (stepId: string) => void): Promise<RehearsalResult>;
  repair?(projectId: string, input: RepairInput): Promise<Record<string, unknown> | null>;
  prepare?(projectId: string, input: RepairInput): Promise<Record<string, unknown> | null>;
};
type Consent = { id: string; resolve: () => void };

const activeStates = new Set(['queued', 'running', 'waiting_input', 'cancelling']);
const maxReferenceBytes = 500_000;
const maxRepairsPerStep = 4;
const maxRepairsPerTask = 12;
const templateFiles = ['execute.py', 'README.md', 'requirements.txt'] as const;

function rejectSource(message: string, field?: string): never {
  throw new PlanError('SOURCE_CHECK_FAILED', message, 422, field);
}

export function sourceBindingIssue(draft: unknown, metadata: unknown): Issue | null {
  const fields = planObject(metadata);
  if ((fields?.sourceKind !== 'generated' && fields?.sourceKind !== 'imported') || typeof fields.adapterId !== 'string') {
    return { path: '/source', code: 'SOURCE_CHECK_FAILED', message: '当前源码缺少来源类型或适配器。' };
  }
  const source = planObject(planObject(draft)?.source);
  if (source?.kind === fields.sourceKind && source.adapterId === fields.adapterId) return null;
  return { path: '/source', code: 'SOURCE_CHECK_FAILED',
    message: `方案的来源类型或适配器与当前源码不一致。当前源码使用 ${fields.sourceKind} / ${fields.adapterId}。` };
}

async function sourceForScript(repository: StudioRepository, projectId: string, artifactId: string, planToken: string): Promise<SourceRef> {
  let source;
  try { source = repository.getArtifactPath(projectId, artifactId); }
  catch { rejectSource('当前源码路径超出项目边界。'); }
  if (source?.artifact.kind !== 'source' || source.artifact.state !== 'available') rejectSource('当前源码文件不可用。');
  const metadata = planObject(source.artifact.metadata);
  const kind = metadata?.sourceKind;
  const adapterId = metadata?.adapterId;
  if ((kind !== 'generated' && kind !== 'imported') || typeof adapterId !== 'string') rejectSource('当前源码缺少来源类型或适配器。');
  return { projectId, artifactId, planToken, kind, adapterId, archive: await readScriptArchive(source),
    confirmedRequirementIds: sourceRequirementIds(repository, projectId) };
}

function containsFragment(bytes: Uint8Array, fragment: string): boolean {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    const escaped = fragment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp('(?<![\\p{L}\\p{N}_$-])' + escaped + '(?![\\p{L}\\p{N}_$-])', 'u').test(text);
  } catch {
    return false;
  }
}

function checkSourceReferences(draft: unknown, archive: Uint8Array, includeSeed = false) {
  const features = planObject(draft)?.features;
  const entriesToRead = new Map<string, number>();
  const references = (Array.isArray(features) ? features : []).flatMap((feature, index) => {
    const reference = planObject(feature)?.sourceRef;
    if (typeof reference !== 'string') return [];
    const [path = '', fragment, ...extra] = reference.split('#');
    const valid = isSourcePath(path) && !extra.length && (fragment === undefined || fragment.trim().length > 0);
    if (valid) entriesToRead.set(path, maxReferenceBytes);
    return [{ path, fragment, valid, field: `/features/${index}/sourceRef` }];
  });
  if (includeSeed) entriesToRead.set('seed/state.json', generatedStateLimit);
  const { files } = openSourceArchive(archive, entriesToRead);
  const issues: Issue[] = [];
  for (const { path, fragment, valid, field } of references) {
    const message = !valid ? '请填写源码包内文件路径，或使用“文件路径#文本片段”。'
      : !Object.hasOwn(files, path) ? '当前源码包没有此文件，请填写包内相对路径。'
      : fragment && !containsFragment(files[path]!, fragment) ? '源码文件中找不到此文本片段，请核对 # 后的内容。' : null;
    if (message) issues.push({ path: field, code: 'SOURCE_CHECK_FAILED', message });
  }
  return { files, issues };
}

async function readScriptArchive(source: { path: string; artifact: { bytes: number } }) {
  try {
    const info = await stat(source.path);
    if (info.size > sourceArchiveLimit || info.size !== source.artifact.bytes) rejectSource('当前源码大小超限或已改变。');
    return await readFile(source.path);
  } catch (error) {
    if (error instanceof PlanError) throw error;
    rejectSource('当前源码文件不可用。');
  }
}

export function compileInputs(draft: unknown, source: SourceRef, profile: unknown) {
  const planFields = planObject(draft);
  const plan = { ...planFields, profile };
  const [issue] = validatePlan(plan);
  if (issue) throw new PlanError('VALIDATION_FAILED', issue.message, 422, issue.path);
  if (planFields!.projectId !== source.projectId) rejectSource('方案与源码不属于同一项目。', '/projectId');
  const binding = sourceBindingIssue(plan, { sourceKind: source.kind, adapterId: source.adapterId });
  if (binding) rejectSource(binding.message, binding.path);
  const data = planFields!.data as { resetStrategy: Preparation['strategy']; state?: unknown };
  const preparation: Preparation = { mode: 'projectData', strategy: data.resetStrategy };
  if (preparation.strategy !== 'keep' && (source.kind !== 'generated' || source.adapterId !== 'generated-local-node')) {
    rejectSource('当前项目适配器仅支持保留演示数据。', '/data/resetStrategy');
  }
  if (preparation.strategy === 'custom') {
    preparation.state = data.state;
    if (strToU8(JSON.stringify(preparation.state)).byteLength > generatedStateLimit) {
      rejectSource('自定义演示状态超过生成系统支持的大小。', '/data/state');
    }
  }
  if (!checkPreparation(preparation)) rejectSource('数据准备策略不符合执行交接契约。', '/data');
  const seedPath = 'seed/state.json';
  const confirmed = new Set(source.confirmedRequirementIds);
  const features = planFields!.features as Array<{ sourceRef: string; requirementId?: string }>;
  const { files, issues } = checkSourceReferences(draft, source.archive, preparation.strategy === 'seed');
  const [sourceIssue] = issues;
  if (sourceIssue) rejectSource(sourceIssue.message, sourceIssue.path);
  if (preparation.strategy === 'seed') {
    try {
      if (!Object.hasOwn(files, seedPath)) throw new Error();
      const seed = JSON.parse(strFromU8(files[seedPath]!));
      if (!planObject(seed) && !Array.isArray(seed)) throw new Error();
    } catch {
      rejectSource('当前源码缺少有效的 seed/state.json。', '/data/resetStrategy');
    }
  }
  for (const [i, feature] of features.entries()) {
    if (feature.requirementId && !confirmed.has(feature.requirementId)) {
      rejectSource('功能关联的条款尚未由人工确认。', '/features/' + i + '/requirementId');
    }
  }
  const manifest: Manifest = { kind: 'script', projectId: source.projectId, sourceArtifactId: source.artifactId,
    planToken: source.planToken, entry: 'execute.py', planFile: 'plan.json', preparationFile: 'preparation.json', supportedActions };
  if (!checkScriptManifest(manifest)) throw new PlanError('OUTPUT_INVALID', '脚本清单不符合执行交接契约。');
  return { plan, preparation, manifest };
}

async function packageScript({ plan, preparation, manifest }: ReturnType<typeof compileInputs>,
  scenarios: { key: string; part: Scenario }[] = []): Promise<ScriptPackage> {
  const templates = await Promise.all(templateFiles.map(async (name) =>
    [name, await readFile(fileURLToPath(new URL('../template/automation/' + name, import.meta.url)))] as const));
  const json = (value: unknown) => strToU8(JSON.stringify(value, null, 2) + '\n');
  const archive = zipSync({
    ...Object.fromEntries(templates),
    'plan.json': json(plan), 'preparation.json': json(preparation), 'manifest.json': json(manifest),
    ...Object.fromEntries(scenarios.map(({ key, part }) => [scenarioPath(String(part.feature.id)), json({ key, ...part })])),
  });
  return { manifest, archive };
}

export async function compileScript(plan: unknown, sourceRef: SourceRef, profile: unknown): Promise<ScriptPackage> {
  return packageScript(compileInputs(plan, sourceRef, profile));
}

export function recoverScriptPublications(repository: StudioRepository): void {
  recoverZipPublications(repository, 'script', (task) => task.kind === 'script', '脚本生成因工作台重启中断，请重新生成。');
}

function scenarioPath(id: string) { return `scenarios/${id}.json`; }

function validateOperationId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
}

export function createScriptService(repository: StudioRepository, options?: OperationOptions) {
  const artifacts = createArtifactService(repository);
  const jobs = new Map<string, Promise<void>>();
  const runs = new Map<string, { controller: AbortController; consent?: Consent }>();

  function priorRequest(projectId: string, requestId: string, request: Record<string, unknown>) {
    const existing = repository.getTaskByRequest(projectId, requestId);
    if (!existing) return null;
    if (existing.kind !== 'script' || !isDeepStrictEqual(existing.request, request)) {
      throw new PlanError('REQUEST_CONFLICT', '同一 requestId 已用于不同请求。', 409);
    }
    return { taskId: existing.id, state: existing.state };
  }

  function finish(tx: StudioRepository, task: TaskRecord, state: 'succeeded' | 'failed' | 'cancelled',
    payload: Record<string, unknown>) {
    const now = new Date().toISOString();
    tx.saveTask({ ...task, state, phase: state === 'succeeded' ? 'complete' : state, waitingInput: null, endedAt: now,
      ...(state === 'succeeded' ? { result: payload } : { error: payload }) });
    tx.appendEvent({ taskId: task.id, type: 'task.' + state, payload, createdAt: now });
  }

  async function run(task: TaskRecord, input: ReturnType<typeof compileInputs>, submission: PlanSubmission | null) {
    try {
      const { manifest, archive } = await packageScript(input);
      if (repository.getTask(task.id)?.state === 'running') {
        const artifact = await artifacts.publishArtifact(task.id, { kind: 'script', mime: 'application/zip',
          extension: '.zip', bytes: archive, metadata: manifest }, (tx, file) => {
          const project = tx.getProject(task.projectId)!;
          if (project.currentSourceId !== manifest.sourceArtifactId) {
            throw new PlanError('PLAN_STALE', '当前方案或源码已改变。', 409);
          }
          const now = new Date().toISOString();
          const published = submission ? tx.compareAndSavePlan({ projectId: task.projectId,
            expectedEditToken: submission.editToken, nextEditToken: manifest.planToken, sourceArtifactId: manifest.sourceArtifactId,
            body: submission.draft, state: 'ready', updatedAt: now }).saved
            : tx.markPlanReady(task.projectId, manifest.planToken, manifest.sourceArtifactId);
          if (!published) throw new PlanError('PLAN_STALE', '当前方案或源码已改变。', 409);
          tx.updateProject({ ...project, stage: 'plan', updatedAt: now });
          finish(tx, task, 'succeeded', { artifactId: file.id, manifest });
        });
        if (artifact.state === 'available') return;
      }
      repository.transaction((tx) => finish(tx, task, 'cancelled',
        { code: 'TASK_CANCELLED', message: '脚本生成已停止。', retryable: false }));
    } catch (error) {
      repository.transaction((tx) => {
        if (tx.getTask(task.id)?.state === 'cancelling') {
          finish(tx, task, 'cancelled', { code: 'TASK_CANCELLED', message: '脚本生成已停止。', retryable: false });
          return;
        }
        const payload = error instanceof PlanError ? { code: error.code, message: error.message, field: error.field }
          : { code: 'OUTPUT_INVALID', message: '无法完成脚本打包。' };
        finish(tx, task, 'failed', { ...payload, retryable: false });
      });
    }
  }

  function changePhase(taskId: string, phase: string, label: string, status: { state?: TaskRecord['state'];
    waitingInput?: { confirmationId: string } | null; details?: Record<string, unknown> } = {}) {
    repository.transaction((tx) => {
      const task = tx.getTask(taskId);
      if (!task || task.state === 'cancelling' || task.endedAt) return;
      const state = status.state ?? task.state;
      tx.saveTask({ ...task, state, phase, waitingInput: status.waitingInput ?? null });
      tx.appendEvent({ taskId, type: 'task.phase', payload: { phase, state, label, ...status.details }, createdAt: new Date().toISOString() });
    });
  }

  function awaitConsent(task: TaskRecord, execution: { controller: AbortController; consent?: Consent }) {
    const signal = execution.controller.signal;
    signal.throwIfAborted();
    const id = randomUUID();
    return new Promise<void>((resolve, reject) => {
      const abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      execution.consent = { id, resolve: () => { signal.removeEventListener('abort', abort); resolve(); } };
      changePhase(task.id, 'rehearsal_consent', '等待确认开始前台自测', { state: 'waiting_input', waitingInput: { confirmationId: id } });
    }).finally(() => { delete execution.consent; });
  }

  function requireCurrent(projectId: string, snapshot: OperationDraft, planToken: string) {
    if (options!.draft(projectId, snapshot.editToken).sourceId !== snapshot.sourceId ||
      repository.getProject(projectId)?.currentSourceId !== snapshot.sourceId ||
      currentPlan(repository, projectId).editToken !== planToken) {
      throw new PlanError('PLAN_STALE', '操作方案或源码已改变，请重新生成演示脚本。', 409);
    }
  }

  function requireCoverage(projectId: string, body: Record<string, unknown>) {
    const issue = scopePlanIssues(repository, projectId, body)[0];
    if (issue) throw new PlanError('VALIDATION_FAILED', issue.message, 422, issue.path);
  }

  async function cachedScenarios(projectId: string, sourceId: string, parts: Scenario[]) {
    const latest = repository.listArtifacts(projectId, 'script').filter(({ state, metadata, taskId }) => {
      const meta = planObject(metadata);
      return state === 'available' && meta?.sourceArtifactId === sourceId && typeof meta.operationPlanToken === 'string' &&
        !!taskId && repository.getTask(taskId)?.state === 'succeeded';
    })
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
    if (!latest) return new Map<string, { key: string; part: Scenario }>();
    try {
      const file = repository.getArtifactPath(projectId, latest.id);
      if (!file) return new Map();
      const names = new Map(parts.map(({ feature }) => [scenarioPath(String(feature.id)), 1_048_576]));
      const { files } = openSourceArchive(await readScriptArchive(file), names);
      return new Map(Object.values(files).map((bytes) => {
        const { key, ...part } = JSON.parse(strFromU8(bytes)) as Scenario & { key: string };
        return [String(part.feature.id), { key, part }] as const;
      }));
    } catch { return new Map<string, { key: string; part: Scenario }>(); }
  }

  function rehearsalDetails(body: Record<string, unknown>, stepId: string, checks?: unknown) {
    const step = planRecords(body.steps).find(({ id }) => id === stepId);
    const feature = planRecords(body.features).find(({ id }) => id === step?.featureId);
    return { stepId, featureId: step?.featureId, label: [feature?.title, step?.title || step?.operation].filter(Boolean).join(' · '),
      ...(checks !== undefined ? { checks } : {}) };
  }

  async function publishVerifiedScript(task: TaskRecord, snapshot: OperationDraft, source: SourceRef,
    readyToken: string, body: Record<string, unknown>, input: ReturnType<typeof compileInputs>, keys: Map<string, string>,
    verification: 'browser' | 'desktop', signal: AbortSignal) {
    const output = await packageScript(input, scriptScenarios(body).map((part) => ({ key: keys.get(String(part.feature.id))!, part })));
    signal.throwIfAborted();
    await artifacts.publishArtifact(task.id, { kind: 'script', mime: 'application/zip', extension: '.zip', bytes: output.archive,
      metadata: { ...output.manifest, operationPlanToken: snapshot.editToken, verification } }, (tx, file) => {
      requireCurrent(task.projectId, snapshot, readyToken);
      requireCoverage(task.projectId, body);
      const project = tx.getProject(task.projectId)!;
      const now = new Date().toISOString();
      const published = tx.compareAndSavePlan({ projectId: task.projectId, expectedEditToken: readyToken,
        nextEditToken: output.manifest.planToken, sourceArtifactId: snapshot.sourceId, body, state: 'ready', updatedAt: now });
      if (!published.saved) throw new PlanError('PLAN_STALE', '操作方案或源码已改变，请重新生成演示脚本。', 409);
      tx.updateProject({ ...project, stage: 'plan', updatedAt: now });
      finish(tx, task, 'succeeded', { artifactId: file.id, manifest: output.manifest, verification });
    });
    if (repository.getTask(task.id)?.state === 'succeeded') return;
    signal.throwIfAborted();
    throw new PlanError('PLAN_STALE', '方案或任务状态已变更，脚本未发布。', 409);
  }

  async function runOperation(task: TaskRecord, snapshot: OperationDraft, source: SourceRef, readyToken: string,
    execution: { controller: AbortController; consent?: Consent }, profile: ReturnType<typeof currentProfile>) {
    const signal = execution.controller.signal;
    let details: Record<string, unknown> = {};
    try {
      let body = orderScenarios(snapshot.body);
      const bases = scriptScenarios(body);
      const generated = new Map(scriptScenarios(snapshot.generated ?? {}).map((part) => [part.feature.id, part]));
      const keys = new Map(bases.map((part) => [String(part.feature.id), scenarioKey(part, body)]));
      const cached = await cachedScenarios(task.projectId, source.artifactId, bases);
      for (const base of bases) {
        const featureId = String(base.feature.id);
        const previous = cached.get(featureId);
        if (previous?.key === keys.get(featureId)) {
          const reused = applyScenario(body, previous!.part);
          if (reused) { body = reused; continue; }
        }
        const missing = !base.feature.sourceRef || base.steps.some(({ actions, checks }) => !planRecords(actions).length || !planRecords(checks).length);
        const intent = (part: Scenario) => ({ outcome: part.feature.outcome, prerequisite: part.feature.prerequisite,
          steps: part.steps.map(({ id, operation, expectedResult }) => ({ id, operation, expectedResult })) });
        const baseline = previous?.part ?? generated.get(featureId);
        const changed = baseline ? !isDeepStrictEqual(intent(base), intent(baseline))
          : base.steps.some(({ operation }) => typeof operation === 'string' && operation.trim());
        if (!options!.prepare || (!missing && !changed)) continue;
        signal.throwIfAborted();
        details = { featureId, label: base.feature.title };
        changePhase(task.id, 'compile_scenario', `正在生成「${String(base.feature.title)}」的执行步骤`, { details });
        const proposed = await options!.prepare(task.projectId, { taskId: task.id, editToken: snapshot.editToken, featureId,
          body, signal, instruction: '仅为指定方案生成受控操作与结果检查，保留方案和步骤的业务文字、编号、讲解、字幕、标注以及其他方案。依据实际源码填写该项的 sourceRef、定位、动作和检查。无法推导时请返回空结果。' });
        const accepted = proposed && acceptedScenario(body, proposed, featureId);
        if (!accepted) throw new PlanError('REHEARSAL_NEEDS_INPUT', '无法从这项方案确定执行方式，请补充操作或预期结果。', 422);
        body = accepted;
      }
      details = {};
      const repairs = new Map<string, { attempts: number; evidence: string[] }>();
      const tried = [body];
      const preflightData: PreflightData = {};
      let totalRepairs = 0;
      const verification = options!.preflight ? 'browser' : 'desktop';
      const verificationLabel = verification === 'browser' ? '浏览器自测' : '桌面自测';
      for (;;) {
        signal.throwIfAborted();
        requireCurrent(task.projectId, snapshot, readyToken);
        requireCoverage(task.projectId, body);
        const input = compileInputs(body, source, profile);
        requireCurrent(task.projectId, snapshot, readyToken);
        let result: RehearsalResult;
        if (options!.preflight) {
          const verify = () => options!.preflight!(task.projectId, input, signal, (stepId) => {
            const progress = rehearsalDetails(body, stepId);
            changePhase(task.id, 'rehearsal_preflight', `浏览器自测 · ${progress.label || '执行演示步骤'}`, { details: progress });
          }, preflightData);
          changePhase(task.id, 'rehearsal_preflight', '正在浏览器自测演示脚本');
          result = await verify();
          if (!result.ok && result.code === 'PREFLIGHT_UNAVAILABLE') {
            signal.throwIfAborted();
            requireCurrent(task.projectId, snapshot, readyToken);
            changePhase(task.id, 'rehearsal_preflight', '正在重建浏览器自测会话');
            result = await verify();
          }
        } else {
          await awaitConsent(task, execution);
          signal.throwIfAborted();
          requireCurrent(task.projectId, snapshot, readyToken);
          requireCoverage(task.projectId, body);
          result = await options!.rehearse!(task.projectId, task.id, input, signal, (stepId) => {
            const progress = rehearsalDetails(body, stepId);
            changePhase(task.id, 'rehearsal_step', progress.label || '正在自测操作步骤', { details: progress });
          });
        }
        signal.throwIfAborted();
        if (result.ok) {
          await publishVerifiedScript(task, snapshot, source, readyToken, body, input, keys, verification, signal);
          return;
        }
        details = result.stepId ? rehearsalDetails(body, result.stepId, result.checks) : {};
        if (result.code === 'TASK_CANCELLED') { execution.controller.abort(); signal.throwIfAborted(); }
        const realigned = verification === 'browser' && result.code === 'STEP_FAILED' && result.stepId
          ? retargetExpiredMarkers(body, result.stepId, result.checks) : undefined;
        if (realigned && !tried.some((previous) => isDeepStrictEqual(previous, realigned))) {
          // 复测必须定位新的标框，同时继续验证前一步的提示及后续业务结果。
          body = realigned;
          tried.push(body);
          changePhase(task.id, 'rehearsal_repair', '将短时提示标框改为本步骤已核对的结果，重新自测', { details });
          continue;
        }
        const featureId = details.featureId;
        if (result.code !== 'STEP_FAILED' || !result.stepId || typeof featureId !== 'string' || !options!.repair) {
          throw new PlanError(result.code, result.message, 422);
        }
        let candidate: Record<string, unknown> | null = null;
        const repair = repairs.get(result.stepId) ?? { attempts: 0, evidence: [] };
        repairs.set(result.stepId, repair);
        repair.evidence.push(`实测失败：${result.message}。${JSON.stringify(result.checks ?? []).slice(0, 1300)}`);
        while (repair.attempts < maxRepairsPerStep && totalRepairs < maxRepairsPerTask && !candidate) {
          signal.throwIfAborted();
          requireCurrent(task.projectId, snapshot, readyToken);
          const attempt = ++repair.attempts;
          totalRepairs++;
          changePhase(task.id, 'rehearsal_repair', `正在自动修复失败步骤（第 ${attempt} 轮）`, { details });
          let proposed;
          try {
            proposed = await options!.repair(task.projectId, { taskId: task.id, editToken: snapshot.editToken, featureId, body, signal,
              instruction: `依据源码和${verificationLabel}修正步骤 ${result.stepId} 的定位、动作或等待时间。保留业务内容、全部结果检查和其他步骤。每次从初始演示数据执行完整脚本。根据以下记录提出与已试方法不同的修复。\n${repair.evidence.join('\n').slice(-4000)}` });
          } catch (error) {
            if (!(error instanceof AiTaskError || error instanceof PlanError) ||
                !['OUTPUT_INVALID', 'SOURCE_CHECK_FAILED'].includes(error.code)) throw error;
            repair.evidence.push(`上一轮交付未被接受：${error.message}`);
            continue;
          }
          const accepted = proposed && acceptedScenario(body, proposed, featureId, result.stepId);
          if (!accepted || isDeepStrictEqual(accepted, body)) {
            repair.evidence.push(!proposed || isDeepStrictEqual(accepted, body) ? '上一轮未提供有效改动。'
              : '上一轮改动超出范围，请只修正失败步骤并保留所有结果检查。');
            continue;
          }
          if (tried.some((previous) => isDeepStrictEqual(previous, accepted))) {
            repair.evidence.push('上一轮返回了已验证过的候选，请换一种修复方法。');
            continue;
          }
          try {
            compileInputs(accepted, source, profile);
            candidate = accepted;
            const changed = planRecords(accepted.steps).find(({ id }) => id === result.stepId);
            const previousElements = new Map(planRecords(body.elements).map((element) => [element.id, element]));
            const elements = planRecords(accepted.elements).filter((element) => !isDeepStrictEqual(previousElements.get(element.id), element));
            repair.evidence.push(`第 ${attempt} 轮待验证：${JSON.stringify({ actions: changed?.actions, timeoutMs: changed?.timeoutMs, elements }).slice(0, 1200)}`);
          } catch (error) {
            if (!(error instanceof PlanError)) throw error;
            repair.evidence.push(`上一轮未通过脚本校验。${error.message} ${error.field ?? ''}`);
          }
        }
        if (!candidate) throw new PlanError('REHEARSAL_NEEDS_INPUT',
          `已自动尝试修复 ${totalRepairs} 轮，${verificationLabel}仍未通过。${result.message}`, 422);
        body = candidate;
        tried.push(body);
      }
    } catch (error) {
      const cancelled = signal.aborted || repository.getTask(task.id)?.state === 'cancelling';
      const payload = cancelled ? { code: 'TASK_CANCELLED', message: '演示脚本生成或自测已停止。' }
        : error instanceof PlanError ? { ...details, code: error.code, message: error.message, field: error.field }
          : error instanceof AiTaskError ? { ...details, code: error.code, message: error.message }
          : { ...details, code: 'OUTPUT_INVALID', message: '无法完成演示脚本生成或自测。' };
      repository.transaction((tx) => finish(tx, task, cancelled ? 'cancelled' : 'failed', { ...payload, retryable: !cancelled }));
    }
  }

  async function startOperation(projectId: string, requestId: string, operationPlanToken: string) {
    if (!options?.preflight && !options?.rehearse) throw new PlanError('VALIDATION_FAILED', '当前工作台未配置演示脚本自测。', 422);
    const request = { operation: 'rehearse_script', operationPlanToken };
    const reused = priorRequest(projectId, requestId, request);
    if (reused) return reused;
    const snapshot = options.draft(projectId, operationPlanToken);
    const profile = currentProfile(repository, projectId);
    const readyToken = currentPlan(repository, projectId).editToken;
    if (repository.listTasks(projectId).some(({ state }) => activeStates.has(state))) {
      throw new PlanError('RESOURCE_BUSY', '该项目已有任务正在执行。', 409);
    }
    // 脚本可能在预检失败后才需要 AI。允许未选连接时本地通过，禁止途中改用新账号。
    const selectedConnection = (tx: StudioRepository) => {
      if (!options.prepare && !options.repair) return null;
      const id = workspaceConnectionId(tx, tx.getProject(projectId)?.connectionId ?? options.defaultConnectionId);
      return id ? tx.getConnection(id) : null;
    };
    const connection = selectedConnection(repository);
    const source = await sourceForScript(repository, projectId, snapshot.sourceId, randomUUID());
    const binding = sourceBindingIssue(snapshot.body, { sourceKind: source.kind, adapterId: source.adapterId });
    if (binding) rejectSource(binding.message, binding.path);
    const now = new Date().toISOString();
    const task: TaskRecord = { id: 't-' + randomUUID(), projectId, connectionId: connection?.id ?? null,
      kind: 'script', purpose: 'rehearsal', state: 'running', phase: 'compile_script',
      input: { operationPlanToken, manifest: { sourceArtifactId: source.artifactId } }, requestId, request, createdAt: now, startedAt: now };
    const accepted = repository.transaction((tx) => {
      const existing = priorRequest(projectId, requestId, request);
      if (existing) return existing;
      requireCurrent(projectId, snapshot, readyToken);
      if (!isDeepStrictEqual(connection, selectedConnection(tx))) {
        throw new PlanError('EDIT_CONFLICT', 'AI 连接已改变，请重新生成脚本。', 409);
      }
      if (tx.listTasks(projectId).some(({ state }) => activeStates.has(state))) {
        throw new PlanError('RESOURCE_BUSY', '该项目已有任务正在执行。', 409);
      }
      tx.saveTask(task);
      tx.appendEvent({ taskId: task.id, type: 'task.started', payload: { state: task.state }, createdAt: now });
      return { taskId: task.id, state: task.state };
    });
    if (accepted.taskId === task.id) {
      const execution = { controller: new AbortController() };
      runs.set(task.id, execution);
      const job = runOperation(task, structuredClone(snapshot), source, readyToken, execution, profile).finally(() => {
        runs.delete(task.id);
        jobs.delete(task.id);
      });
      jobs.set(task.id, job);
      void job.catch(() => {});
    }
    return accepted;
  }

  return {
    confirm(projectId: string, taskId: string, body: unknown) {
      const task = repository.getTask(taskId);
      if (!task || task.projectId !== projectId || task.purpose !== 'rehearsal') {
        throw new PlanError('VALIDATION_FAILED', '未找到此项目的自测任务。', 404);
      }
      const execution = runs.get(taskId);
      const request = planObject(body);
      if (task.state !== 'waiting_input' || !execution?.consent || request?.confirmationId !== execution.consent.id) {
        throw new PlanError('EDIT_CONFLICT', '本次自测确认已失效，请刷新任务状态。', 409);
      }
      changePhase(taskId, 'rehearsal_running', '正在准备前台自测', { state: 'running' });
      execution.consent.resolve();
      return { taskId, state: 'running' };
    },
    async sourceIssues(plan: { projectId: string; sourceArtifactId: string | null; state: string; draft: unknown }): Promise<Issue[]> {
      const features = planObject(plan.draft)?.features;
      if (!plan.sourceArtifactId || plan.state === 'needs_update' || !Array.isArray(features) || !features.length) return [];
      if (repository.getProject(plan.projectId)?.currentSourceId !== plan.sourceArtifactId) return [];
      try {
        const source = repository.getArtifactPath(plan.projectId, plan.sourceArtifactId);
        if (source?.artifact.kind !== 'source' || source.artifact.state !== 'available') rejectSource('当前源码文件不可用。');
        const binding = sourceBindingIssue(plan.draft, source.artifact.metadata);
        return [...(binding ? [binding] : []), ...checkSourceReferences(plan.draft, await readScriptArchive(source)).issues];
      } catch (error) {
        return [{ path: '/source', code: 'SOURCE_CHECK_FAILED', message: error instanceof PlanError ? error.message : '当前源码文件不可用。' }];
      }
    },
    async start(projectId: string, body: unknown) {
      const request = planObject(body);
      const requestId = request?.requestId;
      if (!request || typeof requestId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(requestId)) {
        throw new PlanError('VALIDATION_FAILED', '脚本生成请求必须包含有效的 requestId。', 422, 'requestId');
      }
      if (Object.hasOwn(request, 'operationPlanToken')) {
        if (Object.keys(request).length !== 2 || !validateOperationId(request.operationPlanToken)) {
          throw new PlanError('VALIDATION_FAILED', '请提交有效的操作方案版本。', 422);
        }
        return startOperation(projectId, requestId, request.operationPlanToken);
      }
      const draft = planObject(request.draft);
      const editToken = request.editToken;
      const submission = draft && typeof editToken === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(editToken)
        ? { draft, editToken } : null;
      if (Object.keys(request).length !== (submission ? 3 : 1)) {
        throw new PlanError('VALIDATION_FAILED', '请提交方案草稿及其版本。', 422);
      }
      const operation = { operation: 'compile_script', ...submission };
      const reused = priorRequest(projectId, requestId, operation);
      if (reused) return reused;
      const plan = currentPlan(repository, projectId);
      if (submission && submission.editToken !== plan.editToken) {
        throw new PlanError('EDIT_CONFLICT', '方案已被其他操作修改，请重新读取。', 409);
      }
      const planBody = submission?.draft ?? plan.body;
      const [issue] = validatePlan({ ...planObject(planBody), profile: currentProfile(repository, projectId) });
      if (issue) throw new PlanError('VALIDATION_FAILED', issue.message, 422, issue.path);
      if (repository.listTasks(projectId).some(({ state }) => activeStates.has(state))) {
        throw new PlanError('RESOURCE_BUSY', '该项目已有任务正在执行。', 409);
      }
      const project = repository.getProject(projectId)!;
      const coverage = scopePlanIssues(repository, projectId, planBody)[0];
      if (coverage) throw new PlanError('VALIDATION_FAILED', coverage.message, 422, coverage.path);
      const sourceId = project.currentSourceId;
      if (!sourceId) rejectSource('请先发布当前项目的源码。');
      if (project.stage === 'requirements' || project.stage === 'system') {
        throw new PlanError('PLAN_STALE', '请先根据最新需求更新系统源码。', 409);
      }
      if (!submission && (plan.state === 'needs_update' || plan.sourceArtifactId !== sourceId)) {
        throw new PlanError('PLAN_STALE', '请依据当前源码重新核对并保存方案。', 409);
      }
      const source = await sourceForScript(repository, projectId, sourceId, submission ? randomUUID() : plan.editToken);
      const profile = currentProfile(repository, projectId);
      const input = compileInputs(planBody, source, profile);
      const now = new Date().toISOString();
      const task: TaskRecord = { id: 't-' + randomUUID(), projectId, kind: 'script', state: 'running', phase: 'compile_script',
        input: { manifest: input.manifest, profile }, requestId, request: operation, createdAt: now, startedAt: now };
      const accepted = repository.transaction((tx) => {
        const existing = priorRequest(projectId, requestId, operation);
        if (existing) return existing;
        if (tx.getProject(projectId)?.currentSourceId !== sourceId || currentPlan(tx, projectId).editToken !== plan.editToken) {
          throw new PlanError('PLAN_STALE', '方案或源码已改变，请重新读取。', 409);
        }
        const scopeIssue = scopePlanIssues(tx, projectId, planBody)[0];
        if (scopeIssue) throw new PlanError('PLAN_STALE', scopeIssue.message, 409, scopeIssue.path);
        if (tx.listTasks(projectId).some(({ state }) => activeStates.has(state))) {
          throw new PlanError('RESOURCE_BUSY', '该项目已有任务正在执行。', 409);
        }
        tx.saveTask(task);
        tx.appendEvent({ taskId: task.id, type: 'task.started', payload: { state: task.state }, createdAt: now });
        return { taskId: task.id, state: task.state };
      });
      if (accepted.taskId === task.id) {
        const job = run(task, input, submission).finally(() => jobs.delete(task.id));
        jobs.set(task.id, job);
        void job.catch(() => {});
      }
      return accepted;
    },
    cancel(task: TaskRecord) {
      if (!jobs.has(task.id) || !['running', 'waiting_input', 'cancelling'].includes(task.state)) return false;
      if (task.state !== 'cancelling') repository.transaction((tx) => {
        tx.saveTask({ ...task, state: 'cancelling', phase: 'cancelling', waitingInput: null });
        tx.appendEvent({ taskId: task.id, type: 'task.phase', payload: { phase: 'cancelling' }, createdAt: new Date().toISOString() });
      });
      runs.get(task.id)?.controller.abort();
      return true;
    },
    async close() {
      for (const { controller } of runs.values()) controller.abort();
      await Promise.allSettled(jobs.values());
    },
  };
}
