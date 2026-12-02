import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { strToU8, zipSync } from 'fflate';
import type { ArtifactFile } from './artifacts.js';
import type { SystemDelivery } from './ai/contracts.js';
import { PlanError } from './plans.js';
import { readDemoUiAssets } from '../server/demo-ui-assets.mjs';
import { parseMockPages } from '../template/demo-api.mjs';
import type { DemoUiSnapshot } from '../shared/demo-ui-presets.mjs';

const adapterId = 'generated-local-node';
export const generatedStateLimit = 128_000;

export async function buildSystemSource(delivery: SystemDelivery, uiPreset?: DemoUiSnapshot | null): Promise<ArtifactFile> {
  const validator = new URL('../server/spec.mjs', import.meta.url);
  const { parseGenerated } = await import(validator.href);
  let project;
  let mockPages;
  try {
    project = parseGenerated({ project: delivery.project, skill: { name: delivery.skill.name, sha256: delivery.skill.digest } });
    mockPages = parseMockPages(delivery.project.mockPagesJson, project.seedJson, project.stateJson);
  } catch {
    throw new PlanError('OUTPUT_INVALID', '系统内容未通过生成校验。');
  }
  const initial = strToU8(project.stateJson);
  if (initial.byteLength > generatedStateLimit) {
    throw new PlanError('OUTPUT_INVALID', '生成的初始状态超过固定模板和脚本支持的大小。');
  }
  const manifest = { title: project.title, adapterId, entry: 'server.mjs', controls: project.fields,
    acceptance: project.acceptance, skill: project.skill, studioUi: 1, mockPages, ...(uiPreset ? { uiPreset } : {}) };
  const template = (file: string) => fileURLToPath(new URL('../template/' + file, import.meta.url));
  const [server, mockRuntime, ui] = await Promise.all([
    readFile(template('generated-server.mjs')), readFile(template('demo-api.mjs')), readDemoUiAssets(uiPreset),
  ]);
  const bytes = zipSync({
    'server.mjs': server,
    'demo-api.mjs': mockRuntime,
    'demo-ui.js': strToU8(ui['demo-ui.js']),
    'demo-ui.css': strToU8(ui['demo-ui.css']),
    'page.html': strToU8(project.body),
    'style.css': strToU8(project.css),
    'app.js': strToU8(project.script),
    'manifest.json': strToU8(JSON.stringify(manifest, null, 2)),
    'seed/data.json': strToU8(project.seedJson),
    'seed/state.json': initial,
    '启动演示.cmd': strToU8(['@echo off', 'setlocal', 'node "%~dp0server.mjs"', 'exit /b %errorlevel%', ''].join('\r\n')),
    'README.md': strToU8([
      '# 系统启动', '',
      '解压后使用 Node.js 22.12 或更高版本运行 `node server.mjs`。Windows 下也可双击 `启动演示.cmd`。',
      '启动后访问 http://127.0.0.1:18080。可用环境变量 `DEMO_PORT` 更改端口。',
      '样例和初态在 `seed/`，运行数据保存在 `.runtime/state.json`。首次启动使用预置初态。',
      ...(mockPages ? ['业务接口由本地服务模拟，声明见 `manifest.json` 的 `mockPages`。声明为 `empty` 的接口返回空 JSON，供 Network 展示。'] : []), '',
    ].join('\n')),
  });
  return { kind: 'source', extension: '.zip', mime: 'application/zip', bytes,
    metadata: { sourceKind: 'generated', adapterId, title: project.title, ...(uiPreset ? { uiPreset } : {}) } };
}
