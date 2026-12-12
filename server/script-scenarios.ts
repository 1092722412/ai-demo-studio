import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { planObject } from './plans.js';

type RecordValue = Record<string, unknown>;
export type Scenario = {
  feature: RecordValue;
  steps: RecordValue[];
  elements: RecordValue[];
  narration: RecordValue[];
  layers: RecordValue[];
};

const groupFields = ['features', 'steps', 'elements', 'narration', 'layers'] as const;
const targetKeys = ['target', 'from', 'to'];

export function planRecords(value: unknown): RecordValue[] {
  return Array.isArray(value) ? value.map(planObject).filter((item): item is RecordValue => item !== undefined) : [];
}

function targets(step: RecordValue, ids: Set<unknown>) {
  for (const entry of [...planRecords(step.actions), ...planRecords(step.checks)]) {
    for (const key of targetKeys) if (typeof entry[key] === 'string') ids.add(entry[key]);
  }
}

export function scriptScenarios(body: RecordValue): Scenario[] {
  const steps = planRecords(body.steps);
  const narration = planRecords(body.narration);
  const layers = planRecords(body.layers);
  const elements = planRecords(body.elements);
  return planRecords(body.features).map((feature) => {
    const partSteps = steps.filter(({ featureId }) => featureId === feature.id);
    const stepIds = new Set(partSteps.map(({ id }) => id));
    const partLayers = layers.filter(({ stepId }) => stepIds.has(stepId));
    const elementIds = new Set<unknown>(partLayers.map(({ target }) => target).filter((id) => typeof id === 'string'));
    for (const step of partSteps) targets(step, elementIds);
    return { feature, steps: partSteps, elements: elements.filter(({ id }) => elementIds.has(id)),
      narration: narration.filter(({ stepId }) => stepIds.has(stepId)), layers: partLayers };
  });
}

export function orderScenarios(body: RecordValue): RecordValue {
  if (!Array.isArray(body.steps) || body.steps.some((step) => !planObject(step))) return body;
  const steps = scriptScenarios(body).flatMap((part) => part.steps);
  const included = new Set(steps);
  return { ...body, steps: [...steps, ...planRecords(body.steps).filter((step) => !included.has(step))] };
}

export function retargetExpiredMarkers(body: RecordValue, stepId: string, checks: unknown): RecordValue | undefined {
  const steps = planRecords(body.steps);
  const index = steps.findIndex(({ id }) => id === stepId);
  const previous = steps[index - 1];
  const actions = planRecords(steps[index]?.actions);
  if (!previous || !planRecords(previous.actions).some(({ op }) => op !== 'observe') ||
      actions.some(({ op }) => op !== 'observe')) return;
  const previouslyVisible = new Set(planRecords(previous.checks).filter(({ op, expected }) =>
    op === 'visible' && expected === true).map(({ target }) => target));
  const expired = new Set(planRecords(checks).filter(({ op, actual, passed, target }) =>
    op === 'annotation' && actual === '目标不可见' && passed === false && previouslyVisible.has(target)).map(({ target }) => target));
  if (!expired.size) return;
  const verified = new Set(planRecords(steps[index]?.checks).filter(({ op, expected }) =>
    (op === 'visible' && expected === true) || (op === 'contains' && typeof expected === 'string' && expected.length))
    .map(({ target }) => target));
  const replacement = actions.find(({ target }) => verified.has(target) && !expired.has(target))?.target;
  if (typeof replacement !== 'string') return;
  let changed = false;
  const layers = planRecords(body.layers).map((layer) => {
    if (layer.type !== 'box' || layer.stepId !== stepId || layer.anchor !== 'verified' || !expired.has(layer.target)) return layer;
    changed = true;
    return { ...layer, target: replacement };
  });
  return changed ? { ...body, layers } : undefined;
}

export function scenarioKey(base: Scenario, body: RecordValue) {
  return createHash('sha256').update(JSON.stringify({ base, source: body.source, data: body.data })).digest('hex');
}

function index(records: RecordValue[]) { return new Map(records.map((entry) => [entry.id, entry])); }

function stepBusiness(step: RecordValue) {
  return Object.fromEntries(Object.entries(step).filter(([key]) => !['actions', 'checks', 'timeoutMs'].includes(key)));
}

export function applyScenario(body: RecordValue, replacement: Scenario, repairStepId?: string): RecordValue | null {
  const original = scriptScenarios(body).find(({ feature }) => feature.id === replacement.feature?.id);
  if (!original || !isDeepStrictEqual(original.feature, repairStepId ? replacement.feature : { ...replacement.feature, sourceRef: original.feature.sourceRef }) ||
    !isDeepStrictEqual(original.narration, replacement.narration) || !isDeepStrictEqual(original.layers, replacement.layers) ||
    !isDeepStrictEqual(original.steps.map(stepBusiness), replacement.steps.map(stepBusiness))) return null;
  const unique = index(planRecords(body.elements));
  const shared = new Set(scriptScenarios(body).filter(({ feature }) => feature.id !== original.feature.id)
    .flatMap(({ elements }) => elements.map(({ id }) => id)));
  for (const entry of replacement.elements) {
    if (shared.has(entry.id) && !isDeepStrictEqual(unique.get(entry.id), entry)) return null;
    unique.set(entry.id, entry);
  }
  if (repairStepId && original.steps.some((step, index) => {
    const replacementStep = replacement.steps[index]!;
    return step.id === repairStepId ? !isDeepStrictEqual(step.checks, replacementStep.checks) : !isDeepStrictEqual(step, replacementStep);
  })) return null;
  const steps = index(replacement.steps);
  return { ...body, features: planRecords(body.features).map((feature) => feature.id === replacement.feature.id ? replacement.feature : feature),
    elements: [...unique.values()], steps: planRecords(body.steps).map((step) => steps.get(step.id) ?? step) };
}

export function acceptedScenario(body: RecordValue, candidate: RecordValue, featureId: string, repairStepId?: string): RecordValue | null {
  for (const key of new Set([...Object.keys(body), ...Object.keys(candidate)])) {
    if (!(groupFields as readonly string[]).includes(key) && !isDeepStrictEqual(body[key], candidate[key])) return null;
  }
  const replacement = scriptScenarios(candidate).find(({ feature }) => feature.id === featureId);
  if (!replacement || !isDeepStrictEqual(body.narration, candidate.narration) || !isDeepStrictEqual(body.layers, candidate.layers)) return null;
  const accepted = applyScenario(body, replacement, repairStepId);
  if (!accepted || !isDeepStrictEqual(accepted.features, candidate.features) || !isDeepStrictEqual(accepted.steps, candidate.steps)) return null;
  const allowed = index(planRecords(accepted.elements));
  const actual = index(planRecords(candidate.elements));
  for (const [id, entry] of allowed) if (!isDeepStrictEqual(actual.get(id), entry)) return null;
  if (allowed.size !== actual.size) return null;
  return accepted;
}
