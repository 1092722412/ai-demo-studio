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
