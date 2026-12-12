import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import type { AiInput, ContextBundle } from './contracts.js';

export async function demoBrief(context: ContextBundle & Pick<AiInput, 'taskId' | 'projectId' | 'conversationId' | 'messageId' | 'purpose'>) {
  const planSchema = context.purpose === 'plan' || (context.scopeReview && context.purpose === 'system')
    ? JSON.parse(await readFile(fileURLToPath(new URL('../../docs/examples/demo-contract.schema.json', import.meta.url)), 'utf8')) : undefined;
  const delivery = context.purpose === 'plan' || context.purpose === 'system' || context.scopeRevision === 'allowed';
  const storyboardReferences = delivery
    ? context.requirements.flatMap(({ id, scene }) => scene ? [{ requirementId: id, title: scene.title, action: scene.action }] : [])
    : [];
  return {
    taskId: context.taskId, projectId: context.projectId, conversationId: context.conversationId,
    messageId: context.messageId, purpose: context.purpose, instruction: context.instruction,
    brief: context.brief, requirements: delivery
      ? context.requirements.map(({ scene: _scene, ...requirement }) => requirement) : context.requirements,
    messages: context.messages,
    ...(storyboardReferences.length ? { storyboardReferences } : {}),
    ...(context.storyboardFeedback ? { storyboardFeedback: context.storyboardFeedback } : {}),
    currentPlan: context.currentPlan, sourceBinding: context.sourceBinding, operationPlan: context.operationPlan,
    handoff: context.handoff,
    uiPreset: context.uiPreset, planSchema,
    availableSourceFiles: context.fileIndex.map(({ artifactId, path, bytes }) => ({ artifactId, path, bytes })),
    attachments: (context.attachmentIndex ?? []).map(({ artifactId, name, bytes }) => ({ artifactId, name, bytes })),
  };
}
