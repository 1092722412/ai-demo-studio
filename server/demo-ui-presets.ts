import { catalog, parseDemoUiPreset, parseDemoUiSnapshot, type DemoUiSnapshot } from '../shared/demo-ui-presets.mjs';
import type { ProjectRecord, StudioRepository } from './store/repository.js';

export const demoUiPresetScope = 'demo-ui-preset';
export const projectTemplateScope = (id: string) => 'project-template:' + id;

export function savedDemoUiPreset(values: unknown) {
  return parseDemoUiPreset(values) ?? { ...catalog.defaults };
}

export function resolveDemoUiSnapshot(repository: StudioRepository, project: ProjectRecord): DemoUiSnapshot | null {
  if (project.currentSourceId) {
    const source = repository.getArtifact(project.currentSourceId, project.id);
    return parseDemoUiSnapshot((source?.metadata as { uiPreset?: unknown } | null)?.uiPreset);
  }
  const template = repository.getSettings(projectTemplateScope(project.id))?.values as { uiPreset?: unknown } | undefined;
  return { version: 1, ...(parseDemoUiPreset(template?.uiPreset) ?? savedDemoUiPreset(repository.getSettings(demoUiPresetScope)?.values)) };
}
