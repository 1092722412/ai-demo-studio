import type { PlanDraft } from './api';

export function operationRows(value: unknown): PlanDraft[] {
  return Array.isArray(value) ? value.filter((row): row is PlanDraft => row !== null && typeof row === 'object' && !Array.isArray(row)) : [];
}

export function moveOperationRow(rows: PlanDraft[], id: unknown, offset: -1 | 1, featureId?: unknown) {
  const positions = rows.flatMap((row, index) => featureId === undefined || row.featureId === featureId ? [index] : []);
  const position = positions.findIndex((index) => rows[index].id === id);
  const from = positions[position];
  const to = positions[position + offset];
  if (from === undefined || to === undefined) return rows;
  const next = [...rows];
  [next[from], next[to]] = [next[to], next[from]];
  return next;
}

export function removeOperationSteps(draft: PlanDraft, ids: Set<unknown>) {
  return { ...draft, steps: operationRows(draft.steps).filter((row) => !ids.has(row.id)),
    narration: operationRows(draft.narration).filter((row) => !ids.has(row.stepId)),
    layers: operationRows(draft.layers).filter((row) => !ids.has(row.stepId)) };
}
