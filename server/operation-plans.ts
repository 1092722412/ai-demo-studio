import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { currentProfile, PlanError, planObject, validatePlan, type Issue } from './plans.js';
import { confirmedScope, sourceScope } from './scope.js';
import type { ProjectsService } from './services/projects.js';
import type { OperationDraftRecord, StudioRepository } from './store/repository.js';

type Plan = Record<string, unknown>;
type PlanRow = Plan & { id: string };
type List = 'features' | 'steps' | 'elements' | 'narration' | 'layers';
const lists: List[] = ['features', 'steps', 'elements', 'narration', 'layers'];
const active = new Set(['queued', 'running', 'waiting_input', 'cancelling']);
const rowKey = (list: List, id: string) => list + '/' + id;

function rows(plan: Plan, key: List): PlanRow[] {
  return Array.isArray(plan[key]) ? plan[key].flatMap((row) => {
    const object = planObject(row);
    return object && typeof object.id === 'string' ? [object as PlanRow] : [];
  }) : [];
}

export function operationSourceBinding(repository: StudioRepository, projectId: string, sourceId: string | null):
  { sourceId: string; kind: 'generated' | 'imported'; adapterId: string } | null {
  const source = sourceId === null ? null : repository.getArtifact(sourceId, projectId);
  const metadata = planObject(source?.metadata);
  const kind = metadata?.sourceKind;
  const adapterId = metadata?.adapterId;
  return source?.kind === 'source' && source.state === 'available' &&
    (kind === 'generated' || kind === 'imported') && typeof adapterId === 'string'
    ? { sourceId: source.id, kind, adapterId } : null;
}

function sourcePlan(body: Plan, projectId: string, source: NonNullable<ReturnType<typeof operationSourceBinding>>) {
  return { ...body, projectId, source: { ...planObject(body.source), kind: source.kind, adapterId: source.adapterId } };
}

function requiredId(value: unknown, field: string): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(value)) {
    throw new PlanError('VALIDATION_FAILED', '缺少有效的版本或编号。', 422, field);
  }
  return value;
}

function businessIssues(body: Plan): Issue[] {
  const issue = (path: string, message: string) => ({ path, code: 'OPERATION_TEXT_MISSING', message });
  const issues: Issue[] = [];
  for (const [index, step] of rows(body, 'steps').entries()) {
    for (const [field, message] of [
      ['operation', '请填写实际操作。'], ['expectedResult', '请填写可核对的预期结果。'],
    ] as const) {
      if (typeof step[field] !== 'string' || !step[field].trim()) issues.push(issue('/steps/' + index + '/' + field, message));
    }
  }
  for (const [index, layer] of rows(body, 'layers').entries()) {
    if (layer.type === 'box' && (typeof layer.label !== 'string' || !layer.label.trim())) {
      issues.push(issue('/layers/' + index + '/label', '请填写标注的业务位置。'));
    }
  }
  return issues;
}

function rowIndex(plan: Plan, key: List) {
  return new Map(rows(plan, key).map((row) => [row.id, row]));
}

function reconcile(fresh: Plan, prior: Plan, generated: Plan) {
  const body = { ...fresh };
  const pendingIds = new Set<string>();
  for (const key of lists) {
    const previous = rowIndex(prior, key);
    const base = rowIndex(generated, key);
    const next = rowIndex(fresh, key);
    const order = isDeepStrictEqual([...previous.keys()], [...base.keys()])
      ? [...next.keys(), ...previous.keys()] : [...previous.keys(), ...next.keys()];
    body[key] = [...new Set(order)].flatMap((id) => {
      const user = previous.get(id);
      const old = base.get(id);
      const updated = next.get(id);
      if (!user) return updated && !old ? [updated] : [];
      if (!updated) {
        if (isDeepStrictEqual(user, old)) return [];
        pendingIds.add(rowKey(key, id));
        return [user];
      }
      const merged = { ...updated };
      for (const field of new Set([...Object.keys(user), ...Object.keys(old ?? {})])) {
        if (isDeepStrictEqual(user[field], old?.[field])) continue;
        if (Object.hasOwn(user, field)) merged[field] = user[field];
        else delete merged[field];
      }
      return [merged];
    });
  }
  return { body, pendingIds: [...pendingIds] };
}

function legacyGenerated(plan: Plan): Plan {
  const businessFields: Record<List, readonly string[]> = {
    features: ['title', 'outcome', 'prerequisite'], steps: ['title', 'operation', 'expectedResult', 'holdMs'],
    elements: [], narration: ['text', 'subtitleText', 'anchor'], layers: ['label', 'text', 'color', 'position', 'anchor'],
  };
  return Object.fromEntries(lists.map((key) => [key, rows(plan, key).map((row) =>
    Object.fromEntries(Object.entries(row).filter(([field]) => !businessFields[key].includes(field))))]));
}

function targetIds(plan: Plan, steps: Set<string>) {
  const ids = new Set<unknown>();
  for (const step of rows(plan, 'steps')) {
    if (!steps.has(step.id)) continue;
    for (const entry of [step.actions, step.checks]) {
      if (Array.isArray(entry)) for (const action of entry) ids.add(planObject(action)?.target);
    }
  }
  for (const layer of rows(plan, 'layers')) if (typeof layer.stepId === 'string' && steps.has(layer.stepId)) ids.add(layer.target);
  return ids;
}

function mergeFeature(current: Plan, candidate: Plan, featureId: string) {
  const feature = rows(candidate, 'features').find(({ id }) => id === featureId);
  const proposedSteps = rows(candidate, 'steps').filter((step) => step.featureId === featureId);
  if (!feature || !proposedSteps.length) throw new PlanError('OUTPUT_INVALID', 'AI 未返回该项方案的完整内容。');
  const previous = rows(current, 'steps');
  const oldIds = new Set(previous.filter((step) => step.featureId === featureId).map(({ id }) => id));
  const otherIds = new Set(previous.filter((step) => step.featureId !== featureId).map(({ id }) => id));
  const nextIds = new Set(proposedSteps.map(({ id }) => id));
  const otherTargets = targetIds(current, otherIds);
  const nextTargets = targetIds(candidate, nextIds);
  const replace = (key: List, selectOld: (row: PlanRow) => boolean, selectNew: (row: PlanRow) => boolean) => {
    const list = rows(current, key);
    const incoming = rows(candidate, key).filter(selectNew);
    const keptIds = new Set(list.filter((row) => !selectOld(row)).map(({ id }) => id));
    if (incoming.some(({ id }) => keptIds.has(id))) throw new PlanError('OUTPUT_INVALID', 'AI 返回的标识与其他演示方案冲突。');
    const first = list.findIndex(selectOld);
    return first < 0 ? [...list, ...incoming] : [
      ...list.slice(0, first), ...incoming, ...list.slice(first).filter((row) => !selectOld(row)),
    ];
  };
  return {
    ...current,
    features: rows(current, 'features').map((row) => row.id === featureId ? feature : row),
    steps: replace('steps', (row) => oldIds.has(row.id), (row) => nextIds.has(row.id)),
    narration: replace('narration', (row) => oldIds.has(row.stepId as string), (row) => nextIds.has(row.stepId as string)),
    layers: replace('layers', (row) => oldIds.has(row.stepId as string), (row) => nextIds.has(row.stepId as string)),
    elements: replace('elements', (row) => nextTargets.has(row.id) && !otherTargets.has(row.id),
      (row) => nextTargets.has(row.id) && !otherTargets.has(row.id)),
  };
}

export function createOperationPlanService(repository: StudioRepository, projects: Pick<ProjectsService, 'requestOperationPlan' | 'repairOperationPlan'>) {
  function current(projectId: string) {
    const project = repository.getProject(projectId);
    if (!project) throw new PlanError('VALIDATION_FAILED', '找不到此项目。', 404);
    return project;
  }

  function assertCurrentSource(projectId: string, sourceId: string) {
    const project = current(projectId);
    if (sourceId !== project.currentSourceId || project.stage === 'requirements' || project.stage === 'system') {
      throw new PlanError('PLAN_STALE', '系统预览已改变，请先核对当前版本。', 409);
    }
    const scope = repository.getScope(projectId);
    if (scope) {
      const confirmed = confirmedScope(project, scope);
      if (!confirmed || confirmed !== sourceScope(repository, projectId).token) {
        throw new PlanError('PLAN_STALE', '请先生成与当前需求范围匹配的系统。', 409);
      }
    }
  }

  function editable(projectId: string, editToken: unknown) {
    const project = current(projectId);
    const draft = repository.getOperationDraft(projectId);
    if (!draft || draft.sourceId !== project.currentSourceId) throw new PlanError('PLAN_STALE', '请先在预览页确认当前系统。', 409);
    if (draft.editToken !== editToken) throw new PlanError('EDIT_CONFLICT', '操作方案已更新，请刷新后重试。', 409);
    return draft;
  }

  function get(projectId: string) {
    const { currentSourceId: sourceId } = current(projectId);
    const draft = repository.getOperationDraft(projectId);
    const task = repository.listTasks(projectId).find((entry) => {
      const input = planObject(entry.input);
      return input?.operationPlan && input.sourceArtifactId === sourceId;
    });
    const pendingIssues: Issue[] = [];
    if (draft) for (const key of lists) for (const [index, row] of rows(draft.body, key).entries()) {
      if (draft.pendingIds.includes(rowKey(key, row.id))) pendingIssues.push({ path: '/' + key + '/' + index,
        code: 'OPERATION_REVIEW_NEEDED', message: '新版系统中没有自动匹配的内容，请核对并编辑或移除此项。' });
    }
    return { sourceId, taskId: task?.id ?? null, draft: draft ? {
      sourceId: draft.sourceId, editToken: draft.editToken, body: draft.body, changedFeatureId: draft.changedFeatureId,
      issues: [...pendingIssues, ...validatePlan({ ...draft.body, profile: currentProfile(repository, projectId) }),
        ...businessIssues(draft.body)],
    } : null };
  }

  function binding(projectId: string, sourceId: string | null) {
    const source = operationSourceBinding(repository, projectId, sourceId);
    if (!source) throw new PlanError('SOURCE_CHECK_FAILED', '当前系统缺少可用的源码或适配器。', 422, '/source');
    return source;
  }

  return {
    get,
    async confirm(projectId: string, input: unknown) {
      const request = planObject(input);
      const requestId = requiredId(request?.requestId, 'requestId');
      const sourceId = requiredId(request?.sourceId, 'sourceId');
      assertCurrentSource(projectId, sourceId);
      const source = binding(projectId, sourceId);
      const state = get(projectId);
      if (state.draft?.sourceId === sourceId || (state.taskId && active.has(repository.getTask(state.taskId)?.state ?? ''))) return state;
      const prior = repository.getOperationDraft(projectId);
      const legacy = planObject(repository.getPlan(projectId)?.body);
      const previous = prior?.body ?? (rows(legacy ?? {}, 'steps').length ? legacy : undefined);
      const basis = previous ?? sourceScope(repository, projectId).proposal ?? undefined;
      try { await projects.requestOperationPlan(projectId, {
        source, requestId, currentPlan: basis, editToken: prior?.editToken,
        instruction: '系统预览已确认。按当前源码生成完整、可供业务人员审核的操作方案清单，并沿用可匹配的原有标识。',
        assertCurrent(tx) {
          assertCurrentSource(projectId, sourceId);
          if (tx.getOperationDraft(projectId)?.editToken !== prior?.editToken) {
            throw new PlanError('PLAN_STALE', '系统或操作方案已改变，请重新核对。', 409);
          }
        },
        apply(tx, candidate) {
          const generated = sourcePlan(candidate, projectId, source);
          if (!rows(generated, 'features').length || !rows(generated, 'steps').length) {
            throw new PlanError('OUTPUT_INVALID', 'AI 未返回可审核的操作方案。');
          }
          const merged = previous ? reconcile(generated, previous, prior?.generated ?? legacyGenerated(previous))
            : { body: generated, pendingIds: [] };
          tx.saveOperationDraft({ projectId, sourceId, editToken: randomUUID(), generated, ...merged });
        },
      }); } catch (error) {
        const taskId = get(projectId).taskId;
        if (!(error instanceof Error) || !('code' in error) || error.code !== 'RESOURCE_BUSY' ||
            !taskId || !active.has(repository.getTask(taskId)?.state ?? '')) throw error;
      }
      return get(projectId);
    },
    save(projectId: string, input: unknown) {
      const request = planObject(input);
      const body = planObject(request?.body);
      if (!body || new TextEncoder().encode(JSON.stringify(body)).byteLength > 1_048_576) {
        throw new PlanError('VALIDATION_FAILED', '请提交有效的操作方案。');
      }
      repository.transaction((tx) => {
        const draft = editable(projectId, request?.editToken);
        if (tx.listActiveTasks(projectId).some(({ kind }) => kind === 'record' || kind === 'render')) {
          throw new PlanError('RESOURCE_BUSY', '录制或渲染期间不能保存操作方案，请在任务结束后重试。', 409);
        }
        const next = sourcePlan(body, projectId, binding(projectId, draft.sourceId));
        const pendingIds = draft.pendingIds.filter((entry) => lists.some((key) =>
          rows(next, key).some((row) => rowKey(key, row.id) === entry && isDeepStrictEqual(row, rowIndex(draft.body, key).get(row.id)))));
        tx.saveOperationDraft({ ...draft, body: next, editToken: randomUUID(), pendingIds, changedFeatureId: undefined });
      });
      return get(projectId);
    },
    async feedback(projectId: string, input: unknown) {
      const request = planObject(input);
      const requestId = requiredId(request?.requestId, 'requestId');
      const featureId = requiredId(request?.featureId, 'featureId');
      const instruction = typeof request?.instruction === 'string' ? request.instruction.trim() : '';
      if (!instruction || instruction.length > 12_000) throw new PlanError('VALIDATION_FAILED', '请填写有效的修改意见。');
      const previous = repository.getTaskByRequest(projectId, requestId);
      if (previous) {
        const recorded = planObject(previous.input);
        if (recorded?.operationPlan === 'feedback' && recorded.operationFeatureId === featureId &&
            recorded.operationEditToken === request?.editToken && recorded.text === instruction) return get(projectId);
        throw new PlanError('REQUEST_CONFLICT', '同一 requestId 已用于不同请求。', 409);
      }
      const draft = editable(projectId, request?.editToken);
      if (!rowIndex(draft.body, 'features').has(featureId)) throw new PlanError('VALIDATION_FAILED', '找不到此项演示方案。', 404);
      const source = binding(projectId, draft.sourceId);
      await projects.requestOperationPlan(projectId, {
        source, requestId, currentPlan: draft.body, editToken: draft.editToken, featureId, instruction,
        assertCurrent() { editable(projectId, draft.editToken); },
        apply(tx, candidate) {
          const body = mergeFeature(draft.body, candidate, featureId);
          const pendingIds = draft.pendingIds.filter((entry) => lists.some((key) => {
            if (!entry.startsWith(key + '/')) return false;
            const id = entry.slice(key.length + 1);
            const unchanged = rowIndex(body, key).get(id);
            return unchanged && isDeepStrictEqual(unchanged, rowIndex(draft.body, key).get(id));
          }));
          tx.saveOperationDraft({ ...draft, body, editToken: randomUUID(), pendingIds, changedFeatureId: featureId });
        },
      });
      return get(projectId);
    },
    draftForScript(projectId: string, editToken: unknown) {
      const draft = editable(projectId, editToken);
      assertCurrentSource(projectId, draft.sourceId);
      const body = sourcePlan(draft.body, projectId, binding(projectId, draft.sourceId));
      const [issue] = businessIssues(body);
      if (issue) throw new PlanError('VALIDATION_FAILED', issue.message, 422, issue.path);
      if (draft.pendingIds.length) throw new PlanError('VALIDATION_FAILED', '请先核对新版系统中未匹配的方案内容。', 422);
      return { ...draft, body };
    },
    async repair(projectId: string, input: {
      taskId: string; editToken: string; featureId: string; body: Plan; instruction: string; signal?: AbortSignal;
      mode?: 'prepare' | 'repair';
    }): Promise<Plan | null> {
      const draft = editable(projectId, input.editToken);
      const source = binding(projectId, draft.sourceId);
      const result = await projects.repairOperationPlan(projectId, { ...input, source });
      return result ? sourcePlan(mergeFeature(input.body, result, input.featureId), projectId, source) : null;
    },
  };
}
