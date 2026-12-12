import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { strToU8, zipSync } from 'fflate';
import { createCodexAppServerAdapter } from '../dist-server/ai/codex-app-server.js';
import * as outputSchemas from '../dist-server/ai/output-schemas.js';
import { TaskService } from '../dist-server/tasks.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const fixture = fileURLToPath(new URL('../test-support/fake-codex-app-server.mjs', import.meta.url));
const skillText = await readFile(join(root, '.agents/skills/bid-demo-system/SKILL.md'), 'utf8');
const skillDigest = createHash('sha256').update(skillText).digest('hex');
const scene = { title: '核对测试值', role: '审核员', template: 'detail', action: '点击核对',
  fields: [{ label: '状态', before: '待核对', after: '已核对' }], assumption: '', durationMs: 6000 };
const project = {
  title: '合成演示',
  body: '<h1>演示</h1>',
  css: 'body { color: #123; }',
  script: 'void 0;',
  seedJson: '{"items":[]}',
  stateJson: '{}',
  controls: [{ id: 'save', label: '保存' }],
  acceptance: [{ operation: '点击保存', result: '展示保存结果' }],
};

function makeInput(overrides = {}) {
  const { context: contextOverrides, ...inputOverrides } = overrides;
  const context = {
    instruction: '遵循需求并使用当前上下文。',
    brief: '合成需求',
    requirements: [],
    messages: [{ role: 'user', text: '请生成合成演示系统。' }],
    fileIndex: [],
    skill: { name: 'bid-demo-system', text: skillText, digest: skillDigest },
    toolNames: [],
    ...contextOverrides,
  };
  return {
    taskId: 'task-test-1',
    projectId: 'project-test-1',
    conversationId: 'conversation-test-1',
    purpose: 'system',
    messageId: 'message-test-1',
    context,
    nativeSessionRef: null,
    limits: { maxSteps: 8, maxOutputBytes: 1_000_000 },
    ...inputOverrides,
  };
}

async function createAdapter(mode, input = makeInput(), extraEnv = {}) {
  const dataRoot = await mkdtemp(join(tmpdir(), 'ai-demo-studio-adapter-'));
  const traceFile = join(dataRoot, 'trace.jsonl');
  await writeFile(traceFile, '', 'utf8');
  const adapter = createCodexAppServerAdapter({
    projectRoot: root,
    startupTimeoutMs: 3_000,
    interruptTimeoutMs: 800,
    terminateTimeoutMs: 800,
    buildLaunch: (contextFile, cwd) => ({
      command: process.execPath, args: cwd === root ? [fixture] : [fixture, contextFile, cwd],
    }),
    spawnProcess: (command, args, options) => spawn(command, args, {
      ...options,
      env: {
        ...(options.env ?? process.env),
        FAKE_CODEX_MODE: mode,
        FAKE_CODEX_TRACE: traceFile,
        FAKE_CODEX_SKILL: skillText,
        FAKE_CODEX_TASK_ID: input.taskId,
        FAKE_CODEX_PROJECT_ID: input.projectId,
        FAKE_CODEX_MESSAGE_ID: input.messageId,
        FAKE_CODEX_OUTPUT: JSON.stringify({ reply: '已根据当前需求完成。', project: input.purpose === 'discuss' ? null : project }),
        ...extraEnv,
      },
    }),
    terminateProcessTree: async (child, timeoutMs) => {
      if (child.exitCode !== null || child.signalCode !== null) return true;
      try { child.kill(); } catch { return false; }
      return new Promise((resolveExit) => {
        const timer = setTimeout(() => resolveExit(false), timeoutMs);
        child.once('close', () => {
          clearTimeout(timer);
          resolveExit(true);
        });
      });
    },
  });
  return { adapter, dataRoot, traceFile };
}

function makeRuntime(input, events, signal = new AbortController().signal) {
  return {
    connection: { id: 'codex-connection-1', kind: 'codex', provider: 'codex', model: 'fake-model' },
    projectRoot: root,
    signal,
    emit: async (event) => { events.push(event); },
    tools: { call: async () => ({ ok: false, error: { code: 'NOT_AVAILABLE', message: '无工具' } }) },
  };
}

async function trace(traceFile) {
  return (await readFile(traceFile, 'utf8')).split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
}

async function until(check, timeoutMs = 2_000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const value = await check();
    if (value) return value;
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 10));
  }
  throw new Error('等待合成 app-server 状态超时。');
}

test('初始化 app-server，会话事件、消息增量、工具事件和系统结果按统一契约返回', async (t) => {
  const input = makeInput();
  const { adapter, dataRoot, traceFile } = await createAdapter('success', input);
  t.after(async () => { await adapter.close(); await rm(dataRoot, { recursive: true, force: true }); });
  const events = [];
  const result = await adapter.execute(input, makeRuntime(input, events));
  const methods = (await trace(traceFile)).filter((entry) => entry.event === 'request').map((entry) => entry.method);
  assert.ok(methods.includes('initialize'));
  assert.ok(methods.includes('thread/start'));
  assert.ok(methods.includes('turn/start'));
  assert.equal(events[0].type, 'session.bound');
  assert.equal(result.nativeSessionRef, 'thread-new');
  assert.equal(result.delivery.kind, 'system');
  assert.equal(result.delivery.project.title, project.title);
  assert.equal(result.delivery.skill.digest, skillDigest);
  assert.equal(events.filter((event) => event.type === 'tool.started').length, 2);
  assert.equal(events.filter((event) => event.type === 'tool.finished' && event.ok).length, 2);
  assert.equal(events.filter((event) => event.type === 'message.delta').map((event) => event.text).join(''), '已根据当前需求完成。');
  const started = (await trace(traceFile)).find((entry) => entry.event === 'turn-start-request');
  assert.ok(started.outputSchema);
});

test('从 Codex 桌面中启动工作台时，独立 app-server 不接入父会话的桌面工具管道', async (t) => {
  const previous = process.env.CODEX_APP_TOOLS_PIPE_PATH;
  process.env.CODEX_APP_TOOLS_PIPE_PATH = 'synthetic-desktop-tool-pipe';
  t.after(() => {
    if (previous === undefined) delete process.env.CODEX_APP_TOOLS_PIPE_PATH;
    else process.env.CODEX_APP_TOOLS_PIPE_PATH = previous;
  });
  const input = makeInput({ purpose: 'discuss' });
  const { adapter, dataRoot } = await createAdapter('standalone', input);
  t.after(async () => { await adapter.close(); await rm(dataRoot, { recursive: true, force: true }); });
  const result = await adapter.execute(input, makeRuntime(input, []));
  assert.equal(result.reply, '已根据当前需求完成。');
});

test('录制与审片使用仅回复的 Codex Schema，携带字幕且不登记技能加载', async (t) => {
  const input = makeInput({ purpose: 'handoff', context: {
    messages: [{ role: 'user', text: '请精简当前字幕。' }],
    handoff: { stage: 'review', scriptReady: true, video: { videoArtifactId: 'video', timeMs: 1200, durationMs: 3000,
      cues: [{ startMs: 1000, endMs: 2000, text: '当前页面显示测试值。' }] } },
  } });
  const { adapter, dataRoot } = await createAdapter('success', input,
    { FAKE_CODEX_OUTPUT: JSON.stringify({ reply: '建议改为「显示测试值」。' }) });
  t.after(async () => { await adapter.close(); await rm(dataRoot, { recursive: true, force: true }); });
  const entries = [];
  const runtime = { ...makeRuntime(input, []), recordInput: (entry) => entries.push(entry) };
  const result = await adapter.execute(input, runtime);
  assert.equal(result.reply, '建议改为「显示测试值」。');
  assert.equal(result.delivery, null);
  const request = entries.find(({ kind }) => kind === 'request');
  assert.deepEqual(request.outputSchema.required, ['reply']);
  assert.match(request.prompt, /当前页面显示测试值/);
  assert.ok(!entries.some(({ kind }) => kind === 'skill-state'));
});

test('requirements 使用独立原生输出 Schema，保留已读取的原文引用', async (t) => {
  const sourceRef = { artifactId: 'a-quote', locator: 'page:2', quote: '应提供审批流程' };
  const input = makeInput({ purpose: 'requirements', context: {
    attachmentIndex: [{ artifactId: 'a-quote', path: 'attachments/sample.pdf', mime: 'application/pdf', bytes: 20, name: '合成材料' }],
  } });
  const { adapter, dataRoot, traceFile } = await createAdapter('success', input, {
    FAKE_CODEX_ATTACHMENT: JSON.stringify(sourceRef),
    FAKE_CODEX_OUTPUT: JSON.stringify({ reply: '需求整理完成。', items: [{ text: '审批流程', outcome: '显示审批结果', sourceRef }] }),
  });
  t.after(async () => { await adapter.close(); await rm(dataRoot, { recursive: true, force: true }); });
  const result = await adapter.execute(input, makeRuntime(input, []));
  assert.deepEqual(result.delivery.items, [{ text: '审批流程', outcome: '显示审批结果', sourceRef, confirmed: false }]);
  const started = (await trace(traceFile)).find((entry) => entry.event === 'turn-start-request');
  assert.deepEqual(started.outputSchema.required, ['reply', 'items']);
});

test('新项目需求分析使用完整的 Codex 严格输出格式，允许新条目没有 ID', async (t) => {
  const input = makeInput({ purpose: 'requirements', context: { scopeReview: true } });
  const item = { id: null, text: '合成需求', sourceRef: null, system: '审批页面', demonstration: '提交申请',
    outcome: '显示审批状态', question: '由谁审批？', recommendation: '由部门负责人审批', scene };
  const { adapter, dataRoot, traceFile } = await createAdapter('success', input, {
    FAKE_CODEX_OUTPUT: JSON.stringify({ reply: '已起草需求。', items: [item] }),
  });
  t.after(async () => { await adapter.close(); await rm(dataRoot, { recursive: true, force: true }); });
  const result = await adapter.execute(input, makeRuntime(input, []));
  const started = (await trace(traceFile)).find((entry) => entry.event === 'turn-start-request');
  const schema = started.outputSchema.properties.items.items;
  assert.deepEqual([...schema.required].sort(), Object.keys(schema.properties).sort());
  assert.deepEqual(schema.properties.id.type, ['string', 'null']);
  assert.ok(schema.required.includes('scene'));
  const { id, ...row } = item;
  assert.deepEqual(result.delivery.items, [{ ...row, confirmed: false }]);
});

test('单条分镜反馈使用专用原生回复格式，纯样片反馈保留需求', async (t) => {
  const target = 'r-synthetic';
  const input = makeInput({ purpose: 'requirements', context: { scopeReview: true,
    requirements: [{ id: target, text: '核对测试值', outcome: '显示核对状态', sourceRef: null }],
    storyboardFeedback: { itemId: target, scene: null } } });
  const { adapter, dataRoot, traceFile } = await createAdapter('success', input, {
    FAKE_CODEX_OUTPUT: JSON.stringify({ reply: '已补充分镜。', scene, requirement: null }),
  });
  t.after(async () => { await adapter.close(); await rm(dataRoot, { recursive: true, force: true }); });
  const result = await adapter.execute(input, makeRuntime(input, []));
  assert.deepEqual(result.delivery, { kind: 'storyboard', scene, requirement: null });
  const request = (await trace(traceFile)).find(({ method }) => method === 'turn/start').params;
  assert.deepEqual(request.outputSchema.required, ['reply', 'scene', 'requirement']);
  const row = request.outputSchema.properties.requirement.anyOf[0];
  assert.deepEqual(row.properties.id.enum, [target]);
  assert.equal(Object.hasOwn(row.properties, 'scene'), false);
  assert.ok(request.input[0].text.includes(target));
});

test('已有附件时单幕节奏反馈可以沿用原需求，无须再次读取附件', async (t) => {
  const sourceRef = { artifactId: 'a-example', locator: 'line:1', quote: '显示核对状态' };
  const input = makeInput({ purpose: 'requirements', context: { scopeReview: true,
    attachmentIndex: [{ artifactId: sourceRef.artifactId, path: 'attachments/example.txt', name: '示例.txt', mime: 'text/plain', bytes: 100 }],
    requirements: [{ id: 'r-existing', text: '核对示例', outcome: sourceRef.quote, sourceRef }],
    messages: [{ role: 'user', text: '本幕多停留两秒。' }], storyboardFeedback: { itemId: 'r-existing', scene } } });
  const updated = { ...scene, durationMs: scene.durationMs + 2000 };
  const { adapter, dataRoot } = await createAdapter('success', input, {
    FAKE_CODEX_OUTPUT: JSON.stringify({ reply: '已延长两秒。', scene: updated, requirement: null }),
  });
  t.after(async () => { await adapter.close(); await rm(dataRoot, { recursive: true, force: true }); });
  const events = [];
  const result = await adapter.execute(input, makeRuntime(input, events));
  assert.deepEqual(result.delivery, { kind: 'storyboard', scene: updated, requirement: null });
  assert.ok(!events.some(({ type, name }) => type === 'tool.started' && name === 'read_attachment'));
});

test('定向业务修订只接受当前编号和本轮附件原文，分镜交付拒绝越界数据', () => {
  const source = { artifactId: 'a-synthetic', locator: 'line:1', quote: '显示测试数据' };
  const requirement = { id: 'r-synthetic', text: '核对测试值', outcome: '显示测试数据', sourceRef: source,
    system: '核对状态', demonstration: '点击核对', question: '', recommendation: '' };
  const reply = '已修订该条需求。';
  const parse = (scene, row = requirement) => outputSchemas.mapStoryboardOutput({ reply, scene, requirement: row }, [source], requirement.id);
  assert.deepEqual(parse(scene).delivery, { kind: 'storyboard', scene, requirement: { ...requirement, confirmed: false } });
  assert.throws(() => outputSchemas.mapStoryboardOutput({ reply, scene, requirement }, [], requirement.id), { code: 'OUTPUT_INVALID' });
  const withSavedSource = (row) => outputSchemas.mapStoryboardOutput({ reply, scene, requirement: row }, [], requirement.id, source);
  assert.deepEqual(withSavedSource(requirement).delivery.requirement.sourceRef, source);
  assert.throws(() => withSavedSource({ ...requirement, sourceRef: { ...source, quote: '测试数据' } }), { code: 'OUTPUT_INVALID' });
  for (const invalidRow of [{ ...requirement, id: 'r-other' }, { ...requirement, id: null },
    { ...requirement, sourceRef: { ...source, quote: '杜撰' } }, { ...requirement, scene }]) {
    assert.throws(() => parse(scene, invalidRow), { code: 'OUTPUT_INVALID' });
  }
  for (const invalidScene of [null, { ...scene, template: 'html' }, { ...scene, durationMs: 1499 },
    { ...scene, durationMs: 60001 }, { ...scene, durationMs: 3000.1 }, { ...scene, fields: [] },
    { ...scene, fields: Array(9).fill(scene.fields[0]) }, { ...scene, fields: [{ label: '值', before: '', after: '' }] },
    { ...scene, title: '过长'.repeat(500) }, { ...scene, action: ' ' }, { ...scene, script: '任意代码' }]) {
    assert.throws(() => parse(invalidScene), { code: 'OUTPUT_INVALID' });
  }
  for (const durationMs of [1500, 60000]) assert.equal(parse({ ...scene, durationMs }).delivery.scene.durationMs, durationMs);
  const analyze = (row) => outputSchemas.mapRequirementsOutput({ reply, items: [row] }, [source], true);
  assert.equal(Object.hasOwn(analyze(requirement).delivery.items[0], 'scene'), false);
  assert.equal(analyze({ ...requirement, scene: null }).delivery.items[0].scene, null);
  assert.throws(() => analyze({ ...requirement, scene: {} }), { code: 'OUTPUT_INVALID' });
});

test('plan 使用原生草稿 Schema；有当前源码时须取得读取记录', async (t) => {
  const input = makeInput({ purpose: 'plan' });
  const draft = { description: '合成方案草稿' };
  const { adapter, dataRoot, traceFile } = await createAdapter('success', input, {
    FAKE_CODEX_OUTPUT: JSON.stringify({ reply: '已拟定方案。', draftJson: JSON.stringify(draft) }),
  });
  t.after(async () => { await adapter.close(); await rm(dataRoot, { recursive: true, force: true }); });
  const events = [];
  const result = await adapter.execute(input, makeRuntime(input, events));
  assert.deepEqual(result.delivery, { kind: 'plan', draft });
  assert.equal(events.filter(({ type }) => type === 'message.delta').map(({ text }) => text).join(''), '已拟定方案。');
  const started = (await trace(traceFile)).find((entry) => entry.event === 'turn-start-request');
  assert.deepEqual(started.outputSchema.required, ['reply', 'draftJson']);
  input.context.fileIndex = [{ artifactId: 'a-source', path: 'source/test.zip', bytes: 50 }];
  await assert.rejects(adapter.execute(input, makeRuntime(input, [])), { code: 'SOURCE_CHECK_FAILED' });
});

test('恢复原生线程并忽略其他 turn 与未知通知', async (t) => {
  const input = makeInput({ nativeSessionRef: 'opaque-thread-id' });
  const { adapter, dataRoot, traceFile } = await createAdapter('success', input);
  t.after(async () => { await adapter.close(); await rm(dataRoot, { recursive: true, force: true }); });
  const events = [];
  const result = await adapter.execute(input, makeRuntime(input, events));
  const methods = (await trace(traceFile)).filter((entry) => entry.event === 'request').map((entry) => entry.method);
  assert.ok(methods.includes('thread/resume'));
  assert.equal(result.nativeSessionRef, 'opaque-thread-id');
  assert.ok(events.every((event) => event.type !== 'message.delta' || !event.text.includes('不可发布')));
});

test('原生线程被占用时用工作台上下文继续，并记住替代线程', async (t) => {
  const input = makeInput({ purpose: 'discuss', nativeSessionRef: 'occupied-thread-id' });
  const { adapter, dataRoot, traceFile } = await createAdapter('writer-conflict', input);
  t.after(async () => { await adapter.close(); await rm(dataRoot, { recursive: true, force: true }); });

  const events = [];
  const entries = [];
  const first = await adapter.execute(input, { ...makeRuntime(input, events), recordInput: (entry) => entries.push(entry),
    priorSkill: (threadId) => threadId === input.nativeSessionRef ? { taskId: 'old-task', turnKey: 'old-turn' } : null });
  const second = await adapter.execute(input, makeRuntime(input, events));
  assert.equal(first.nativeSessionRef, 'thread-new');
  assert.equal(entries.find(({ kind }) => kind === 'request').reusedFrom, null);
  assert.equal(second.nativeSessionRef, first.nativeSessionRef);
  const requests = (await trace(traceFile)).filter(({ event, method }) => event === 'request' && /^(thread\/|turn\/start$)/.test(method));
  assert.deepEqual(requests.map(({ method }) => method), ['thread/resume', 'thread/start', 'turn/start', 'turn/start']);
  assert.ok(requests.slice(2).every(({ params }) => params.threadId === first.nativeSessionRef));
  assert.ok(events.some(({ type, nativeSessionRef }) => type === 'session.bound' && nativeSessionRef === first.nativeSessionRef));
});

test('其他会话恢复错误继续报错，不创建替代线程', async (t) => {
  const input = makeInput({ purpose: 'discuss', nativeSessionRef: 'failed-thread-id' });
  const { adapter, dataRoot, traceFile } = await createAdapter('resume-error', input);
  t.after(async () => { await adapter.close(); await rm(dataRoot, { recursive: true, force: true }); });
  await assert.rejects(adapter.execute(input, makeRuntime(input, [])), { code: 'CONNECTION_UNAVAILABLE' });
  assert.ok(!(await trace(traceFile)).some(({ method }) => method === 'thread/start'));
});

test('turn/start 返回错误但同一 thread 的 turn/started 到达时，以事件确认并继续等待终态', async (t) => {
  const input = makeInput({ purpose: 'discuss' });
  const { adapter, dataRoot } = await createAdapter('start-error', input);
  t.after(async () => { await adapter.close(); await rm(dataRoot, { recursive: true, force: true }); });
  const result = await adapter.execute(input, makeRuntime(input, []));
  assert.equal(result.reply, '已根据当前需求完成。');
});

test('Codex 拒绝输出格式时返回具体提示', async (t) => {
  const input = makeInput({ purpose: 'requirements', context: { scopeReview: true } });
  const { adapter, dataRoot } = await createAdapter('schema-rejected', input);
  t.after(async () => { await adapter.close(); await rm(dataRoot, { recursive: true, force: true }); });
  await assert.rejects(adapter.execute(input, makeRuntime(input, [])), { code: 'OUTPUT_INVALID',
    message: '当前 Codex 连接拒绝了工作台的结构化输出格式，请在「AI 连接」重新检查。' });
});

test('最终结构化输出缺字段时拒绝交付', async (t) => {
  const input = makeInput({ purpose: 'discuss' });
  const { adapter, dataRoot } = await createAdapter('invalid-output', input);
  t.after(async () => { await adapter.close(); await rm(dataRoot, { recursive: true, force: true }); });
  await assert.rejects(adapter.execute(input, makeRuntime(input, [])), { code: 'OUTPUT_INVALID' });
});

test('模型只列出工具时，仍可根据直接发送的资料返回合格需求', async (t) => {
  const input = makeInput({ purpose: 'requirements', context: { scopeReview: true } });
  const output = { reply: '已整理需求。', items: [{ id: null, text: '核对测试值', outcome: '看到核对结果',
    system: '显示状态', demonstration: '点击核对', question: '', recommendation: '', scene: null, sourceRef: null }] };
  const { adapter, dataRoot } = await createAdapter('missing-receipt', input, { FAKE_CODEX_OUTPUT: JSON.stringify(output) });
  t.after(async () => { await adapter.close(); await rm(dataRoot, { recursive: true, force: true }); });
  const entries = [];
  const result = await adapter.execute(input, { ...makeRuntime(input, []), recordInput: (entry) => entries.push(entry) });
  assert.equal(result.delivery.items[0].text, '核对测试值');
  const request = entries.find(({ kind }) => kind === 'request');
  assert.ok(request.prompt.includes(input.context.brief));
  assert.ok(request.prompt.includes(skillText));
  assert.ok(!entries.some(({ kind }) => kind === 'tool'));
});

test('连接检查分别验证后台、实际结构化结果和实际材料读取', async () => {
  for (const [mode, expected] of [
    ['success', { startup: true, structuredOutput: true, tools: true }],
    ['missing-receipt', { startup: true, structuredOutput: true, tools: false }],
    ['invalid-output', { startup: true, structuredOutput: false, tools: true }],
  ]) {
    const { adapter, dataRoot, traceFile } = await createAdapter(mode);
    try {
      const result = await adapter.probe(makeRuntime(makeInput(), []).connection);
      assert.deepEqual(result.checks, expected);
      assert.equal(result.available, expected.structuredOutput);
      assert.equal(result.model, 'fake-model');
      const thread = (await trace(traceFile)).find(({ method }) => method === 'thread/start');
      assert.equal(thread.params.ephemeral, true);
      assert.notEqual(thread.params.cwd, root);
    } finally {
      await adapter.close();
      await rm(dataRoot, { recursive: true, force: true });
    }
  }
});

test('直接发送资料后，仍然拒绝没有附件原文读取记录的需求分析', async (t) => {
  const input = makeInput({ purpose: 'requirements', context: { scopeReview: true,
    attachmentIndex: [{ artifactId: 'attachment-1', name: '材料.txt', path: '材料.txt', mime: 'text/plain', bytes: 12 }] } });
  const { adapter, dataRoot } = await createAdapter('missing-attachment', input, { FAKE_CODEX_OUTPUT: '{"reply":"已整理需求。","items":[]}' });
  t.after(async () => { await adapter.close(); await rm(dataRoot, { recursive: true, force: true }); });
  await assert.rejects(adapter.execute(input, makeRuntime(input, [])),
    { code: 'SOURCE_CHECK_FAILED', message: '本轮未成功读取附件原文，请检查连接的材料读取能力。' });
});

test('复用技能后发生上下文压缩时，重新读取后才接受本轮结果', async (t) => {
  const input = makeInput({ purpose: 'discuss' });
  const { adapter, dataRoot } = await createAdapter('compaction', input);
  t.after(async () => { await adapter.close(); await rm(dataRoot, { recursive: true, force: true }); });
  const entries = [];
  const runtime = {
    ...makeRuntime(input, []),
    recordInput: (entry) => entries.push(entry),
    priorSkill: (threadId, digest) => {
      const latest = entries.findLast((entry) => entry.kind === 'skill-state' && entry.threadId === threadId);
      return latest?.digest === digest ? { taskId: input.taskId, turnKey: latest.turnKey } : null;
    },
  };
  const first = await adapter.execute(input, runtime);
  await adapter.execute({ ...input, nativeSessionRef: first.nativeSessionRef }, runtime);
  const requests = entries.filter((entry) => entry.kind === 'request');
  assert.deepEqual(requests.map(({ reason }) => reason), ['initial', 'initial', 'skill-reload']);
  assert.deepEqual(requests.map(({ prompt }) => prompt.includes(skillText)), [true, false, true]);
  assert.equal(entries.filter((entry) => entry.kind === 'tool' && entry.name === 'load_bid_demo_system_skill').length, 2);
});

test('已有源码被列入读取索引时，必须取得本轮源码读取 receipt', async (t) => {
  const sourcePath = 'test-support/fake-codex-app-server.mjs';
  const sourceBytes = (await readFile(join(root, sourcePath))).byteLength;
  const input = makeInput({ context: { fileIndex: [{ artifactId: 'source-current', path: sourcePath, bytes: sourceBytes }] } });
  const { adapter, dataRoot } = await createAdapter('success', input, { FAKE_CODEX_SOURCE_ARTIFACT_ID: 'source-current' });
  t.after(async () => { await adapter.close(); await rm(dataRoot, { recursive: true, force: true }); });
  const result = await adapter.execute(input, makeRuntime(input, []));
  assert.equal(result.delivery.kind, 'system');
});

test('取消先返回 cancelling，等待 turn 终态并丢弃迟到结果', async (t) => {
  const input = makeInput({ purpose: 'discuss' });
  const { adapter, dataRoot, traceFile } = await createAdapter('cancel-race', input);
  t.after(async () => { await adapter.close(); await rm(dataRoot, { recursive: true, force: true }); });
  const events = [];
  const tasks = new TaskService({
    adapter,
    createRuntime: async () => {
      const base = makeRuntime(input, events);
      return { connection: base.connection, projectRoot: base.projectRoot, tools: base.tools };
    },
    onEvent: async (_taskId, event) => events.push(event),
  });
  assert.equal((await tasks.startAi(input)).state, 'queued');
  await until(async () => (await trace(traceFile)).some((entry) => entry.event === 'turn-start-request'));
  assert.equal((await tasks.cancel(input.taskId)).state, 'cancelling');
  await until(() => tasks.get(input.taskId).state === 'cancelled');
  assert.equal(tasks.getResult(input.taskId), null);
  assert.ok((await trace(traceFile)).some((entry) => entry.event === 'interrupt-response'));
  assert.ok((await trace(traceFile)).some((entry) => entry.event === 'turn-completed' && entry.status === 'completed'));
  assert.equal(events.some((event) => event.type === 'message.delta'), false);
});

test('Codex 等待超过旧版任务时限后仍可手动停止', async (t) => {
  const input = makeInput({ purpose: 'discuss' });
  input.limits.timeoutMs = 20;
  const { adapter, dataRoot, traceFile } = await createAdapter('cancel-race', input);
  t.after(async () => { await adapter.close(); await rm(dataRoot, { recursive: true, force: true }); });
  const controller = new AbortController();
  const outcome = adapter.execute(input, makeRuntime(input, [], controller.signal)).catch((error) => error);
  await until(async () => (await trace(traceFile)).some((entry) => entry.event === 'turn-start-request'));
  await new Promise((resolve) => setTimeout(resolve, 90));
  const requests = await trace(traceFile);
  controller.abort();
  assert.equal((await outcome).code, 'TASK_CANCELLED');
  assert.ok(!requests.some((entry) => entry.method === 'turn/interrupt'));
});

test('interrupt 超时后只终止本适配器子进程并确认停止', async (t) => {
  const input = makeInput({ purpose: 'discuss' });
  const { adapter, dataRoot, traceFile } = await createAdapter('interrupt-timeout', input);
  t.after(async () => { await adapter.close(); await rm(dataRoot, { recursive: true, force: true }); });
  const tasks = new TaskService({
    adapter,
    createRuntime: async () => {
      const base = makeRuntime(input, []);
      return { connection: base.connection, projectRoot: base.projectRoot, tools: base.tools };
    },
  });
  await tasks.startAi(input);
  await until(async () => (await trace(traceFile)).some((entry) => entry.event === 'turn-start-request'));
  await tasks.cancel(input.taskId);
  await until(() => tasks.get(input.taskId).state === 'cancelled', 2_000);
  assert.equal(tasks.getResult(input.taskId), null);
  assert.ok((await trace(traceFile)).some((entry) => entry.event === 'interrupt-response'));
  assert.equal((await trace(traceFile)).some((entry) => entry.event === 'turn-completed'), false);
});

test('人工输入请求进入 waiting_input，按原 JSON-RPC id 回复', async (t) => {
  const input = makeInput({ purpose: 'discuss' });
  const { adapter, dataRoot, traceFile } = await createAdapter('permission', input);
  t.after(async () => { await adapter.close(); await rm(dataRoot, { recursive: true, force: true }); });
  const events = [];
  const tasks = new TaskService({
    adapter,
    createRuntime: async () => {
      const base = makeRuntime(input, events);
      return { connection: base.connection, projectRoot: base.projectRoot, tools: base.tools };
    },
    onEvent: async (_taskId, event) => events.push(event),
  });
  await tasks.startAi(input);
  await until(() => tasks.get(input.taskId).state === 'waiting_input');
  const request = events.find((event) => event.type === 'permission.requested');
  assert.equal(request.requestId, '700');
  assert.equal(request.questions[0].id, 'reason');
  const answer = { answers: { reason: { answers: ['合成答复'] } } };
  await tasks.respondInput(input.taskId, request.requestId, answer);
  await until(() => tasks.get(input.taskId).state === 'succeeded');
  const response = (await trace(traceFile)).find((entry) => entry.event === 'client-response' && entry.id === 700);
  assert.deepEqual(response.result, answer);
});

test('上下文 MCP 工具只读本轮上下文与索引内源码，并拒绝项目外路径', async (t) => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'ai-demo-studio-mcp-'));
  const contextFile = join(dataRoot, 'context.json');
  const sourcePath = 'example.mjs';
  const sourceText = 'const mode = "synthetic";';
  const zip = zipSync({ [sourcePath]: strToU8(sourceText) });
  await writeFile(join(dataRoot, sourcePath), sourceText);
  await writeFile(join(dataRoot, 'source.zip'), zip);
  const context = {
    taskId: 'task-mcp', projectId: 'project-mcp', conversationId: 'conversation-mcp', messageId: 'message-mcp',
    purpose: 'plan', instruction: '读取合成上下文。', brief: '合成需求', requirements: [],
    currentPlan: { description: '合成草稿' },
    messages: [{ role: 'user', text: '查看索引文件' }],
    fileIndex: [{ artifactId: 'source-ok', path: sourcePath, bytes: Buffer.byteLength(sourceText) },
      { artifactId: 'source-zip', path: 'source.zip', bytes: zip.byteLength }],
    skill: { name: 'bid-demo-system', text: skillText, digest: skillDigest }, toolNames: [],
  };
  await writeFile(contextFile, JSON.stringify(context), 'utf8');
  const helper = fileURLToPath(new URL('../server/ai/context-mcp.mjs', import.meta.url));
  const child = spawn(process.execPath, [helper, contextFile, dataRoot, root], { cwd: root, stdio: ['pipe', 'pipe', 'pipe'] });
  t.after(async () => {
    child.kill();
    await rm(dataRoot, { recursive: true, force: true });
  });
  child.stdout.setEncoding('utf8');
  let buffer = '';
  const pending = new Map();
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    let newline;
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (!line) continue;
      const message = JSON.parse(line);
      if (pending.has(message.id)) {
        const resolvePending = pending.get(message.id);
        pending.delete(message.id);
        resolvePending(message);
      }
    }
  });
  const request = (id, method, params) => new Promise((resolveResponse) => {
    pending.set(id, resolveResponse);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  await request(1, 'initialize', {
    protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' },
  });
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  const tools = await request(2, 'tools/list', {});
  assert.deepEqual(tools.result.tools.map(({ name }) => name), [
    'get_demo_brief', 'read_attachment', 'load_bid_demo_system_skill', 'get_current_source',
  ]);
  const brief = await request(3, 'tools/call', { name: 'get_demo_brief', arguments: {} });
  assert.match(brief.result.content[0].text, /task-mcp/);
  const parsed = JSON.parse(brief.result.content[0].text);
  assert.equal(parsed.planSchema.properties.schemaVersion.const, '0.3');
  assert.deepEqual(parsed.currentPlan, context.currentPlan);
  const skill = await request(4, 'tools/call', { name: 'load_bid_demo_system_skill', arguments: {} });
  assert.equal(skill.result.content[0].text, skillText);
  const source = await request(5, 'tools/call', { name: 'get_current_source', arguments: { artifactId: 'source-ok' } });
  assert.match(source.result.content[0].text, /const mode/);
  const entries = await request(7, 'tools/call', { name: 'get_current_source', arguments: { artifactId: 'source-zip' } });
  assert.deepEqual(JSON.parse(entries.result.content[0].text).files, [sourcePath]);
  const archivedSource = await request(8, 'tools/call',
    { name: 'get_current_source', arguments: { artifactId: 'source-zip', file: sourcePath } });
  assert.equal(archivedSource.result.content[0].text, sourceText);
  context.fileIndex = [{ artifactId: 'source-outside', path: '../README.md', bytes: 10 }];
  await writeFile(contextFile, JSON.stringify(context), 'utf8');
  const denied = await request(6, 'tools/call', { name: 'get_current_source', arguments: { artifactId: 'source-outside' } });
  assert.equal(denied.result.isError, true);
});

test('app-server 中途退出返回 WORKER_LOST，不把未知通知当成成功', async (t) => {
  const input = makeInput({ purpose: 'discuss' });
  const { adapter, dataRoot } = await createAdapter('worker-exit', input);
  t.after(async () => { await adapter.close(); await rm(dataRoot, { recursive: true, force: true }); });
  await assert.rejects(adapter.execute(input, makeRuntime(input, [])), { code: 'WORKER_LOST' });
});
