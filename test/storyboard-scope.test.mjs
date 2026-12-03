import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import * as scope from '../dist-server/scope.js';
import { initializeStore } from '../dist-server/store/repository.js';

const projectId = 'p-storyboard';
const row = { id: 'r-review', text: '审核申请', system: '申请审批', demonstration: '点击通过', outcome: '显示已通过',
  sourceRef: null, origin: 'analysis', question: '', recommendation: '', excluded: false };
const other = { ...row, id: 'r-list', text: '查看申请列表' };
const scene = { title: '审核申请', role: '审核人', template: 'detail', fields: [{ label: '状态', before: '待审核', after: '已通过' }],
  action: '点击通过', assumption: '假设由一人审核', durationMs: 6000 };
const revised = { ...scene, title: '查看审核结果' };

async function setup(t, items = [row, other]) {
  const dir = await mkdtemp(join(tmpdir(), 'studio-storyboard-scope-'));
  const repository = await initializeStore(dir);
  t.after(async () => { repository.close(); await rm(dir, { recursive: true, force: true }); });
  const project = repository.saveProject({ id: projectId, title: '合成样片测试', brief: '核对申请审批', stage: 'requirements',
    connectionId: null, currentSourceId: null, currentVideoId: null, createdAt: '2026-12-02', updatedAt: '2026-12-02' });
  repository.saveScope(projectId, { items, confirmedToken: scope.scopeToken(project, items) });
  const service = scope.createScopeService(repository);
  const read = () => service.read(projectId);
  const raw = () => repository.getScope(projectId);
  const save = (body) => service.save(projectId, body, read().editToken);
  const analyze = (rows) => repository.transaction((tx) => scope.applyScopeAnalysis(tx, projectId, rows));
  const feedback = (token, nextScene, requirement = null) => repository.transaction((tx) =>
    scope.applyStoryboardFeedback(tx, projectId, row.id, token, nextScene, requirement));
  return { read, raw, save, analyze, feedback, repository };
}

test('需求分析补全旧行样片后，范围保持确认，旧样片令牌过期', async (t) => {
  const { recommendation: _recommendation, ...legacyRow } = row;
  const { read, raw, analyze } = await setup(t, [legacyRow, other]);
  const before = read();
  assert.equal(typeof before.items[0].sceneToken, 'string');
  assert.deepEqual(analyze([{ ...row, scene }]), { scopeChanged: false, storyboardChanged: true });
  const after = read();
  assert.deepEqual(after.items[0].scene, scene);
  assert.equal(after.confirmed, true);
  assert.equal(after.editToken, before.editToken);
  assert.notEqual(after.items[0].sceneToken, before.items[0].sceneToken);
  assert.equal(after.items[1].sceneToken, before.items[1].sceneToken);
  assert.equal(Object.hasOwn(raw().items[0], 'sceneToken'), false);
  for (const update of [row, { ...row, scene: null }, { ...row, scene }]) {
    assert.deepEqual(analyze([update]), { scopeChanged: false, storyboardChanged: false });
  }
  assert.deepEqual(read().items[0].scene, scene);
  assert.deepEqual(analyze([{ ...row, outcome: '显示待归档', scene: null }]), { scopeChanged: true, storyboardChanged: true });
  assert.ok(read().items[0].scene == null);
  const addition = { text: '创建申请', system: '创建申请', demonstration: '点新建', outcome: '显示新记录' };
  assert.deepEqual(analyze([{ ...addition, scene: null }]), { scopeChanged: true, storyboardChanged: false });
  assert.deepEqual(analyze([{ ...addition, text: '新增申请', scene }]), { scopeChanged: true, storyboardChanged: true });
  assert.deepEqual(read().items.at(-1).scene, scene);
  assert.equal(read().confirmed, false);
});

test('手工保存与确认不能写入伪造样片，修改业务内容会清除过时画面', async (t) => {
  const { read, raw, save } = await setup(t, [{ ...row, scene }, other]);
  const before = read();
  const forged = before.items.map((item) => ({ ...item, scene: revised, sceneToken: '客户端令牌' }));
  for (const confirm of [false, true]) {
    const saved = save({ items: forged, confirm });
    assert.deepEqual(saved.items[0].scene, scene);
    assert.equal(saved.items[0].sceneToken, before.items[0].sceneToken);
    assert.ok(saved.items[1].scene == null);
    assert.equal(saved.confirmed, true);
  }
  const changed = save({ items: [{ ...forged[0], outcome: '显示待归档' }, forged[1]] });
  assert.ok(changed.items[0].scene == null);
  assert.notEqual(changed.items[0].sceneToken, before.items[0].sceneToken);
  assert.equal(changed.confirmed, false);
  save({ items: [changed.items[0]] });
  assert.equal(raw().items[1].excluded, true);
  assert.equal(read().items[1].sceneToken, undefined);
  assert.equal(Object.hasOwn(raw().items[1], 'sceneToken'), false);
});

test('单项反馈分别更新样片和业务，拒绝旧令牌并保留其他条目', async (t) => {
  const { read, raw, feedback } = await setup(t);
  const before = read();
  const token = before.items[0].sceneToken;
  assert.equal(feedback(token, scene), false);
  assert.deepEqual(raw().items[0].scene, scene);
  assert.equal(raw().confirmedToken, before.editToken);
  const latest = read().items[0].sceneToken;
  assert.throws(() => feedback(token, revised), { code: 'EDIT_CONFLICT' });
  assert.equal(feedback(latest, revised, { ...row, outcome: '显示已归档' }), true);
  assert.deepEqual(raw().items[0], { ...row, outcome: '显示已归档', scene: revised });
  assert.deepEqual(read().items[1], before.items[1]);
  assert.equal(raw().confirmedToken, null);
});

test('错误目标、非法样片、已排除条目和失败事务都保留原需求与样片', async (t) => {
  const { read, raw, save, feedback, repository } = await setup(t, [{ ...row, scene }, other]);
  const token = read().items[0].sceneToken;
  const original = raw();
  assert.throws(() => feedback(token, revised, other), { code: 'OUTPUT_INVALID' });
  assert.throws(() => feedback(token, { ...revised, template: '未知模板' }, row), { code: 'OUTPUT_INVALID' });
  assert.throws(() => feedback(token, revised, { ...row, text: '' }), { code: 'VALIDATION_FAILED' });
  assert.throws(() => repository.transaction((tx) => {
    scope.applyStoryboardFeedback(tx, projectId, row.id, token, revised, { ...row, text: '更新审核' });
    throw new Error('模拟任务写入失败');
  }), /模拟任务写入失败/);
  assert.deepEqual(raw(), original);
  save({ items: [other] });
  const excluded = raw();
  assert.throws(() => feedback(token, revised), { code: 'EDIT_CONFLICT' });
  assert.deepEqual(raw(), excluded);
});
