import { randomUUID } from 'node:crypto';
import { scopePlanIssues, sourceRequirementIds } from './scope.js';
import { lstatSync, renameSync } from 'node:fs';
import { readFile, rm, stat, writeFile } from 'node:fs/promises';
import { strFromU8 } from 'fflate';
import { openSourceArchive, sourceArchiveLimit } from './artifacts.js';
import { checkCaptureManifest, currentPlan, currentProfile, planObject, PlanError, validatePlan } from './plans.js';
import { checkSpeech, MediaProbeError, prepareSpeech, probeCapture } from './recording-media.js';
import { recordingResults, type Audio, type RecordingPlan } from './recording-results.js';
import { compileInputs, type Preparation } from './scripts.js';
import type { EffectiveProfile } from './settings.js';
import { acquireRecordingHostname, recordingAddressScope, savedRecordingHostname } from './recording-address.js';
import { recordingBrowserScope, resolveRecordingBrowser, savedRecordingBrowser,
  type RecordingBrowser, type ResolveRecordingBrowser } from './recording-browser.js';
import { SpeechRenderError } from './speech.js';
import type { ArtifactRecord, StudioRepository, TaskRecord } from './store/repository.js';
import { isDeepStrictEqual } from 'node:util';
import { desktopSpawnSpec, desktopWorkerAlive, runDesktopWorker, type WorkerTimings } from './workers.js';

export type RecordingTarget = { url: string; workerPort: number; framePath: string | null; data?: { statePath: string; seedPath: string };
  observer?: { worker: string; browser: string }; close?: () => void | Promise<void>; takeFailedRequests?: () => string[] };
export type ResolveTarget = (projectId: string, sourceId: string, hostname?: string) => Promise<RecordingTarget>;
export type RecordingOptions = {
  resolveTarget?: ResolveTarget;
  resolveRehearsalTarget?: (projectId: string, sourceId: string, strategy: Preparation['strategy']) => Promise<RecordingTarget>;
  checkScriptInBrowser?: typeof import('../server/script-browser-check.mjs').checkScriptInBrowser;
  acquireHostname?: typeof acquireRecordingHostname;
  spawnSpec?: typeof desktopSpawnSpec;
  resolveBrowser?: ResolveRecordingBrowser;
  prepareSpeech?: typeof prepareSpeech;
  probeCapture?: typeof probeCapture;
  timings?: WorkerTimings;
  workerAlive?: (pid: number, taskId: string) => boolean | Promise<boolean>;
};
type RecordRequest = { requestId: string; planToken: string; scriptArtifactId: string };
type RecordInput = ReturnType<typeof compileInputs> & {
  scriptArtifactId: string; rawArtifactId: string; captureArtifactId: string; hostname?: string;
  recordingBrowser: RecordingBrowser & { executablePath: string };
};
export type RehearsalResult = { ok: true } | { ok: false; code: string; message: string; stepId?: string; checks?: unknown };
type RecordState = 'succeeded' | 'failed' | 'cancelled' | 'interrupted';
type Output = { artifact: ArtifactRecord; path: string; partialPath: string };
const activeStates = new Set(['queued', 'running', 'waiting_input', 'cancelling']);
const outputInvalid = () => new PlanError('OUTPUT_INVALID', '无法发布录制交接成果，请检查存储与采集结果。');
const busy = () => new PlanError('RESOURCE_BUSY', '当前桌面已被执行任务占用或正在等待上次任务收尾，请稍后重试。', 409);
const stalePlan = () => new PlanError('PLAN_STALE', '当前方案或源码已变更，请保存方案并重新生成脚本。', 409, 'planToken');
const staleScript = () => new PlanError('SCRIPT_STALE', '脚本与当前方案或源码不匹配，请重新生成脚本。', 409, 'scriptArtifactId');
const now = () => new Date().toISOString();

function inputBudget(step: RecordingPlan['steps'][number], moveMs: number, preClickMs: number) {
  return step.actions.reduce((total, action) => total + moveMs + preClickMs + 3000 +
    (action.text?.length ?? 0) * 800 + (action.op === 'refresh' ? step.timeoutMs : 0), 25_000 + step.timeoutMs);
}

function requestBody(body: unknown): RecordRequest {
  const fields = planObject(body);
  const valid = (value: unknown) => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
  if (!fields || Object.keys(fields).length !== 3 || !valid(fields.requestId) ||
      !valid(fields.planToken) || !valid(fields.scriptArtifactId)) {
    throw new PlanError('VALIDATION_FAILED', '录制请求需要有效的 requestId、planToken 和 scriptArtifactId。');
  }
  return fields as RecordRequest;
}

async function readArchive(repository: StudioRepository, projectId: string, id: string, kind: 'source' | 'script', error: () => PlanError) {
  try {
    const file = repository.getArtifactPath(projectId, id);
    if (!file || file.artifact.kind !== kind || file.artifact.state !== 'available') throw error();
    const info = await stat(file.path);
    if (!info.isFile() || !info.size || info.size !== file.artifact.bytes || info.size > sourceArchiveLimit) throw error();
    const bytes = await readFile(file.path);
    if (bytes.byteLength !== info.size) throw error();
    return { artifact: file.artifact, bytes };
  } catch { throw error(); }
}

function checkScript(bytes: Uint8Array, input: ReturnType<typeof compileInputs>) {
  try {
    const { files } = openSourceArchive(bytes, new Map([['manifest.json', 128_000], ['plan.json', 2_000_000], ['preparation.json', 512_000]]));
    const read = (name: string) => JSON.parse(strFromU8(files[name]!));
    const plan = read('plan.json');
    if (!isDeepStrictEqual(read('manifest.json'), input.manifest) || !isDeepStrictEqual(read('preparation.json'), input.preparation) ||
        !planObject(plan) || validatePlan(plan).length || !isDeepStrictEqual({ ...plan, profile: input.plan.profile }, input.plan)) {
      throw staleScript();
    }
  } catch { throw staleScript(); }
}

function recordOutput(repository: StudioRepository, task: TaskRecord, id: string, kind: 'capture' | 'media'): Output {
  const relativePath = kind === 'capture' ? 'capture/' + id + '.mp4' : 'media/' + id + '.json';
  const path = repository.getNewArtifactPath(task.projectId, relativePath);
  return { path, partialPath: path + '.partial', artifact: { id, relativePath, kind, taskId: task.id, projectId: task.projectId,
    mime: kind === 'capture' ? 'video/mp4' : 'application/json', bytes: 0, state: 'pending',
    metadata: kind === 'capture' ? {} : { subtype: 'capture_manifest' }, createdAt: task.createdAt } };
}

function fileSize(path: string): number {
  const info = lstatSync(path, { throwIfNoEntry: false });
  return info?.isFile() ? info.size : 0;
}

export function createRecordingService(repository: StudioRepository, resolveTarget: ResolveTarget, options: RecordingOptions = {},
  media?: { enqueueCapture(tx: StudioRepository, projectId: string, captureArtifactId: string): string; dispatch(taskId: string): void }) {
  const jobs = new Map<string, { controller: AbortController; done: Promise<void> }>();
  const rehearsalShutdown = new AbortController();
  const rehearsals = new Set<Promise<RehearsalResult>>();
  let desktopOwner: string | undefined;
  let closing = false;
  let recoveryTimer: ReturnType<typeof setTimeout> | undefined;

  function terminal(tx: StudioRepository, task: TaskRecord, state: RecordState, output: Record<string, unknown>,
    enqueueRender?: () => string | undefined) {
    const endedAt = now();
    const project = tx.getProject(task.projectId)!;
    tx.updateProject({ ...project, stage: state === 'succeeded' ? 'media' : 'plan', updatedAt: endedAt });
    const finished = { ...task, state, phase: state === 'succeeded' ? 'complete' : state, endedAt, runtime: null,
      ...(state === 'succeeded' ? { result: output } : { error: output }) };
    tx.saveTask(finished);
    const renderTaskId = enqueueRender?.();
    if (renderTaskId) {
      output = { ...output, renderTaskId };
      tx.saveTask({ ...finished, result: output });
    }
    tx.appendEvent({ taskId: task.id, type: 'task.' + state, payload: output, createdAt: endedAt });
    return renderTaskId;
  }

  function phase(taskId: string, name: string, label: string, stage?: string) {
    repository.transaction((tx) => {
      const task = tx.getTask(taskId)!;
      if (task.state !== 'running' || task.phase === name) return;
      if (stage) tx.updateProject({ ...tx.getProject(task.projectId)!, stage, updatedAt: now() });
      tx.saveTask({ ...task, phase: name });
      tx.appendEvent({ taskId, type: 'task.phase', payload: { phase: name, label }, createdAt: now() });
    });
  }

  function base(task: TaskRecord, input: RecordInput, rawId?: string) {
    return { kind: 'capture', projectId: task.projectId, taskId: task.id, scriptArtifactId: input.scriptArtifactId,
      sourceArtifactId: input.manifest.sourceArtifactId, plan: input.plan, ...(rawId ? { rawArtifactId: rawId } : {}) };
  }

  function finalize(tx: StudioRepository, output: Output, available: boolean) {
    const state = available ? 'available' : 'partial';
    const size = fileSize(output.partialPath);
    if (available && !size) throw outputInvalid();
    if (available) renameSync(output.partialPath, output.path);
    const artifact = tx.finalizeArtifact(output.artifact.id, size ? state : 'missing', size,
      size && !available ? output.artifact.relativePath + '.partial' : undefined);
    tx.appendEvent({ taskId: artifact.taskId!, type: 'artifact.created',
      payload: { artifactId: artifact.id, kind: artifact.kind, state: artifact.state }, createdAt: now() });
  }

  async function endIncomplete(task: TaskRecord, state: Exclude<RecordState, 'succeeded'>, error: PlanError, audio: Audio[] = []) {
    const input = task.input as RecordInput;
    const raw = recordOutput(repository, task, input.rawArtifactId, 'capture');
    const manifest = recordOutput(repository, task, input.captureArtifactId, 'media');
    for (const output of [raw, manifest]) {
      if (!fileSize(output.partialPath) && fileSize(output.path)) renameSync(output.path, output.partialPath);
    }
    const document = { ...base(task, input, fileSize(raw.partialPath) ? raw.artifact.id : undefined), complete: false,
      ...(audio.length ? { audio } : {}) };
    if (!checkCaptureManifest(document)) throw outputInvalid();
    const temporary = manifest.partialPath + '.' + randomUUID() + '.tmp';
    try {
      await writeFile(temporary, JSON.stringify(document), { flag: 'wx' });
      renameSync(temporary, manifest.partialPath);
    } finally {
      await rm(temporary, { force: true });
    }
    repository.transaction((tx) => {
      finalize(tx, raw, false);
      finalize(tx, manifest, false);
      const field = input.plan && (input.plan as unknown as RecordingPlan).steps?.findIndex(({ id }) => id === error.field);
      const latestEvents = tx.listEvents(task.id, Math.max(0, tx.getLastEventSeq(task.id) - 1000), 1000).reverse();
      const lastStep = latestEvents.find(({ type }) => type === 'step.finished');
      const failedStep = latestEvents.find(({ type }) => type === 'step.failed');
      const observed = planObject(error.cause)?.checks ?? planObject(failedStep?.payload)?.checks;
      const primitive = (value: unknown) => value === null || ['number', 'string', 'boolean'].includes(typeof value);
      const checks = Array.isArray(observed) ? observed.flatMap((entry) => {
        const check = planObject(entry);
        return check?.passed === false && typeof check.target === 'string' && primitive(check.expected) && primitive(check.actual)
          ? [{ target: check.target, expected: check.expected, actual: check.actual }] : [];
      }) : [];
      terminal(tx, tx.getTask(task.id)!, state, { code: error.code, message: error.message,
        field: typeof field === 'number' && field >= 0 ? '/steps/' + field : error.field,
        retryable: false, captureArtifactId: manifest.artifact.id,
        ...(checks.length ? { checks } : {}),
        ...(lastStep ? { lastCompletedStepId: planObject(lastStep.payload)?.stepId } : {}),
        ...(fileSize(raw.partialPath) ? { rawArtifactId: raw.artifact.id } : {}) });
    });
  }

  async function prepareAudio(task: TaskRecord, plan: RecordingPlan, speech: EffectiveProfile['tts'], signal: AbortSignal, audio: Audio[]) {
    for (const line of plan.narration) {
      signal.throwIfAborted();
      const id = 'a-' + randomUUID();
      const relativePath = 'media/' + id + '.mp3';
      const path = repository.getNewArtifactPath(task.projectId, relativePath);
      const temporary = path + '.partial';
      let published = false;
      try {
        const clip = await (options.prepareSpeech ?? prepareSpeech)({ text: line.text, outputPath: temporary, speech, signal });
        signal.throwIfAborted();
        checkSpeech(clip);
        const bytes = fileSize(temporary);
        if (!bytes) throw outputInvalid();
        renameSync(temporary, path);
        repository.transaction((tx) => {
          tx.registerArtifact({ id, taskId: task.id, projectId: task.projectId, relativePath, kind: 'media', mime: 'audio/mpeg',
            bytes, state: 'available', createdAt: now(), metadata: { subtype: 'recording_speech', narrationId: line.id } });
          tx.appendEvent({ taskId: task.id, type: 'artifact.created', payload: { artifactId: id, kind: 'media' }, createdAt: now() });
        });
        published = true;
        audio.push({ narrationId: line.id, artifactId: id, ...clip });
      } catch (error) {
        const message = error instanceof SpeechRenderError || error instanceof MediaProbeError
          ? error.message : '录前音频或字幕校验失败，请检查音频输出与字幕时间。';
        throw new PlanError('RENDER_FAILED', message);
      } finally {
        if (!published) await Promise.allSettled([temporary, path].map((file) => rm(file, { force: true })));
      }
    }
  }

  async function run(task: TaskRecord, input: RecordInput, raw: Output, manifest: Output, speech: EffectiveProfile['tts'], signal: AbortSignal) {
    const plan = input.plan as unknown as RecordingPlan;
    const audio: Audio[] = [];
    const results = recordingResults(plan, audio);
    let workerState: 'failed' | 'interrupted' | 'cancelled' | undefined;
    let renderTaskId: string | undefined;
    let releaseTarget: RecordingTarget['close'];
    let releaseHostname: (() => Promise<void>) | undefined;
    async function releaseRecordingAddress() {
      try { await releaseTarget?.(); }
      finally {
        releaseTarget = undefined;
        const release = releaseHostname;
        releaseHostname = undefined;
        await release?.();
      }
    }
    try {
      await prepareAudio(task, plan, speech, signal, audio);
      signal.throwIfAborted();
      if (desktopOwner || hasOrphans()) throw busy();
      desktopOwner = task.id;
      phase(task.id, 'desktop_preparation', '正在检查录制环境');
      const spec = (options.spawnSpec ?? desktopSpawnSpec)();
      const { close, ...target } = await (options.resolveTarget ?? resolveTarget)(task.projectId, input.manifest.sourceArtifactId, input.hostname);
      releaseTarget = close;
      signal.throwIfAborted();
      if (input.hostname) {
        phase(task.id, 'recording_address', '正在启用本次录制域名，如 Windows 提示请确认');
        releaseHostname = await (options.acquireHostname ?? acquireRecordingHostname)(input.hostname, signal, Number(new URL(target.url).port || 80));
        signal.throwIfAborted();
      }
      let lastCheckpoint = 0;
      let desktopReady = false;
      const worker = await runDesktopWorker({ taskId: task.id, signal, spec, timings: options.timings,
        payload: { manifest: input.manifest, plan: input.plan, effectiveProfile: input.plan.profile,
          preparation: input.preparation, target, audio, capturePath: raw.partialPath, recordingBrowser: input.recordingBrowser },
        stepBudget(stepId) {
          const step = plan.steps.find(({ id }) => id === stepId);
          if (!step) return 25_000;
          const profile = input.plan.profile as ReturnType<typeof currentProfile>;
          const lines = new Set(plan.narration.filter((line) => line.stepId === stepId).map(({ id }) => id));
          const speechMs = audio.filter((clip) => lines.has(clip.narrationId)).reduce((sum, clip) => sum + clip.durationMs, 0);
          return inputBudget(step, profile.moveMs, profile.preClickMs) + step.holdMs + speechMs;
        },
        onSpawn(pid) {
          const createdAt = now();
          repository.saveTask({ ...repository.getTask(task.id)!, runtime: { pid, role: 'desktop', createdAt } });
        },
        onHeartbeat() {
          if (Date.now() - lastCheckpoint < 2000) return;
          lastCheckpoint = Date.now();
          const latest = repository.getTask(task.id)!;
          repository.saveTask({ ...latest, runtime: { ...planObject(latest.runtime), lastHeartbeat: now() } });
        },
        onEvent(event) {
          results.accept(event);
          if (event.type === 'ready') {
            desktopReady = true;
            phase(task.id, 'desktop_ready', '桌面已就绪，正在准备首帧', 'recording');
          }
          if (event.type === 'capture.started') phase(task.id, 'capture', '正在采集桌面');
          if (event.type === 'step.started') phase(task.id, 'step:' + String(event.payload.stepId), '正在执行步骤 ' + String(event.payload.stepId));
          if (event.type === 'step.finished') {
            phase(task.id, 'finished:' + String(event.payload.stepId), '已完成步骤 ' + String(event.payload.stepId));
          }
          repository.appendEvent({ taskId: task.id, type: event.type, payload: event.payload, createdAt: now() });
        },
      });
      await releaseRecordingAddress();
      if (worker.state !== 'finished') {
        workerState = worker.state;
        if (input.hostname && !desktopReady &&
            (worker.error?.code === 'FRAME_UNAVAILABLE' || worker.error?.code === 'PAGE_OBSERVATION_TIMEOUT')) {
          throw new PlanError('RECORDING_HOST_UNAVAILABLE',
            '所选浏览器未能通过自定义域名加载录制页面。请检查该域名能否通过 HTTP 直连，以及浏览器是否要求使用 HTTPS。', 422, 'hostname');
        }
        throw worker.error ?? new PlanError('TASK_CANCELLED', '录制已停止。');
      }
      signal.throwIfAborted();
      phase(task.id, 'capture_probe', '正在检查原片并登记成果');
      if (!fileSize(raw.partialPath)) throw outputInvalid();
      const video = await (options.probeCapture ?? probeCapture)(raw.partialPath, signal);
      const document = results.complete(base(task, input, raw.artifact.id), audio, video);
      await writeFile(manifest.partialPath, JSON.stringify(document), { flag: 'wx' });
      signal.throwIfAborted();
      renderTaskId = repository.transaction((tx) => {
        finalize(tx, raw, true);
        finalize(tx, manifest, true);
        const output = { rawArtifactId: raw.artifact.id, captureArtifactId: manifest.artifact.id };
        return terminal(tx, tx.getTask(task.id)!, 'succeeded', output,
          () => media?.enqueueCapture(tx, task.projectId, manifest.artifact.id));
      });
    } catch (error) {
      let reason = error;
      try { await releaseRecordingAddress(); } catch (cleanupError) { reason = cleanupError; }
      const restoreFailed = reason instanceof PlanError && reason.code === 'RECORDING_HOST_RESTORE_FAILED';
      const state = restoreFailed ? 'failed' : workerState === 'interrupted' ? 'interrupted'
        : signal.aborted || workerState === 'cancelled' ? 'cancelled' : 'failed';
      const failure = state === 'cancelled' ? new PlanError('TASK_CANCELLED', '录制已停止。')
        : reason instanceof PlanError ? reason : outputInvalid();
      await endIncomplete(task, state, failure, audio).catch(() => markInterrupted(task, outputInvalid()));
    } finally {
      if (desktopOwner === task.id) desktopOwner = undefined;
    }
    if (renderTaskId) media?.dispatch(renderTaskId);
  }

  function markInterrupted(task: TaskRecord, error: PlanError) {
    repository.transaction((tx) => {
      for (const artifact of tx.listArtifacts(task.projectId).filter((entry) => entry.taskId === task.id && entry.state === 'pending')) {
        let size = 0;
        try {
          const output = recordOutput(tx, task, artifact.id, artifact.kind === 'capture' ? 'capture' : 'media');
          if (!fileSize(output.partialPath) && fileSize(output.path)) renameSync(output.path, output.partialPath);
          size = fileSize(output.partialPath);
        } catch {
          // 文件无法安全读取或改名时仍收尾索引，避免占住项目执行权。
        }
        tx.finalizeArtifact(artifact.id, size ? 'partial' : 'missing', size, size ? artifact.relativePath + '.partial' : undefined);
      }
      terminal(tx, tx.getTask(task.id)!, 'interrupted', { code: error.code, message: error.message, retryable: false });
    });
  }

  function staleTasks() {
    return repository.listProjects().flatMap(({ id }) => repository.listTasks(id))
      .filter((task) => task.kind === 'record' && activeStates.has(task.state) && !jobs.has(task.id));
  }
  const recovering = new Map<string, Promise<void>>();
  function hasOrphans() {
    return Boolean(recovering.size || staleTasks().length);
  }
  function recover() {
    const stale = staleTasks();
    for (const task of stale) {
      if (recovering.has(task.id)) continue;
      const recovery = (async () => {
        const pid = planObject(task.runtime)?.pid;
        if (typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 0 &&
            await (options.workerAlive ?? desktopWorkerAlive)(pid, task.id)) return;
        const error = new PlanError('TASK_INTERRUPTED', '工作台重启中断了录制，请人工重新开始。');
        await endIncomplete(task, 'interrupted', error).catch(() => markInterrupted(task, error));
      })().finally(() => recovering.delete(task.id));
      recovering.set(task.id, recovery);
      void recovery.catch(() => {});
    }
    if (stale.length && !closing) recoveryTimer = setTimeout(recover, 500);
  }
  recover();

  function prior(projectId: string, request: RecordRequest) {
    const existing = repository.getTaskByRequest(projectId, request.requestId);
    if (!existing) return null;
    if (existing.kind !== 'record' || !isDeepStrictEqual(existing.request, { operation: 'record', ...request })) {
      throw new PlanError('REQUEST_CONFLICT', '同一 requestId 已用于不同录制请求。', 409);
    }
    return { taskId: existing.id, state: existing.state };
  }

  function current(projectId: string, request: RecordRequest) {
    const plan = currentPlan(repository, projectId);
    const project = repository.getProject(projectId)!;
    const sourceId = project.currentSourceId;
    if (scopePlanIssues(repository, projectId, plan.body).length) throw stalePlan();
    if (plan.state !== 'ready' || plan.editToken !== request.planToken || !sourceId || plan.sourceArtifactId !== sourceId ||
        ['requirements', 'system'].includes(project.stage)) throw stalePlan();
    const script = repository.getArtifact(request.scriptArtifactId);
    const metadata = planObject(script?.metadata);
    if (script?.kind !== 'script' || script.projectId !== projectId || script.state !== 'available' ||
        metadata?.sourceArtifactId !== sourceId || metadata.planToken !== request.planToken) throw staleScript();
    const operation = repository.getOperationDraft(projectId);
    if (operation && (operation.sourceId !== sourceId || metadata.operationPlanToken !== operation.editToken ||
      !script.taskId || repository.getTask(script.taskId)?.state !== 'succeeded')) {
      throw new PlanError('PLAN_STALE', '当前操作方案需要生成脚本并通过自测后才能录制。', 409);
    }
    return { plan, sourceId, profile: currentProfile(repository, projectId) };
  }

  async function runRehearsal(projectId: string, taskId: string, input: ReturnType<typeof compileInputs>, signal: AbortSignal,
    onStep: (stepId: string) => void): Promise<RehearsalResult> {
    const stopped = () => new PlanError('TASK_CANCELLED', '已停止脚本自测。');
    let stepId: string | undefined;
    let checks: unknown;
    try {
      if (signal.aborted) throw stopped();
      if (closing || desktopOwner || hasOrphans()) throw busy();
      if (input.manifest.projectId !== projectId) throw stalePlan();
      if (!options.resolveRehearsalTarget) {
        throw new PlanError('DATA_PREPARATION_FAILED', '无法建立隔离的自测数据，请核对当前演示系统的预览。');
      }
      desktopOwner = taskId;
      try {
        const spec = (options.spawnSpec ?? desktopSpawnSpec)();
        const { close, ...target } = await options.resolveRehearsalTarget(projectId, input.manifest.sourceArtifactId, input.preparation.strategy);
        try {
          if (signal.aborted) throw stopped();
          const plan = input.plan as unknown as RecordingPlan;
          const results = recordingResults(plan, [], true);
          const worker = await runDesktopWorker({ taskId, signal, spec, timings: options.timings, rehearsal: true,
            payload: { mode: 'rehearsal', manifest: input.manifest, plan, effectiveProfile: input.plan.profile,
              preparation: input.preparation, target },
            stepBudget(id) {
              const step = plan.steps.find((item) => item.id === id);
              return step ? inputBudget(step, 32, 0) : 25_000;
            },
            onSpawn() {},
            onEvent(event) {
              results.accept(event);
              if (event.type === 'step.started') {
                stepId = String(event.payload.stepId);
                onStep(stepId);
              }
              if (event.type === 'step.failed') {
                stepId = String(event.payload.stepId);
                checks = event.payload.checks;
              }
            },
          });
          if (worker.state === 'cancelled' || signal.aborted) throw stopped();
          if (worker.state !== 'finished') throw worker.error ?? new PlanError('WORKER_TIMEOUT', '桌面自测中断。');
          return { ok: true };
        } finally {
          await close?.();
        }
      } finally {
        desktopOwner = undefined;
      }
    } catch (reason) {
      const error = signal.aborted ? stopped() : reason instanceof PlanError ? reason
        : new PlanError('REHEARSAL_UNAVAILABLE', '桌面自测未能完成，请检查预览和桌面环境。');
      checks ??= planObject(error.cause)?.checks;
      return { ok: false, code: error.code, message: error.message, ...(stepId ? { stepId } : {}), ...(checks ? { checks } : {}) };
    }
  }

  return {
    rehearse(projectId: string, taskId: string, input: ReturnType<typeof compileInputs>, signal: AbortSignal,
      onStep: (stepId: string) => void) {
      const execution = runRehearsal(projectId, taskId, input, AbortSignal.any([signal, rehearsalShutdown.signal]), onStep);
      rehearsals.add(execution);
      return execution.finally(() => rehearsals.delete(execution));
    },
    async startRecording(projectId: string, body: unknown) {
      const request = requestBody(body);
      const previous = prior(projectId, request);
      if (previous) return previous;
      if (closing || hasOrphans()) throw busy();
      const { plan, sourceId, profile } = current(projectId, request);
      if (repository.listTasks(projectId).some(({ state }) => activeStates.has(state))) throw busy();
      const hostname = savedRecordingHostname(repository.getSettings(recordingAddressScope)?.values) ?? undefined;
      const browserSettings = savedRecordingBrowser(repository.getSettings(recordingBrowserScope)?.values);
      const [source, script] = await Promise.all([
        readArchive(repository, projectId, sourceId, 'source', () => new PlanError('SOURCE_CHECK_FAILED', '当前源码文件不可用。')),
        readArchive(repository, projectId, request.scriptArtifactId, 'script', staleScript),
      ]);
      const metadata = planObject(source.artifact.metadata);
      if ((metadata?.sourceKind !== 'generated' && metadata?.sourceKind !== 'imported') || typeof metadata.adapterId !== 'string') {
        throw new PlanError('SOURCE_CHECK_FAILED', '当前源码缺少有效的项目适配器。');
      }
      const sourceRef = { projectId, artifactId: sourceId, planToken: request.planToken, kind: metadata.sourceKind,
        adapterId: metadata.adapterId, archive: source.bytes, confirmedRequirementIds: sourceRequirementIds(repository, projectId) } as const;
      const compiled = compileInputs(plan.body, sourceRef, profile);
      checkScript(script.bytes, compiled);
      const executablePath = await (options.resolveBrowser ?? resolveRecordingBrowser)(browserSettings);
      if (!executablePath) {
        const name = browserSettings.browser === 'edge' ? 'Microsoft Edge' : 'Google Chrome';
        throw new PlanError('RECORDING_BROWSER_UNAVAILABLE', `找不到可用的 ${name}。请检查安装，或在「设置 → 演示表现」更新录制浏览器路径。`, 422, 'executablePath');
      }
      const input: RecordInput = { ...compiled, scriptArtifactId: request.scriptArtifactId,
        rawArtifactId: 'a-' + randomUUID(), captureArtifactId: 'a-' + randomUUID(), ...(hostname ? { hostname } : {}),
        recordingBrowser: { ...browserSettings, executablePath } };
      const task: TaskRecord = { id: 't-' + randomUUID(), projectId, kind: 'record', state: 'running', phase: 'speech_preparation',
        input, requestId: request.requestId, request: { operation: 'record', ...request }, createdAt: now(), startedAt: now() };
      const raw = recordOutput(repository, task, input.rawArtifactId, 'capture');
      const manifest = recordOutput(repository, task, input.captureArtifactId, 'media');
      raw.artifact.metadata = { captureArtifactId: input.captureArtifactId };
      const accepted = repository.transaction((tx) => {
        const previous = prior(projectId, request);
        if (previous) return previous;
        const latest = current(projectId, request);
        if (!isDeepStrictEqual(latest.profile, profile)) throw new PlanError('EDIT_CONFLICT', '录制设置已变更，请核对生效设置后重新开始。', 409);
        if ((savedRecordingHostname(tx.getSettings(recordingAddressScope)?.values) ?? undefined) !== hostname) {
          throw new PlanError('EDIT_CONFLICT', '录制域名已变更，请重新开始录制。', 409);
        }
        if (!isDeepStrictEqual(savedRecordingBrowser(tx.getSettings(recordingBrowserScope)?.values), browserSettings)) {
          throw new PlanError('EDIT_CONFLICT', '录制浏览器已变更，请重新开始录制。', 409);
        }
        if (closing || tx.listTasks(projectId).some(({ state }) => activeStates.has(state))) throw busy();
        tx.saveTask(task);
        tx.registerArtifact(raw.artifact);
        tx.registerArtifact(manifest.artifact);
        tx.appendEvent({ taskId: task.id, type: 'task.started', payload: { state: task.state }, createdAt: now() });
        tx.appendEvent({ taskId: task.id, type: 'task.phase',
          payload: { phase: task.phase, label: '正在合成讲解并测量实际时长' }, createdAt: now() });
        return { taskId: task.id, state: task.state };
      });
      if (accepted.taskId === task.id) {
        const controller = new AbortController();
        const done = Promise.resolve().then(() => run(task, input, raw, manifest, profile.tts, controller.signal)).finally(() => jobs.delete(task.id));
        jobs.set(task.id, { controller, done });
        void done.catch(() => {});
      }
      return accepted;
    },
    cancel(task: TaskRecord) {
      const job = jobs.get(task.id);
      if (!job || !activeStates.has(task.state)) return false;
      if (task.state === 'running') repository.transaction((tx) => {
        tx.saveTask({ ...task, state: 'cancelling', phase: 'cancelling' });
        tx.appendEvent({ taskId: task.id, type: 'task.phase', payload: { phase: 'cancelling', label: '正在停止录制并封闭原片' }, createdAt: now() });
      });
      job.controller.abort();
      return true;
    },
    async close() {
      closing = true;
      rehearsalShutdown.abort();
      clearTimeout(recoveryTimer);
      for (const [id, job] of jobs) {
        const task = repository.getTask(id);
        if (task && activeStates.has(task.state)) {
          repository.saveTask({ ...task, state: 'cancelling', phase: 'cancelling' });
          job.controller.abort();
        }
      }
      await Promise.allSettled([...rehearsals, ...recovering.values(), ...[...jobs.values()].map(({ done }) => done)]);
    },
  };
}
