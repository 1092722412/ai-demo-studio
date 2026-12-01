export type DemoUiPreset = { paletteId: string; styleId: string };
export type DemoUiSnapshot = DemoUiPreset & { version: 1 };

export const catalog: {
  defaults: DemoUiPreset;
  palettes: { id: string; label: string; colors: Record<string, string> }[];
  styles: { id: string; label: string; navigation: 'side' | 'top'; description: string }[];
};
export function parseDemoUiPreset(value: unknown): DemoUiPreset | null;
export function parseDemoUiSnapshot(value: unknown): DemoUiSnapshot | null;
export function demoUiPaletteCss(paletteId: string): string;
export function demoUiPresetLabel(preset: unknown): string;
