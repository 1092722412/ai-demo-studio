export type StoryboardScene = {
  title: string;
  role: string;
  template: 'list' | 'form' | 'detail';
  fields: Array<{ label: string; before: string; after: string }>;
  action: string;
  assumption: string;
  durationMs: number;
};

export const storyboardSceneSchema: Record<string, unknown>;
export function isStoryboardScene(value: unknown): value is StoryboardScene;
