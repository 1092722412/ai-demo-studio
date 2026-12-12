import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { createCodexAppServerAdapter } from '../dist-server/ai/codex-app-server.js';
import { AiTaskError } from '../dist-server/ai/contracts.js';
import { createStudio } from '../server/studio.mjs';
import { injectHttp } from '../test-support/http-inject.mjs';

test('AI 输入记录对应实际请求，重启后复用同线程的技能并随项目删除', async (t) => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'studio-ai-input-'));
  t.after(() => rm(dataRoot, { recursive: true, force: true }));
  const root = fileURLToPath(new URL('..', import.meta.url));
  const fixture = fileURLToPath(new URL('../test-support/fake-codex-app-server.mjs', import.meta.url));
  const skill = await readFile(join(root, '.agents/skills/bid-demo-system/SKILL.md'), 'utf8');
  const digest = createHash('sha256').update(skill).digest('hex');
  const trace = join(dataRoot, 'trace.jsonl');
  const open = () => createStudio({ dataRoot, adapter: createCodexAppServerAdapter({
    projectRoot: root, systemRoot: root,
    buildLaunch: (context) => ({ command: process.execPath, args: [fixture, context] }),
    spawnProcess: (command, args, options) => spawn(command, args, {
      ...options, env: { ...options.env, FAKE_CODEX_SKILL: skill, FAKE_CODEX_TRACE: trace },
    }),
  }) });
  const post = (studio, url, payload) => injectHttp(studio.app, { method: 'POST', url, payload });
  async function send(studio, projectId, payload) {
    const response = await post(studio, `/api/v1/projects/${projectId}/messages`, payload);
    assert.equal(response.statusCode, 202, response.body);
    const accepted = response.json().data;
    await studio.tasks.wait(accepted.taskId);
    await waitFor(() => studio.repository.getTask(accepted.taskId)?.state === 'succeeded');
    return accepted;
  }
  async function record(studio, projectId, taskId) {
    const response = await injectHttp(studio.app, { method: 'GET', url: `/api/v1/tasks/${taskId}/ai-input?projectId=${projectId}` });
    assert.equal(response.statusCode, 200, response.body);
    return response.json().data.turns[0];
  }
  let first, projectId, initial;
  const firstStudio = await open();
  try {
    projectId = (await post(firstStudio, '/api/v1/projects', { title: '输入记录合成项目', brief: '初始需求' })).json().data.id;
    const payload = { requestId: 'first', purpose: 'discuss', text: '核对第一轮内容。' };
    first = await send(firstStudio, projectId, payload);
    initial = await record(firstStudio, projectId, first.taskId);
    assert.equal(initial.userMessage, payload.text);
    assert.equal(initial.acknowledged, true);
    assert.deepEqual(initial.tools.map(({ name }) => name), ['load_bid_demo_system_skill', 'get_demo_brief']);
    assert.equal(initial.tools[0].text, skill);
  } finally { await firstStudio.close(); }

  const resumed = await open();
  try {
    const thread = resumed.repository.getConversation(first.conversationId).nativeSessionRef;
    assert.equal(resumed.repository.priorAiSkill(projectId, first.conversationId, thread, '0'.repeat(64)), null);
    assert.equal(resumed.repository.priorAiSkill(projectId, first.conversationId, 'different-thread', digest), null);
    const payload = { requestId: 'second', conversationId: first.conversationId, purpose: 'discuss', text: '核对第二轮内容。' };
    const second = await send(resumed, projectId, payload);
    const actual = await record(resumed, projectId, second.taskId);
    assert.equal(actual.userMessage, payload.text);
    assert.deepEqual(actual.reusedFrom, { taskId: first.taskId, turnKey: initial.turnKey });
    assert.deepEqual(actual.tools.map(({ name }) => name), ['get_demo_brief']);
    assert.equal((await record(resumed, projectId, first.taskId)).tools[0].text, skill);
    const rpc = (await readFile(trace, 'utf8')).trim().split('\n').map(JSON.parse)
      .filter(({ method }) => method === 'turn/start').at(-1).params;
    assert.equal(actual.prompt, rpc.input[0].text);
    assert.deepEqual(actual.outputSchema, rpc.outputSchema);
    const deleted = await resumed.app.inject({ method: 'DELETE', url: `/api/v1/projects/${projectId}`,
      headers: { host: '127.0.0.1:17860', origin: 'http://127.0.0.1:17860' } });
    assert.equal(deleted.statusCode, 204, deleted.body);
    assert.deepEqual(resumed.repository.listAiInput(first.taskId), []);
  } finally { await resumed.close(); }
});

test('启动迁移旧项目目录，保留成果及项目编号并跳过已占用的标题', async (t) => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'studio-project-directory-'));
  t.after(() => rm(dataRoot, { recursive: true, force: true }));
  const title = '巡检工具';
  const projects = join(dataRoot, 'projects');
  const storage = join(dataRoot, 'studio.sqlite');
  let id;
  const initial = await createStudio({ dataRoot });
  try {
    const result = await injectHttp(initial.app, { method: 'POST', url: '/api/v1/projects', payload: { title, brief: '合成迁移项目', connectionId: null } });
    id = result.json().data.id;
    const relativePath = 'media/video.mp4';
    await writeFile(initial.repository.getNewArtifactPath(id, relativePath), '合成媒体');
    initial.repository.registerArtifact({ id: 'a-media', projectId: id, kind: 'video', relativePath,
      mime: 'video/mp4', state: 'available', bytes: 0, createdAt: new Date().toISOString() });
    await rename(initial.repository.getProjectRoot(id), join(projects, id));
    await mkdir(join(projects, title));
    await writeFile(join(projects, title, 'other.txt'), '其他目录');
  } finally {
    await initial.close();
  }
  const legacy = new DatabaseSync(storage);
  legacy.exec('DROP TABLE project_directory');
  legacy.close();

  for (let restart = 0; restart < 2; restart++) {
    const studio = await createStudio({ dataRoot });
    try {
      assert.equal(studio.repository.getProjectRoot(id), join(projects, title + ' (2)'));
      assert.deepEqual((await readdir(projects)).sort(), [title, title + ' (2)'].sort());
      assert.equal(await readFile(join(projects, title, 'other.txt'), 'utf8'), '其他目录');
      const content = await injectHttp(studio.app, { method: 'GET', url: '/api/v1/artifacts/a-media/content?projectId=' + id });
      assert.equal(content.statusCode, 200);
      assert.equal(content.body, '合成媒体');
    } finally { await studio.close(); }
    if (restart === 0) {
      // 模拟目录已改名，但进程还没将迁移标记更新为完成。
      const database = new DatabaseSync(storage);
      database.prepare('UPDATE project_directory SET legacy_pending = 1 WHERE project_id = ?').run(id);
      database.close();
    }
  }
});

test('运行中的工作台始终服务启动时的前端版本', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'demo-studio-frontend-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const frontendDirectory = join(root, 'frontend');
  const assets = join(frontendDirectory, 'assets');
  await mkdir(frontendDirectory);
  await mkdir(assets);
  const index = join(frontendDirectory, 'index.html');
  const samples = join(frontendDirectory, 'voice-samples');
  await mkdir(samples);
  const filename = 'zh-CN-XiaoxiaoNeural.mp3';
  const sample = Buffer.from('ID3-sample');
  await writeFile(join(samples, filename), sample);
  await writeFile(join(samples, 'unrelated.mp3'), sample);
  const page = (name) => '<script type="module" src="/assets/' + name + '.js"></script>';
  await writeFile(index, page('before'));
  await writeFile(join(assets, 'before.js'), 'console.log("before")');
  const studio = await createStudio({ dataRoot: join(root, 'data'), frontendDirectory });
  try {
    const get = (url) => injectHttp(studio.app, { method: 'GET', url });
    assert.equal((await get('/')).body, page('before'));
    const audio = await get('/voice-samples/' + filename);
    assert.equal(audio.statusCode, 200);
    assert.equal(audio.headers['content-type'], 'audio/mpeg');
    assert.deepEqual(audio.rawPayload, sample);
    assert.equal((await get('/voice-samples/unrelated.mp3')).statusCode, 404);
    await rm(join(samples, filename));
    await writeFile(index, page('after'));
    await writeFile(join(assets, 'after.js'), 'console.log("after")');
    await rm(join(assets, 'before.js'));
    assert.equal((await get('/')).body, page('before'));
    assert.equal((await get('/assets/before.js')).body, 'console.log("before")');
    assert.deepEqual((await get('/voice-samples/' + filename)).rawPayload, sample);
    assert.equal((await get('/assets/after.js')).statusCode, 404);
  } finally {
    await studio.close();
  }
});

test('工作台入口使用 SQLite 与新 API，不注册旧 /api/jobs 路由', async () => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'demo-studio-entry-'));
  const adapter = {
    probe: async () => ({ available: true, capabilities: { purposes: ['discuss'] }, detail: 'fake' }),
    execute: async () => ({ reply: '需求已收到。', nativeSessionRef: 'native-entry', delivery: null }),
  };
  const studio = await createStudio({ dataRoot, adapter });
  try {
    const projectResponse = await injectHttp(studio.app, { method: 'POST', url: '/api/v1/projects', payload: {
      title: '入口项目', brief: '需要讨论的合成需求。',
    } });
    assert.equal(projectResponse.statusCode, 201);
    const project = projectResponse.json().data;
    const oldRoute = await injectHttp(studio.app, { method: 'GET', url: '/api/jobs' });
    assert.equal(oldRoute.statusCode, 404);

    const messageResponse = await injectHttp(studio.app, { method: 'POST', url: `/api/v1/projects/${project.id}/messages`, payload: {
      requestId: 'entry-request', purpose: 'discuss', text: '请整理要确认的问题。',
    } });
    assert.equal(messageResponse.statusCode, 202);
    const { taskId } = messageResponse.json().data;
    await studio.tasks.wait(taskId);
    await waitFor(() => studio.repository.getTask(taskId)?.state === 'succeeded');
    const messages = studio.repository.listMessages(messageResponse.json().data.conversationId);
    assert.equal(messages.at(-1).text, '需求已收到。');
    assert.equal(studio.repository.getProject(project.id).stage, 'requirements');
  } finally {
    await studio.close();
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('讨论超时后从同一个工作台对话发消息，创建新 Codex 线程并继续使用已保存的消息', async (t) => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'demo-studio-timeout-'));
  const root = fileURLToPath(new URL('..', import.meta.url));
  const fixture = fileURLToPath(new URL('../test-support/fake-codex-app-server.mjs', import.meta.url));
  const skill = await readFile(join(root, '.agents/skills/bid-demo-system/SKILL.md'), 'utf8');
  const trace = join(dataRoot, 'trace.jsonl');
  const codex = createCodexAppServerAdapter({
    projectRoot: root,
    systemRoot: root,
    buildLaunch: (context) => ({ command: process.execPath, args: [fixture, context] }),
    spawnProcess: (command, args, options) => spawn(command, args, {
      ...options, env: { ...options.env, FAKE_CODEX_SKILL: skill, FAKE_CODEX_TRACE: trace },
    }),
  });
  const adapter = {
    ...codex,
    async execute(input, runtime) {
      const result = await codex.execute(input, runtime);
      if (input.context.messages.length === 1) throw new AiTaskError('TIMEOUT', '合成讨论超时。', true);
      return result;
    },
  };
  const studio = await createStudio({ dataRoot, adapter });
  t.after(async () => { await studio.close(); await rm(dataRoot, { recursive: true, force: true }); });
  const { id } = (await injectHttp(studio.app, {
    method: 'POST', url: '/api/v1/projects', payload: { title: '合成项目', brief: '验证讨论恢复。' },
  })).json().data;
  const post = async (payload) => {
    const response = await injectHttp(studio.app, { method: 'POST', url: `/api/v1/projects/${id}/messages`,
      payload: { purpose: 'discuss', ...payload } });
    assert.equal(response.statusCode, 202, response.body);
    return response.json().data;
  };
  const first = await post({ requestId: 'first', text: '整理列表需求。' });
  await waitFor(() => studio.repository.getTask(first.taskId)?.error?.code === 'TIMEOUT');
  const previous = studio.repository.getConversation(first.conversationId, id).nativeSessionRef;
  assert.ok(previous);

  const retry = await post({ requestId: 'second', text: '继续整理。', conversationId: first.conversationId });
  await waitFor(() => studio.repository.getTask(retry.taskId)?.state === 'succeeded');
  assert.equal(retry.conversationId, first.conversationId);
  assert.notEqual(studio.repository.getConversation(retry.conversationId, id).nativeSessionRef, previous);
  const messages = studio.repository.listMessages(retry.conversationId);
  assert.deepEqual(messages.map(({ text }) => text), ['整理列表需求。', '继续整理。', '已完成讨论。']);
  const events = (await readFile(trace, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(events.filter(({ event }) => event === 'context').at(-1).messages,
    [{ role: 'user', text: '整理列表需求。' }, { role: 'user', text: '继续整理。' }]);
});

async function waitFor(predicate) {
  const end = Date.now() + 1_000;
  while (Date.now() < end) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(predicate(), true);
}
