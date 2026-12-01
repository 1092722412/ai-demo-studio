import { readFile } from 'node:fs/promises';
import { demoUiPaletteCss } from '../shared/demo-ui-presets.mjs';

export async function readDemoUiAssets(preset) {
  const [script, css] = await Promise.all(['demo-ui.js', 'demo-ui.css'].map((name) =>
    readFile(new URL('../template/' + name, import.meta.url), 'utf8')));
  return { 'demo-ui.js': script, 'demo-ui.css': preset ? css + '\n' + demoUiPaletteCss(preset.paletteId) : css };
}
