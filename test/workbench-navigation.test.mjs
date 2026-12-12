import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
const shell = readFileSync(new URL('../src/main.tsx', import.meta.url), 'utf8');
test('工作台用一处对话和一条制作流程导航', () => {
  assert.equal((shell.match(/<Conversation\b/g) ?? []).length, 1);
  assert.doesNotMatch(shell, /<aside className="sidebar"/);
  assert.deepEqual([...shell.matchAll(/data-workbench-stage="([^"]+)"/g)].map(match => match[1]), ['requirements', 'preview', 'production', 'review']);
});
test('设置和项目成果从工作台顶部打开，不切走项目流程', () => {
  const header = shell.match(/<header className="project-topbar">([\s\S]*?)<\/header>/)?.[1];
  assert.ok(header);
  assert.match(header, /aria-controls="workspace-settings"/);
  assert.match(header, /aria-controls="handoff-delivery"/);
  assert.match(shell, /<dialog[^>]*id="workspace-settings"/);
});