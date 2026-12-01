import type { DemoUiSnapshot } from '../shared/demo-ui-presets.mjs';

export function readDemoUiAssets(preset?: DemoUiSnapshot | null): Promise<{ 'demo-ui.js': string; 'demo-ui.css': string }>;
