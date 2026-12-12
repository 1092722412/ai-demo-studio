import assert from 'node:assert/strict';
import test from 'node:test';
import { checkGeneratedSystem } from '../server/generation-check.mjs';

const candidate = {
  title: '合成校验',
  body: `<nav><button id="open-rules" type="button" data-studio-view="rules">规则管理</button></nav>
    <main id="rules" data-studio-panel><table id="rule-list"><thead><tr><th>名称</th></tr></thead><tbody></tbody></table></main>`,
  css: ':root { --studio-control-accent: #066; }',
  script: `const pager = DemoUI.pagination(document.getElementById('rule-list'));
    pager.setRows(['规则甲', '规则乙'].map(name => {
      const row = document.createElement('tr'); row.insertCell().textContent = name; return row;
    }));`,
  seedJson: '{}', stateJson: '{}',
};

test('生成校验在浏览器检查导航、分页与表格内容', async () => {
  const signal = new AbortController().signal;
  assert.deepEqual(await checkGeneratedSystem(candidate, signal), []);
  const broken = { ...candidate, body: candidate.body.replace(
    '<button id="open-rules" type="button" data-studio-view="rules">规则管理</button>',
    '<a id="open-rules" href="#rules">规则管理</a>'), script: '' };
  const issues = await checkGeneratedSystem(broken, signal);
  assert.deepEqual(issues.map(({ rule, element }) => [rule, element]), [
    ['navigation', 'open-rules'], ['pagination', 'rule-list'],
  ]);
  assert.deepEqual((await checkGeneratedSystem({ ...candidate,
    css: '.studio-pagination{display:none}' }, signal)).map(({ rule }) => rule), ['pagination']);
});

test('接口声明无效时仍一次返回分页和窄屏问题', async () => {
  const form = '<form id="search" data-demo-filters><label data-demo-filter-field>名称<input></label>' +
    '<div data-demo-filter-actions><button data-demo-primary>查询</button></div></form>';
  const second = '<table id="materials"><thead><tr><th>物资</th></tr></thead><tbody></tbody></table>';
  const project = { ...candidate, body: candidate.body.replace('<table', form + '<table').replace('</main>', second + '</main>'),
    script: `DemoAPI.onEnter('rules', () => { ${candidate.script} });`,
    css: '@media (max-width: 800px) { #search { min-width: 900px; } }', mockPagesJson: '[]' };
  const issues = await checkGeneratedSystem(project, new AbortController().signal, undefined, { requireMockPages: true });
  assert.ok(issues.some(({ rule, reason }) => rule === 'business-api' && reason.includes('受阻')));
  assert.deepEqual(issues.filter(({ rule }) => rule === 'pagination').map(({ element }) => element), ['materials']);
  assert.ok(issues.some(({ rule, reason }) => rule === 'filters' && reason.includes('窄宽')));
});

test('卡片分页复用页码、禁用状态和筛选复位，隐藏控件仍会阻止发布', async () => {
  const signal = new AbortController().signal;
  const preset = { version: 1, paletteId: 'mint', styleId: 'card-list' };
  const body = candidate.body.replace(/<table.*<\/table>/, '<div id="records" data-studio-cards></div>');
  const cards = { ...candidate, body: `<div data-demo-shell>${body}</div>`,
    script: `const pager = DemoUI.cardPagination(document.getElementById('records'), { pageSize: 5 });
      pager.setItems(Array.from({ length: 12 }, (_, i) => {
        const card = document.createElement('article'); card.textContent = '记录 ' + (i + 1); return card;
      }));` };
  assert.deepEqual(await checkGeneratedSystem(cards, signal, preset), []);
  const broken = await checkGeneratedSystem({ ...cards, css: '.studio-pagination { display: none !important }' }, signal, preset);
  assert.deepEqual(broken.map(({ rule, element }) => [rule, element]), [['pagination', 'records']]);
  assert.deepEqual((await checkGeneratedSystem({ ...cards, script: '' }, signal, preset)).map(({ rule }) => rule), ['pagination']);
  assert.deepEqual((await checkGeneratedSystem({ ...cards, body }, signal, preset)).map(({ rule }) => rule), ['navigation']);
});

test('顶部导航在十项子菜单和多个分组时保留左侧菜单和右侧内容，查询区保持对齐', async () => {
  const signal = new AbortController().signal;
  const entries = '<button type="button" id="open-first" data-studio-view="first">台账</button>' +
    '<button type="button" id="open-second" data-studio-view="second">监控</button>';
  const group = '<div data-studio-nav-group><button type="button" aria-controls="assets" aria-expanded="false">资源管理</button>' +
    `<div id="assets">${entries}${Array.from({ length: 8 }, (_, index) =>
      `<button type="button" data-studio-view="asset-${index}">资源功能 ${index + 1}</button>`).join('')}</div></div>` +
    '<div data-studio-nav-group><button type="button" aria-controls="ops" aria-expanded="false">运维管理</button>' +
    '<div id="ops"><button type="button" data-studio-view="inspection">巡检</button></div></div>';
  const fields = ['名称', '编号', '区域', '状态'].map((name) =>
    `<label data-demo-filter-field>${name}<input type="search"></label>`).join('');
  const body = `<div data-demo-shell><nav>${group}</nav><main><section id="first" data-studio-panel>资源台账</section>
    <section id="second" data-studio-panel><form id="search" data-demo-filters>${fields}
    <div data-demo-filter-actions><button type="submit" data-demo-primary>查询</button><button type="reset" data-demo-secondary>重置</button></div>
    </form></section>${Array.from({ length: 8 }, (_, index) =>
      `<section id="asset-${index}" data-studio-panel>资源功能 ${index + 1}</section>`).join('')}
    <section id="inspection" data-studio-panel>巡检</section></main></div>`;
  const project = { ...candidate, body, css: '', script: '' };
  const sidebar = { version: 1, paletteId: 'mint', styleId: 'classic-ledger' };
  const top = { ...sidebar, styleId: 'list-detail' };
  assert.deepEqual(await checkGeneratedSystem(project, signal, sidebar), []);
  assert.deepEqual(await checkGeneratedSystem(project, signal, top), []);
  const flat = await checkGeneratedSystem({ ...project, body: body.replace(group, entries) }, signal, sidebar);
  assert.ok(flat.some(({ rule, element }) => rule === 'navigation' && element === 'nav'));
  const misaligned = await checkGeneratedSystem({ ...project,
    css: '[data-demo-filter-actions] { transform: translateY(-8px) }' }, signal, top);
  assert.ok(misaligned.some(({ rule, element }) => rule === 'filters' && element === 'search'));
  const detached = await checkGeneratedSystem({ ...project,
    css: '[data-demo-filter-actions] { transform: translateY(-40px) }' }, signal, top);
  assert.ok(detached.some(({ rule, element }) => rule === 'filters' && element === 'search'));
  const overflow = await checkGeneratedSystem({ ...project,
    css: '@media (max-width: 800px) { #search { min-width: 900px; } }' }, signal, sidebar);
  assert.ok(overflow.some(({ rule, reason }) => rule === 'filters' && reason.includes('窄宽')), JSON.stringify(overflow));
  const unmarked = await checkGeneratedSystem({ ...project, body: body.replace('<form id="search" data-demo-filters>', '<div id="search">')
    .replace('</form>', '</div>').replaceAll('type="search"', 'type="text"') }, signal, top);
  assert.ok(unmarked.some(({ rule, element }) => rule === 'filters' && element === 'search'));
});
