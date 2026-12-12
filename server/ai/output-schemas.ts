import { isStoryboardScene, storyboardSceneSchema } from '../../shared/storyboard.mjs';
import { AiTaskError, type PlanDelivery, type RequirementItem, type RequirementsDelivery, type StoryboardDelivery } from './contracts.js';
import type { SourceRef } from '../attachments.js';
import { planObject } from '../plans.js';
import { scopeFieldLimits, scopeItemLimit, scopeSourceLimits } from '../scope.js';

const sourceRefSchema = {
  type: 'object', additionalProperties: false, required: ['artifactId', 'locator', 'quote'],
  properties: { artifactId: { type: 'string' }, locator: { type: 'string' }, quote: { type: 'string' } },
};

export const requirementsOutputSchema = {
  type: 'object', additionalProperties: false, required: ['reply', 'items'],
  properties: {
    reply: { type: 'string' },
    items: { type: 'array', items: {
      type: 'object', additionalProperties: false, required: ['text', 'outcome', 'sourceRef'],
      properties: { text: { type: 'string' }, outcome: { type: 'string' }, sourceRef: { anyOf: [sourceRefSchema, { type: 'null' }] } },
    } },
  },
};

export const planOutputSchema = {
  type: 'object', additionalProperties: false, required: ['reply', 'draftJson'],
  properties: { reply: { type: 'string' }, draftJson: { type: ['string', 'null'] } },
};

const scopedFields = ['system', 'demonstration', 'question', 'recommendation'] as const;
const requirementItem = requirementsOutputSchema.properties.items.items;
const scopedItem = { ...requirementItem,
  required: [...requirementItem.required, ...scopedFields, 'id'],
  properties: { ...requirementItem.properties, id: { type: ['string', 'null'] }, system: { type: 'string' }, demonstration: { type: 'string' },
    question: { type: 'string' }, recommendation: { type: 'string' } },
};
export const scopedRequirementsOutputSchema = { ...requirementsOutputSchema, properties: {
  ...requirementsOutputSchema.properties, items: { type: 'array', items: { ...scopedItem,
    required: [...scopedItem.required, 'scene'],
    properties: { ...scopedItem.properties, scene: { anyOf: [storyboardSceneSchema, { type: 'null' }] } },
  } },
} };

export function storyboardOutputSchema(itemId?: string) {
  const target = { ...scopedItem, properties: { ...scopedItem.properties,
    id: { type: 'string', ...(itemId ? { enum: [itemId] } : {}) } } };
  return { type: 'object', additionalProperties: false, required: ['reply', 'scene', 'requirement'],
    properties: { reply: { type: 'string' }, scene: storyboardSceneSchema, requirement: { anyOf: [target, { type: 'null' }] } } };
}

export function mapPlanOutput(value: unknown) {
  const output = planObject(value);
  if (output && Object.keys(output).length === 2 && typeof output.reply === 'string'
      && /[\u3400-\u9fff]/.test(output.reply)) {
    const reply = output.reply.trim();
    if (output.draftJson === null) return { reply, delivery: null };
    if (typeof output.draftJson === 'string') {
      try {
        const draft = planObject(JSON.parse(output.draftJson));
        if (draft) {
          const delivery: PlanDelivery = { kind: 'plan', draft };
          return { reply, delivery };
        }
      } catch {
        // 无法解析时统一返回结构错误。
      }
    }
  }
  throw new AiTaskError('OUTPUT_INVALID', 'Codex 返回的方案须为 JSON 草稿对象或 null。');
}

export function mapRequirementsOutput(value: unknown, sources: readonly SourceRef[], scoped = false) {
  const output = exact(value, ['reply', 'items']);
  const reply = readReply(output.reply);
  if (!Array.isArray(output.items)) invalid();
  if (scoped && output.items.length > scopeItemLimit) throw new AiTaskError('OUTPUT_INVALID', '需求表最多支持 200 项。');
  const items: RequirementsDelivery['items'] = output.items.map((value) => {
    if (!scoped) return mapRequirementItem(value, sources, false);
    // 旧版需求交付没有 scene；保留缺省，让存储层区分旧交付与明确清空。
    if (value && typeof value === 'object' && !Object.hasOwn(value, 'scene')) return mapRequirementItem(value, sources, true);
    const { scene, ...item } = exact(value, scopedRequirementsOutputSchema.properties.items.items.required);
    return { ...mapRequirementItem(item, sources, true), scene: scene === null ? null : readScene(scene) };
  });
  const delivery: RequirementsDelivery = { kind: 'requirements', items };
  return { reply, delivery };
}

export function mapStoryboardOutput(value: unknown, sources: readonly SourceRef[], itemId: string, savedSource?: SourceRef | null) {
  const output = exact(value, ['reply', 'scene', 'requirement']);
  const reply = readReply(output.reply);
  const scene = readScene(output.scene);
  const item = output.requirement === null ? null : mapRequirementItem(output.requirement, sources, true, savedSource);
  if (item && item.id !== itemId) throw new AiTaskError('OUTPUT_INVALID', '分镜反馈只能修改选中的需求。');
  const delivery: StoryboardDelivery = { kind: 'storyboard', scene, requirement: item && { ...item, id: itemId } };
  return { reply, delivery };
}

function readScene(value: unknown) {
  if (!isStoryboardScene(value)) throw new AiTaskError('OUTPUT_INVALID', 'Codex 返回的需求分镜未通过结构校验。');
  return value;
}

function readReply(value: unknown) {
  if (typeof value !== 'string' || !/[\u3400-\u9fff]/.test(value)) invalid();
  return value.trim();
}

function mapRequirementItem(value: unknown, sources: readonly SourceRef[], scoped: boolean, savedSource?: SourceRef | null): RequirementItem {
  const item = exact(value, scoped ? scopedItem.required : requirementItem.required);
  if (scoped && item.id !== null && (typeof item.id !== 'string' || !item.id.trim())) invalid();
  if (typeof item.text !== 'string' || !item.text.trim() || typeof item.outcome !== 'string' || (!scoped && !item.outcome.trim())) invalid();
  if (scoped && scopedFields.some((field) => typeof item[field] !== 'string')) invalid();
  if (scoped) checkFieldLengths(item, scopeFieldLimits);
  let sourceRef: SourceRef | null = null;
  if (item.sourceRef !== null) {
    const { artifactId, locator, quote } = exact(item.sourceRef, ['artifactId', 'locator', 'quote']);
    if (typeof artifactId !== 'string' || typeof locator !== 'string' || typeof quote !== 'string' || !quote.trim()) invalid();
    if (scoped) checkFieldLengths({ artifactId, locator, quote }, scopeSourceLimits);
    const unchangedSource = savedSource?.artifactId === artifactId && savedSource.locator === locator && savedSource.quote === quote;
    if (!unchangedSource && !sources.some((source) =>
      source.artifactId === artifactId && source.locator === locator && source.quote.includes(quote))) {
      throw new AiTaskError('OUTPUT_INVALID', '需求摘录与本轮读取的附件原文不一致。');
    }
    sourceRef = { artifactId, locator, quote };
  }
  return { ...(scoped && typeof item.id === 'string' ? { id: item.id } : {}),
    text: item.text.trim(), outcome: item.outcome.trim(), sourceRef, confirmed: false,
    ...(scoped ? { system: String(item.system).trim(), demonstration: String(item.demonstration).trim(),
      question: String(item.question).trim(), recommendation: String(item.recommendation).trim() } : {}) };
}

function exact(value: unknown, keys: string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== keys.length
      || !keys.every((key) => Object.hasOwn(value, key))) invalid();
  return value as Record<string, unknown>;
}

function invalid(): never {
  throw new AiTaskError('OUTPUT_INVALID', 'Codex 返回的需求条目未通过结构校验。');
}

function checkFieldLengths(item: Record<string, unknown>, limits: Record<string, number>) {
  for (const [field, limit] of Object.entries(limits)) {
    const value = item[field];
    if (typeof value === 'string' && value.trim().length > limit) {
      throw new AiTaskError('OUTPUT_INVALID', `需求字段 ${field} 最多支持 ${limit} 个字符。`);
    }
  }
}
