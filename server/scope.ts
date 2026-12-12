import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { isStoryboardScene } from '../shared/storyboard.mjs';
import { PlanError, planObject, type Issue } from './plans.js';
import { stableStringify, type ProjectRecord, type ProjectScope, type ScopeItem, type StudioRepository } from './store/repository.js';

const activeStates = new Set(['queued', 'running', 'waiting_input', 'cancelling']);
export const scopeItemLimit = 200;
export const scopeFieldLimits = { text: 12_000, system: 2_000, demonstration: 4_000, outcome: 4_000,
  question: 2_000, recommendation: 2_000 } as const;
export const scopeSourceLimits = { artifactId: 128, locator: 200, quote: 2_000 } as const;
const previewTarget = /^[A-Za-z][A-Za-z0-9_-]{0,59}$/;

function scopeContent(item: ScopeItem) {
  return [
    item.id, item.text, item.system, item.demonstration, item.outcome, item.origin, item.question, item.recommendation, item.excluded,
    item.sourceRef && [item.sourceRef.artifactId, item.sourceRef.locator, item.sourceRef.quote],
  ];
}

export function scopeToken(project: ProjectRecord, items: ScopeItem[]) {
  return createHash('sha256').update(JSON.stringify([project.brief, items.map(scopeContent)])).digest('hex');
}

export function storyboardToken(item: ScopeItem): string {
  return createHash('sha256').update(stableStringify([scopeContent(item), item.scene ?? null])).digest('hex');
}

function fieldText(value: unknown, path: string, limit: number, optional = false) {
  if (optional && value === undefined) return '';
  if (typeof value !== 'string' || value.trim().length > limit || (!optional && !value.trim())) {
    throw new PlanError('VALIDATION_FAILED', '需求字段为空或超出长度限制。', 422, path);
  }
  return value.trim();
}

function normalizeItems(repository: StudioRepository, projectId: string, values: unknown, previous: ScopeItem[], analysis = false) {
  if (!Array.isArray(values) || values.length > scopeItemLimit) throw new PlanError('VALIDATION_FAILED', '需求表最多支持 200 项。', 422, '/items');
  const existing = new Map(previous.map((entry) => [entry.id, entry]));
  const seen = new Set<string>();
  return values.map((value, index): ScopeItem => {
    const path = '/items/' + index;
    const item = planObject(value);
    if (!item) throw new PlanError('VALIDATION_FAILED', '需求条目必须是对象。', 422, path);
    const old = typeof item.id === 'string' ? existing.get(item.id) : undefined;
    if (item.id !== undefined && !analysis && (!old || seen.has(old.id))) {
      throw new PlanError('VALIDATION_FAILED', '需求条目编号无效或重复。', 422, path + '/id');
    }
    const id = old?.id ?? 'r-' + randomUUID();
    seen.add(id);
    let sourceRef = old?.sourceRef ?? null;
    if (analysis && item.sourceRef != null) {
      const ref = planObject(item.sourceRef);
      const artifactId = fieldText(ref?.artifactId, path + '/sourceRef/artifactId', scopeSourceLimits.artifactId);
      const artifact = repository.getArtifact(artifactId, projectId);
      if (artifact?.kind !== 'attachment' || artifact.state !== 'available') {
        throw new PlanError('VALIDATION_FAILED', '需求出处必须引用本项目的可用附件。', 422, path + '/sourceRef');
      }
      sourceRef = { artifactId, locator: fieldText(ref?.locator, path + '/sourceRef/locator', scopeSourceLimits.locator),
        quote: fieldText(ref?.quote, path + '/sourceRef/quote', scopeSourceLimits.quote) };
    }
    const normalized: ScopeItem = { id, sourceRef, origin: old?.origin ?? (analysis ? 'analysis' : 'user'), excluded: item.excluded === true,
      text: fieldText(item.text, path + '/text', scopeFieldLimits.text), system: fieldText(item.system, path + '/system', scopeFieldLimits.system, true),
      demonstration: fieldText(item.demonstration, path + '/demonstration', scopeFieldLimits.demonstration, true),
      outcome: fieldText(item.outcome, path + '/outcome', scopeFieldLimits.outcome, true),
      question: fieldText(item.question, path + '/question', scopeFieldLimits.question, true),
      recommendation: fieldText(item.recommendation, path + '/recommendation', scopeFieldLimits.recommendation, true) };
    // 旧行可能没有建议字段，保留原表示以兼容已确认的范围令牌。
    if (old && old.recommendation === undefined && !normalized.recommendation) delete normalized.recommendation;
    if (analysis && item.scene != null) {
      if (!isStoryboardScene(item.scene)) throw new PlanError('OUTPUT_INVALID', '需求样片未通过结构校验。', 422, path + '/scene');
      normalized.scene = item.scene;
    } else if (old?.scene && isDeepStrictEqual(scopeContent(old), scopeContent({ ...normalized, excluded: old.excluded }))) {
      normalized.scene = old.scene;
    }
    return normalized;
  });
}

export function validateScopeUpdateIds(values: unknown, validIds: readonly (string | undefined)[]) {
  const available = new Set(validIds);
  if (Array.isArray(values)) for (const value of values) {
    const id = planObject(value)?.id;
    if (id !== undefined && (typeof id !== 'string' || !available.delete(id))) {
      throw new PlanError('OUTPUT_INVALID', '需求更新返回了无效、已排除或重复的条目编号。');
    }
  }
}

export function applyScopeAnalysis(repository: StudioRepository, projectId: string, values: unknown) {
  const scope = repository.getScope(projectId);
  if (!scope) return { scopeChanged: false, storyboardChanged: false };
  validateScopeUpdateIds(values, scope.items.filter(({ excluded }) => !excluded).map(({ id }) => id));
  const proposed = normalizeItems(repository, projectId, values, scope.items, true);
  const comparable = (item: ScopeItem) => item.sourceRef
    ? JSON.stringify([item.sourceRef.artifactId, item.sourceRef.locator, item.sourceRef.quote]) : item.text.replace(/\s+/g, '');
  const existing = new Set(scope.items.flatMap((item) => [comparable(item), item.text.replace(/\s+/g, '')]));
  const previous = new Map(scope.items.map((item) => [item.id, item]));
  const replacements = proposed.filter((item) => previous.has(item.id) && !isDeepStrictEqual(previous.get(item.id), item));
  const additions = proposed.filter((item) => !previous.has(item.id)).filter((item) => {
    const key = comparable(item);
    const text = item.text.replace(/\s+/g, '');
    if (existing.has(key) || existing.has(text)) return false;
    existing.add(key);
    existing.add(text);
    return true;
  });
  if (additions.length || replacements.length) {
    const replaced = new Map(replacements.map((item) => [item.id, item]));
    const items = [...scope.items.map((item) => replaced.get(item.id) ?? item), ...additions];
    if (items.length > scopeItemLimit) throw new PlanError('VALIDATION_FAILED', '需求表最多支持 200 项。', 422, '/items');
    const scopeChanged = additions.length > 0 || replacements.some((item) =>
      !isDeepStrictEqual(scopeContent(previous.get(item.id)!), scopeContent(item)));
    const storyboardChanged = additions.some((item) => item.scene != null) || replacements.some((item) =>
      !isDeepStrictEqual(previous.get(item.id)?.scene ?? null, item.scene ?? null));
    repository.saveScope(projectId, { items, confirmedToken: scopeChanged ? null : scope.confirmedToken });
    return { scopeChanged, storyboardChanged };
  }
  return { scopeChanged: false, storyboardChanged: false };
}

export function applyStoryboardFeedback(repository: StudioRepository, projectId: string, itemId: string, expectedToken: string,
  scene: unknown, requirement: unknown): boolean {
  const scope = repository.getScope(projectId);
  const current = scope?.items.find((item) => item.id === itemId);
  if (!scope || !current || current.excluded || storyboardToken(current) !== expectedToken) {
    throw new PlanError('EDIT_CONFLICT', '该需求或样片已有变更，请刷新后重试。', 409);
  }
  if (!isStoryboardScene(scene)) throw new PlanError('OUTPUT_INVALID', '单项反馈未返回有效样片。');
  let next = { ...current, scene };
  if (requirement !== null) {
    const update = planObject(requirement);
    if (update?.id !== itemId || update.excluded === true) throw new PlanError('OUTPUT_INVALID', '样片反馈只能更新当前需求。');
    const [item] = normalizeItems(repository, projectId, [{ ...update, scene }], [current], true);
    next = { ...item, scene };
  }
  const scopeChanged = !isDeepStrictEqual(scopeContent(current), scopeContent(next));
  repository.saveScope(projectId, { items: scope.items.map((item) => item.id === itemId ? next : item),
    confirmedToken: scopeChanged ? null : scope.confirmedToken });
  return scopeChanged;
}

export function confirmedScope(project: ProjectRecord, scope: ProjectScope | null) {
  return scope && scope.confirmedToken === scopeToken(project, scope.items) ? scope.confirmedToken : null;
}

export function latestScopeBatch(repository: StudioRepository, projectId: string) {
  return repository.listTasks(projectId).find((task) =>
    task.kind === 'ai' && task.purpose === 'requirements' && Array.isArray(planObject(task.request)?.scopeAnswers));
}

export function createScopeService(repository: StudioRepository) {
  function read(projectId: string) {
    const project = repository.getProject(projectId);
    if (!project) throw new PlanError('VALIDATION_FAILED', '找不到此项目。', 404);
    const scope = repository.getScope(projectId);
    const items = scope?.items ?? repository.listRequirements(projectId).map((item): ScopeItem => ({
      id: item.id, text: item.text, outcome: item.outcome, sourceRef: item.sourceRef,
      origin: 'analysis', excluded: false, system: '', demonstration: '', question: '', recommendation: '',
    }));
    const editToken = scopeToken(project, items);
    const binding = sourceScope(repository, projectId);
    const latestBatch = scope ? latestScopeBatch(repository, projectId) : undefined;
    const retryScopeTaskId = latestBatch?.state === 'failed' && planObject(latestBatch.request)?.scopeToken === editToken
      ? latestBatch.id : null;
    return { enabled: Boolean(scope), items: items.map((item) => scope && !item.excluded ? { ...item, sceneToken: storyboardToken(item) } : item),
      editToken, confirmed: Boolean(scope?.confirmedToken === editToken),
      publishedToken: binding.token, previewTargets: binding.previewTargets, retryScopeTaskId };
  }

  return { read, save(projectId: string, body: unknown, token: string | null) {
    if (!token) throw new PlanError('EDIT_PRECONDITION_REQUIRED', '保存需求表必须提供 If-Match。', 428);
    const input = planObject(body);
    return repository.transaction((tx) => {
      const current = read(projectId);
      if (token.replace(/^"([^"\s]+)"$/, '$1') !== current.editToken) {
        throw new PlanError('EDIT_CONFLICT', '需求表已有更新，请刷新后再编辑。', 409);
      }
      if (tx.listTasks(projectId).some(({ state }) => activeStates.has(state))) {
        throw new PlanError('RESOURCE_BUSY', '项目有任务正在执行，暂时不能修改需求表。', 409);
      }
      const prior = tx.getScope(projectId);
      const previous = prior?.items ?? current.items;
      const items = normalizeItems(tx, projectId, input?.items, previous);
      const retained = new Set(items.map(({ id }) => id));
      items.push(...previous.filter((item) => item.origin === 'analysis' && !retained.has(item.id))
        .map((item) => ({ ...item, excluded: true })));
      if (items.length > 200) throw new PlanError('VALIDATION_FAILED', '需求表最多支持 200 项。', 422, '/items');
      const active = items.filter(({ excluded }) => !excluded);
      if (input?.confirm === true && (!active.length || active.some((item) =>
        !item.system || !item.demonstration || !item.outcome || item.question))) {
        throw new PlanError('SCOPE_INCOMPLETE', '请补齐系统功能、演示方式、预期结果，并处理待确认项。', 422, '/items');
      }
      tx.saveScope(projectId, { items, confirmedToken: input?.confirm === true
        ? scopeToken(tx.getProject(projectId)!, items) : prior?.confirmedToken ?? null });
      const project = tx.getProject(projectId)!;
      tx.updateProject({ ...project, updatedAt: new Date().toISOString() });
      return read(projectId);
    });
  } };
}

export function sourceScope(repository: StudioRepository, projectId: string) {
  const sourceId = repository.getProject(projectId)?.currentSourceId;
  const source = sourceId ? repository.getArtifact(sourceId, projectId) : null;
  const metadata = planObject(source?.metadata);
  const task = source?.taskId ? repository.getTask(source.taskId) : null;
  const result = planObject(task?.result);
  const input = planObject(task?.input);
  return { token: typeof metadata?.scopeToken === 'string' ? metadata.scopeToken : null,
    items: Array.isArray(input?.scopeItems) ? input.scopeItems as ScopeItem[] : [],
    proposal: planObject(result?.planDraft),
    proposalIssues: Array.isArray(result?.planIssues) ? result.planIssues as Issue[] : undefined,
    previewTargets: (planObject(metadata?.previewTargets) ?? {}) as Record<string, string> };
}

export function sourceRequirementIds(repository: StudioRepository, projectId: string): readonly string[] {
  const { token, items } = sourceScope(repository, projectId);
  return token ? items.map(({ id }) => id) : repository.listConfirmedRequirementIds(projectId);
}

export function validatedPreviewTargets(value: unknown, items: ScopeItem[], controls: unknown) {
  const requested = planObject(value);
  const declared = new Set(Array.isArray(controls) ? controls.map((entry) => planObject(entry)?.id) : []);
  return Object.fromEntries(items.flatMap(({ id }) => {
    const target = requested?.[id];
    return typeof target === 'string' && previewTarget.test(target) && declared.has(target) ? [[id, target]] : [];
  }));
}

export function scopePlanIssues(repository: StudioRepository, projectId: string, value: unknown): Issue[] {
  const scope = repository.getScope(projectId);
  if (!scope) return [];
  const project = repository.getProject(projectId);
  const confirmed = project && confirmedScope(project, scope);
  const binding = sourceScope(repository, projectId);
  if (!confirmed || binding.token !== confirmed) {
    return [{ path: '/source', code: 'SCOPE_SOURCE_STALE', message: '当前源码尚未按已确认的需求表生成。' }];
  }
  const draft = planObject(value);
  const features = Array.isArray(draft?.features) ? draft.features.map(planObject) : [];
  const steps = Array.isArray(draft?.steps) ? draft.steps.map(planObject) : [];
  const ids = new Set(binding.items.map(({ id }) => id));
  const issues = features.flatMap((feature, index): Issue[] => typeof feature?.requirementId === 'string' && !ids.has(feature.requirementId)
    ? [{ path: `/features/${index}/requirementId`, code: 'SCOPE_REFERENCE_INVALID', message: '功能引用的需求条目不在本次范围内。' }] : []);
  for (const item of binding.items) {
    const featureIds = new Set(features.filter((feature) => feature?.requirementId === item.id).map((feature) => feature?.id));
    if (!steps.some((step) => featureIds.has(step?.featureId) && Array.isArray(step?.checks) && step.checks.length)) {
      issues.push({ path: `/scope/${item.id}`, code: 'SCOPE_RESULT_MISSING', message: `「${item.text}」待补录制步骤或结果检查。` });
    }
  }
  return issues;
}
