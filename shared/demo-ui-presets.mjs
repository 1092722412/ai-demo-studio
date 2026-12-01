import catalog from './demo-ui-presets.json' with { type: 'json' };

export function parseDemoUiPreset(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const { paletteId, styleId } = value;
  if (!catalog.palettes.some(({ id }) => paletteId === id) || !catalog.styles.some(({ id }) => styleId === id)) return null;
  return { paletteId, styleId };
}

export function parseDemoUiSnapshot(value) {
  const preset = value?.version === 1 && parseDemoUiPreset(value);
  return preset ? { version: 1, ...preset } : null;
}

export function demoUiPaletteCss(paletteId) {
  const palette = catalog.palettes.find(({ id }) => paletteId === id);
  if (!palette) throw new TypeError('演示系统配色无效。');
  const properties = Object.entries(palette.colors).map(([name, value]) => `--demo-${name}: ${value};`);
  return `:root {\n  color-scheme: ${paletteId === 'dark' ? 'dark' : 'light'};\n  ${properties.join('\n  ')}\n}\n`;
}

export function demoUiPresetLabel(preset) {
  const selected = parseDemoUiPreset(preset);
  return selected ? `${catalog.palettes.find(({ id }) => id === selected.paletteId).label} × ${catalog.styles.find(({ id }) => id === selected.styleId).label}` : '';
}

export { catalog };
