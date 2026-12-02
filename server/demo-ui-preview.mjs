import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { catalog } from '../shared/demo-ui-presets.mjs';
import { readDemoUiAssets } from './demo-ui-assets.mjs';

export async function demoUiPreviewDocument(styleId) {
  if (!catalog.styles.some(({ id }) => id === styleId)) return null;
  const nonce = randomUUID();
  const [assets, previewScript] = await Promise.all([
    readDemoUiAssets(catalog.defaults), readFile(new URL('../template/demo-ui-sample.js', import.meta.url), 'utf8'),
  ]);
  const filters = `<div data-demo-filters><label data-demo-filter-field>设备名称或编号
    <input id="preview-filter" type="search" placeholder="输入名称或编号"></label>
    <label data-demo-filter-field>设备状态<select id="preview-status"><option value="">全部状态</option><option>正常</option><option>待巡检</option><option>停用</option></select></label></div>`;
  const heading = `<div data-demo-actions><h1>设备台账</h1>
    ${styleId === 'compact-workbench' ? filters : ''}<button id="preview-add" type="button" data-demo-primary>＋ 新增设备</button></div>`;
  const table = `<div data-demo-table><table id="preview-records"><thead><tr><th scope="col">设备编号</th><th scope="col">设备名称</th><th scope="col">状态</th></tr></thead><tbody></tbody></table></div>`;
  const details = `<aside data-demo-surface aria-labelledby="preview-detail-heading"><h2 id="preview-detail-heading">设备详情</h2>
    <div id="preview-details" aria-live="polite"></div></aside>`;
  const collection = styleId === 'card-list' ? `<div id="preview-records" data-studio-cards></div>${details}`
    : styleId === 'list-detail' ? `<div data-demo-split>${table}${details}</div>` : `${table}${details}`;
  const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <title>演示系统交互预览</title><style nonce="${nonce}">${assets['demo-ui.css']}
    #preview-detail-heading { margin-bottom: 5px; }
    aside[data-demo-surface] { align-self: start; } #preview-ledger > aside { margin-top: 12px; }
    #preview-details dl { margin: 0; }
    #preview-details dl > div { display: grid; grid-template-columns: 4.5em minmax(0, 1fr); padding-block: 6px; border-bottom: 1px solid var(--demo-line); }
    #preview-details dt { color: var(--demo-muted); } #preview-details dd { margin: 0; overflow-wrap: anywhere; }
    #preview-ledger [data-demo-actions] [data-demo-filters] { margin: 0; }
    dialog { max-width: calc(100% - 24px); border: 1px solid var(--demo-line); border-radius: 8px; padding: 16px; background: var(--demo-surface); color: var(--demo-ink); }
    dialog::backdrop { background: #0005; } dialog label { display: grid; gap: 6px; margin-bottom: 12px; }
    </style><style id="preview-palette" nonce="${nonce}"></style></head>
    <body data-demo-style="${styleId}"><div data-demo-shell><nav aria-label="设备管理平台"><span data-demo-brand>设备管理平台</span>
    <div data-studio-nav-group><button type="button" aria-controls="preview-assets" aria-expanded="false">资产管理</button>
    <div id="preview-assets" hidden><button type="button" data-studio-view="preview-overview">概览</button>
    <button type="button" data-studio-view="preview-ledger">设备台账</button></div></div>
    <div data-studio-nav-group><button type="button" aria-controls="preview-maintenance" aria-expanded="false">运维管理</button>
    <div id="preview-maintenance" hidden><button type="button" data-studio-view="preview-inspection">巡检记录</button></div></div></nav>
    <main><section id="preview-ledger" data-studio-panel>
    ${styleId === 'filter-panel' ? filters : ''}${heading}${styleId !== 'filter-panel' && styleId !== 'compact-workbench' ? filters : ''}${collection}</section>
    <section id="preview-overview" data-studio-panel data-demo-surface hidden><h1>概览</h1><p id="preview-total"></p></section>
    <section id="preview-inspection" data-studio-panel data-demo-surface hidden><h1>巡检记录</h1><p>核心交换机 · 最近一次巡检通过</p></section></main></div>
    <dialog id="preview-dialog"><h2>新增设备</h2><label>设备名称<input id="preview-new-name" required maxlength="40"></label>
    <button id="preview-create" type="button" data-demo-primary>保存设备</button> <button id="preview-cancel" type="button" data-demo-secondary>取消</button></dialog>
    <script nonce="${nonce}">${assets['demo-ui.js']}</script><script nonce="${nonce}">${previewScript}</script></body></html>`;
  const policy = `sandbox allow-scripts; default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; frame-ancestors 'self'; base-uri 'none'; form-action 'none'`;
  return { html, policy };
}
