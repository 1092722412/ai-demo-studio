import { spawn } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';

const mode = process.argv[2];
const write = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
const reply = (id, result) => write({ id, result });
const fail = (id, code) => write({ id, error: { code, message: '合成错误' } });
let session;
let promptId;
let tools;
let pendingPermission = false;
const probeRead = { artifactId: 'probe-attachment', offset: 0, limit: 1 };
const probePermissions = [
  { toolName: 'Bash', params: probeRead },
  { toolName: 'mcp__demo_studio__read_attachment', params: { ...probeRead, artifactId: 'other-attachment' } },
  { toolName: 'mcp__demo_studio__read_attachment', params: probeRead },
  { toolName: 'mcp__demo_studio__read_attachment', params: probeRead },
];
let probePermissionIndex = 0;
const approvalTools = ['Bash', 'Write', 'DeferExecuteTool', 'Edit'];
let approvalToolIndex = 0;
const update = (value) => write({ method: 'session/update', params: { sessionId: session, update: value } });
const systemCandidate = {
  reply: '已提交合成系统',
  project: {
    title: '合成系统', body: '<main id="list">列表</main>', css: 'main {}', script: 'void 0;',
    seedJson: '{}', stateJson: '{}', mockPagesJson: '[]',
    controls: [{ id: 'list', label: '列表' }], acceptance: [{ operation: '打开列表', result: '显示列表' }],
  },
  planDraft: { features: [] }, previewTargets: { requirement: 'list' },
};
function systemText() {
  const { reply, project, planDraft, previewTargets } = systemCandidate;
  return JSON.stringify({ reply, project, planDraftJson: JSON.stringify(planDraft), previewTargetsJson: JSON.stringify(previewTargets) });
}

function requestProbePermission() {
  write({ id: 'probe-permission', method: 'session/request_permission', params: {
    sessionId: session,
    toolCall: { toolCallId: 'probe-call-' + probePermissionIndex, rawInput: probePermissions[probePermissionIndex],
      _meta: { 'codebuddy.ai/toolName': 'DeferExecuteTool' } },
    options: [{ optionId: 'always', name: '始终允许', kind: 'allow_always' },
      { optionId: 'allow', name: '允许一次', kind: 'allow_once' }, { optionId: 'deny', name: '拒绝', kind: 'reject_once' }],
  } });
}

async function readProject({ restricted = false, submitPlan = false, submitSystem = false, submitRequirements = false } = {}) {
  const child = spawn(tools.command, tools.args, {
    env: { ...process.env, ...Object.fromEntries(tools.env.map(({ name, value }) => [name, value])) },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const reader = createInterface({ input: child.stdout });
  const lines = reader[Symbol.asyncIterator]();
  function send(message) { child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n'); }
  try {
    send({ id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'fixture', version: '1' } } });
    await lines.next();
    send({ method: 'notifications/initialized' });
    if (mode === 'coordinate') {
      send({ id: 2, method: 'tools/list', params: {} });
      const names = JSON.parse((await lines.next()).value).result.tools.map(tool => tool.name);
      assert.deepEqual(names.sort(), ['get_current_source', 'get_demo_brief', 'read_attachment']);
      send({ id: 3, method: 'tools/call', params: { name: 'submit_requirements', arguments: { reply: '越权', items: [] } } });
      assert.equal(JSON.parse((await lines.next()).value).result.isError, true);
      return;
    }
    if (submitRequirements) {
      const request = async (id, method, params) => {
        send({ id, method, params });
        return JSON.parse((await lines.next()).value).result;
      };
      const tool = 'submit_requirements';
      const listed = await request(2, 'tools/list', {});
      assert.ok(listed.tools.some(({ name }) => name === tool));
      const read = await request(3, 'tools/call', { name: 'read_attachment', arguments: probeRead });
      const [sourceRef] = JSON.parse(read.content[0].text).sourceRefs;
      const items = Array.from({ length: 11 }, (_, index) => ({
        id: 'r-fixture-' + index, text: '合成需求 ' + index, system: '核对合成数据', demonstration: '打开列表',
        outcome: '显示合成记录', question: '', recommendation: '', scene: null, sourceRef,
      }));
      const submit = (id, rows) => request(id, 'tools/call', {
        name: tool, arguments: { reply: '已整理 11 项补充。', items: rows },
      });
      for (const [index, wrong] of [items.slice(1), [items[1], ...items.slice(1)],
        [{ ...items[0], id: 'r-other' }, ...items.slice(1)]].entries()) {
        const rejected = await submit(4 + index, wrong);
        assert.equal(rejected.isError, true);
        assert.match(rejected.content[0].text, /每个编号恰好一次/);
      }
      if (mode === 'requirements-submit-incomplete') return;
      const accepted = await submit(7, items);
      assert.equal(accepted.isError, undefined);
      return;
    }
    if (submitPlan || submitSystem) {
      const name = submitPlan ? 'submit_operation_plan' : 'submit_demo_system';
      const args = submitPlan ? { reply: '已提交合成方案', draft: { features: [{ id: 'feature' }] } } : systemCandidate;
      send({ id: 2, method: 'tools/list', params: {} });
      if (!JSON.parse((await lines.next()).value).result.tools.some((tool) => tool.name === name)) return null;
      send({ id: 3, method: 'tools/call', params: { name, arguments: args } });
      return JSON.parse((await lines.next()).value).result;
    }
    if (restricted) {
      send({ id: 2, method: 'tools/list', params: {} });
      assert.deepEqual(JSON.parse((await lines.next()).value).result.tools.map(({ name }) => name), ['read_attachment']);
      send({ id: 3, method: 'tools/call', params: { name: 'get_demo_brief', arguments: {} } });
      const refusal = JSON.parse((await lines.next()).value);
      assert.ok(refusal.error || refusal.result?.isError);
      send({ id: 5, method: 'tools/call', params: { name: 'read_attachment', arguments: { ...probeRead, limit: 2 } } });
      assert.equal(JSON.parse((await lines.next()).value).result?.isError, true);
    }
    send({ id: 4, method: 'tools/call', params: { name: 'read_attachment', arguments: probeRead } });
    const { value } = await lines.next();
    return JSON.parse(value).result;
  } finally {
    child.stdin.end();
    reader.close();
  }
}

function finish() {
  update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '{"reply":"合成项目' } });
  update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '说明","project":null}' } });
  reply(promptId, { stopReason: 'end_turn' });
}

function requestToolApproval() {
  write({ id: 'auto-permission', method: 'session/request_permission', params: {
    sessionId: session, toolCall: { toolCallId: 'auto-call-' + approvalToolIndex,
      _meta: { 'codebuddy.ai/toolName': approvalTools[approvalToolIndex] } },
    options: [{ optionId: 'always', name: '始终允许', kind: 'allow_always' },
      ...(approvalToolIndex === 3 ? [] : [{ optionId: 'allow', name: '允许一次', kind: 'allow_once' }])],
  } });
}

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params, result } = JSON.parse(line);
  if (id === 'auto-permission') {
    const expected = mode === 'deny-escalation' || approvalToolIndex === 3
      ? { outcome: 'cancelled' } : { outcome: 'selected', optionId: 'allow' };
    assert.deepEqual(result?.outcome, expected);
    if (++approvalToolIndex === approvalTools.length) finish();
    else requestToolApproval();
    continue;
  }
  if (id === 'probe-permission') {
    const expected = probePermissionIndex === 2 ? { outcome: 'selected', optionId: 'allow' } : { outcome: 'cancelled' };
    assert.deepEqual(result?.outcome, expected);
    probePermissionIndex++;
    if (probePermissionIndex < probePermissions.length) requestProbePermission();
    else {
      const output = await readProject({ restricted: true });
      assert.ok(!output?.isError && output?.content?.[0]?.text);
      finish();
    }
    continue;
  }
  if (id === 'permission' && pendingPermission) {
    pendingPermission = false;
    if (result?.outcome?.optionId === 'allow') finish();
    continue;
  }
  switch (method) {
    case 'initialize':
      reply(id, { protocolVersion: 1, agentInfo: { name: 'fixture', version: '1' }, agentCapabilities: { loadSession: true }, authMethods: [] });
      break;
    case 'session/load':
      if (mode === 'resume' && await readFile(join(params.cwd, 'fixture-session'), 'utf8').catch(() => '') === params.sessionId) {
        session = params.sessionId;
        reply(id, {});
      } else fail(id, -32602);
      break;
    case 'session/new':
      if (mode === 'slow-session') await delay(10_400);
      session = '合成会话';
      tools = params.mcpServers[0];
      if (mode === 'coordinate') session = tools.args.includes('--acp-read') ? 'primary' : 'child';
      if (mode === 'resume') await writeFile(join(params.cwd, 'fixture-session'), session);
      reply(id, { sessionId: session });
      break;
    case 'session/prompt':
      promptId = id;
      if (mode === 'coordinate') {
        const main = session === 'primary';
        if (main) {
          assert.match(params.prompt[0].text, /总控/);
          await readProject();
        } else {
          assert.match(params.prompt[0].text, /专业助手/);
          assert.ok(tools.args.includes('scoped'));
        }
        const result = main ? { reply: '整理合成清单', action: 'requirements' }
          : { reply: '已整理清单', items: [{ id: null, text: '合成记录查询', system: '查询', demonstration: '查看记录',
            outcome: '显示清单', question: '', recommendation: '', sourceRef: null, scene: null }] };
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify(result) } });
        reply(id, { stopReason: 'end_turn' });
        break;
      }
      if (mode.startsWith('requirements-submit-')) {
        await readProject({ submitRequirements: true });
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '工作台将核对本轮结果。' } });
        reply(id, { stopReason: mode === 'requirements-submit-cancelled' ? 'cancelled' : 'end_turn' });
        break;
      }
      if (mode.startsWith('system-submit-')) {
        const submitted = await readProject({ submitSystem: true });
        const text = submitted?.isError ? systemText() : submitted?.content?.[0]?.text ?? '缺少系统提交工具。';
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
        reply(id, { stopReason: mode === 'system-submit-cancelled' ? 'cancelled' : 'end_turn' });
        break;
      }
      if (mode === 'system-message-boundaries' || mode.startsWith('requirements-message-')) {
        const delivery = mode === 'system-message-boundaries' ? systemText() : JSON.stringify({ reply: '已更新需求。', items: [] });
        if (mode.startsWith('requirements-message-')) {
          update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '{"reply":"尚未验证的进度。",' } });
        }
        for (const [messageId, text] of [['progress', '正在处理 {"reply": 示例'], ['final', delivery.slice(0, 12)],
          ['notice', '额外通知。'], ['final', delivery.slice(12)]]) {
          update({ sessionUpdate: 'agent_message_chunk', messageId, content: { type: 'text', text } });
        }
        if (mode === 'requirements-message-ambiguous') {
          update({ sessionUpdate: 'agent_message_chunk', messageId: 'another', content: {
            type: 'text', text: JSON.stringify({ reply: '另一个交付。', items: [] }),
          } });
        }
        reply(id, { stopReason: 'end_turn' });
        break;
      }
      if (mode.startsWith('plan-submit-')) {
        const submitted = await readProject({ submitPlan: true });
        assert.equal(submitted?.isError, undefined);
        assert.ok(submitted?.content?.[0]?.text);
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '操作方案已提交。' } });
        reply(id, { stopReason: mode === 'plan-submit-cancelled' ? 'cancelled' : 'end_turn' });
        break;
      }
      if (mode.startsWith('plan-envelope-')) {
        const plan = JSON.stringify({ reply: '合成方案已生成', draftJson: JSON.stringify({ features: [] }) });
        const wrapped = mode === 'plan-envelope-fenced' ? '```json\n' + plan + '\n```' : plan;
        const rest = mode === 'plan-envelope-trailing' ? '\n合成说明' :
          mode === 'plan-envelope-ambiguous' ? '\n' + plan : '';
        const progress = mode === 'plan-envelope-adjacent' ? '已核对需要调整的步骤。' : '已核对需要调整的步骤。\n';
        for (const text of ['正在读取当前方案。', progress, wrapped.slice(0, 12), wrapped.slice(12) + rest]) {
          update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
        }
        reply(promptId, { stopReason: 'end_turn' });
        break;
      }
      if (mode.startsWith('tool-count-')) {
        const count = Number(mode.slice('tool-count-'.length));
        for (let index = 0; index < count; index++) {
          update({ sessionUpdate: 'tool_call', toolCallId: 'fixture-tool-' + index,
            title: '合成工具', kind: 'edit', status: 'completed' });
        }
        finish();
        break;
      }
      if (mode === 'skip-tool-approval' || mode === 'deny-escalation') {
        requestToolApproval();
        break;
      }
      if (mode === 'workbuddy-probe-permission') {
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: "I'll call the read_attachment tool with the specified parameters." } });
        requestProbePermission();
        break;
      }
      if (mode === 'permission') {
        pendingPermission = true;
        write({ id: 'permission', method: 'session/request_permission', params: { sessionId: session, toolCall: { toolCallId: 'fixture-call', title: '合成操作' },
          options: [{ optionId: 'allow', name: '允许', kind: 'allow_once' }, { optionId: 'deny', name: '拒绝', kind: 'reject_once' }] } });
        break;
      }
      if (mode === 'tools') {
        const output = await readProject();
        if (output?.isError || !output?.content?.[0]?.text) process.exit(4);
      }
      if (mode !== 'wait') finish();
      break;
    case 'session/cancel':
      reply(promptId, { stopReason: 'cancelled' });
      break;
  }
}
