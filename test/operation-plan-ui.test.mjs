import test from 'node:test';
import assert from 'node:assert/strict';
import { moveOperationRow, removeOperationSteps } from '../src/operation-plan-editor.ts';

test('逐项调整步骤时保留其他方案的位置和内容', () => {
  const a = { id: 'a', featureId: 'f' };
  const b = { id: 'b', featureId: 'g' };
  const c = { id: 'c', featureId: 'f' };
  assert.deepEqual(moveOperationRow([a, b, c], 'c', -1, 'f'), [c, b, a]);
  assert.deepEqual(moveOperationRow([a, b, c], 'c', 1, 'f'), [a, b, c]);
});

test('删除步骤同步清理讲解与标注，保留全局图层', () => {
  const draft = {
    steps: [{ id: 'a' }, { id: 'b' }], narration: [{ stepId: 'a' }, { stepId: 'b' }],
    layers: [{ stepId: 'a' }, { id: 'desktop' }, { stepId: 'b' }],
  };
  assert.deepEqual(removeOperationSteps(draft, new Set(['a'])), {
    steps: [{ id: 'b' }], narration: [{ stepId: 'b' }], layers: [{ id: 'desktop' }, { stepId: 'b' }],
  });
});
