import { randomUUID } from 'node:crypto';
import { lstatSync, readFileSync, renameSync, statSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { mediaCanvas, writeMediaProject } from './media-project.js';
import { captureDocument, compileTimeline, renderStyles, type RenderManifest } from './media-timeline.js';
import { createMediaStudio, readStudioEdits, type StudioLauncher } from './media-studio.js';
import { checkRenderManifest, planObject, PlanError } from './plans.js';
import { MediaProbeError, probeRenderedVideo, type CaptureProbe } from './recording-media.js';
import type { ArtifactRecord, StudioRepository, TaskRecord } from './store/repository.js';

export const activeMediaStates = new Set(['queued', 'running', 'waiting_input', 'cancelling']);
const now = () => new Date().toISOString();
const internalRequest = (captureArtifactId: string) => 'media:' + captureArtifactId;
export const isMediaTask = (task: TaskRecord) => task.kind === 'render' && planObject(task.request)?.operation === 'render';
export function retryableCaptureRender(task: TaskRecord | null | undefined) {
  if (!task || !isMediaTask(task) || (task.state !== 'failed' && task.state !== 'interrupted')) return null;
  const input = planObject(task.input);
  if (!input || input.editedManifest || typeof input.captureArtifactId !== 'string') return null;
  return { captureArtifactId: input.captureArtifactId, ...(input.settingsOverride === undefined ? {} : { settingsOverride: input.settingsOverride }) };
}
const workerModule = new URL('../workers/media.mjs', import.meta.url).href;
const renderToolErrors: Record<string, string> = {
  HYPERFRAMES_UNAVAILABLE: '找不到 HyperFrames CLI，请安装后重试，或配置 DEMO_STUDIO_HYPERFRAMES。',
  RENDER_DISK_FULL: '渲染临时目录所在磁盘空间不足。释放空间后可使用原片重新渲染。',
  RENDER_BROWSER_FAILED: 'HyperFrames 渲染浏览器启动失败或连接中断。原片可用于重新渲染。',
  RENDER_FFMPEG_FAILED: 'HyperFrames 调用 FFmpeg 处理视频失败。原片可用于重新渲染。',
  RENDER_TOOL_FAILED: 'HyperFrames 异常退出。原片可用于重新渲染。',
  ENOSPC: '后期制作磁盘空间不足。释放空间后可使用原片重新渲染。',
};
const renderStageNames: Record<string, string> = {
  layers: '绘制字幕和标注', composite: '合成原片与图层', fallback: '改用 HyperFrames 渲染',
  compile: '编译工程', extract_video: '提取原片帧', process_audio: '处理旁白',
  capture: '渲染画面', encode: '编码成片', assemble: '合并音视频', render_complete: '渲染已完成',
};
type RenderInput = { captureArtifactId: string; settingsOverride?: unknown; editedManifest?: RenderManifest };
type Renderer = (input: { projectDir: string; outputPath: string; fps: number; signal: AbortSignal;
  composition: Awaited<ReturnType<typeof writeMediaProject>>['composition'];
  onProgress: (stage: string, percent: number) => void }) => Promise<void>;
type Archiver = (outputPath: string, projectDir: string, files: string[], signal: AbortSignal) => Promise<void>;
export type MediaOptions = {
  render?: Renderer;
  probeVideo?: (path: string, signal: AbortSignal) => Promise<CaptureProbe>;
  openStudio?: StudioLauncher;
};

function invalidCapture(message: string): PlanError {
  return new PlanError('CAPTURE_INVALID', message, 422, 'captureArtifactId');
}

export function availableFile(repository: StudioRepository, projectId: string, id: string) {
  try {
    const found = repository.getArtifactPath(projectId, id);
    if (!found || found.artifact.state !== 'available' || !found.artifact.bytes ||
        statSync(found.path).size !== found.artifact.bytes) return null;
    return found;
  } catch {
    return null;
  }
}

function loadCapture(repository: StudioRepository, projectId: string, id: string) {
  const document = availableFile(repository, projectId, id);
  if (document?.artifact.kind !== 'media' || document.artifact.mime !== 'application/json' ||
      planObject(document.artifact.metadata)?.subtype !== 'capture_manifest' || document.artifact.bytes > 16 * 1024 * 1024) {
    throw invalidCapture('采集清单不可用，请选择本项目的完整采集。');
  }
  let json: unknown;
  try { json = JSON.parse(readFileSync(document.path, 'utf8')); }
  catch { throw invalidCapture('采集清单无法读取。'); }
  const capture = captureDocument(json);
  const record = repository.getTask(capture.taskId);
  if (capture.projectId !== projectId || document.artifact.taskId !== capture.taskId ||
      record?.kind !== 'record' || record.projectId !== projectId || record.state !== 'succeeded' ||
      planObject(record.result)?.captureArtifactId !== id || planObject(record.result)?.rawArtifactId !== capture.rawArtifactId ||
      repository.getArtifact(capture.sourceArtifactId, projectId)?.kind !== 'source' ||
      repository.getArtifact(capture.scriptArtifactId, projectId)?.kind !== 'script') {
    throw invalidCapture('采集清单与本项目已完成的录制不一致。');
  }
  const raw = availableFile(repository, projectId, capture.rawArtifactId);
  if (raw?.artifact.kind !== 'capture' || raw.artifact.mime !== 'video/mp4' || raw.artifact.taskId !== capture.taskId) {
    throw invalidCapture('采集清单对应的原片不可用。');
  }
  const paths = new Map([[capture.rawArtifactId, raw.path]]);
  for (const { artifactId, narrationId } of capture.audio) {
    const audio = availableFile(repository, projectId, artifactId);
    const metadata = planObject(audio?.artifact.metadata);
    if (audio?.artifact.kind !== 'media' || audio.artifact.mime !== 'audio/mpeg' || audio.artifact.taskId !== capture.taskId ||
        metadata?.subtype !== 'recording_speech' || metadata.narrationId !== narrationId) {
      throw invalidCapture('讲解 ' + narrationId + ' 对应的语音文件不可用。');
    }
    paths.set(artifactId, audio.path);
  }
  return { capture, paths };
}

function newTask(projectId: string, requestId: string, input: RenderInput): TaskRecord {
  return { id: 't-' + randomUUID(), projectId, kind: 'render', state: 'queued', phase: 'media_queued',
    input, requestId, request: { operation: 'render', ...input }, createdAt: now() };
}

function finish(tx: StudioRepository, task: TaskRecord, state: 'succeeded' | 'failed' | 'cancelled' | 'interrupted',
  output: Record<string, unknown>) {
  const endedAt = now();
  tx.saveTask({ ...task, state, phase: state, endedAt, ...(state === 'succeeded' ? { result: output } : { error: output }) });
  tx.appendEvent({ taskId: task.id, type: 'task.' + state, payload: output, createdAt: endedAt });
}

export function createMediaService(repository: StudioRepository, options: MediaOptions = {}) {
  const jobs = new Map<string, { controller: AbortController; done: Promise<void> }>();
  const studio = createMediaStudio(options.openStudio);
  const editLocks = new Map<string, ReturnType<typeof studio.freeze>>();
  let closing = false;

  const workPath = (task: TaskRecord) => repository.getNewArtifactPath(task.projectId, 'media/work-' + task.id);
  const editPath = (projectId: string, videoId: string) => repository.getNewArtifactPath(projectId, 'media/edit-' + videoId);

  function currentRender(projectId: string, videoId: string) {
    const project = repository.getProject(projectId);
    if (!project) throw new PlanError('VALIDATION_FAILED', '找不到此项目。', 404);
    if (project.currentVideoId !== videoId) throw new PlanError('VIDEO_STALE', '当前成片已更换，请打开新成片的工程。', 409);
    const video = availableFile(repository, projectId, videoId)?.artifact;
    const task = video?.taskId ? repository.getTask(video.taskId) : null;
    const manifestId = planObject(task?.result)?.renderManifestArtifactId;
    const document = typeof manifestId === 'string' ? availableFile(repository, projectId, manifestId) : null;
    if (video?.kind !== 'video' || task?.state !== 'succeeded' || !isMediaTask(task) ||
        document?.artifact.taskId !== task.id || planObject(document.artifact.metadata)?.subtype !== 'render_manifest' ||
        document.artifact.bytes > 16 * 1024 * 1024) {
      throw new PlanError('STUDIO_PROJECT_UNAVAILABLE', '当前成片的 HyperFrames 工程不可用。', 422);
    }
    let manifest: unknown;
    try { manifest = JSON.parse(readFileSync(document.path, 'utf8')); }
    catch { throw new PlanError('STUDIO_PROJECT_UNAVAILABLE', '当前成片的媒体清单无法读取。', 422); }
    const base = manifest as RenderManifest;
    if (!checkRenderManifest(manifest) || base.videoArtifactId !== videoId || base.projectId !== projectId || base.taskId !== task.id) {
      throw new PlanError('STUDIO_PROJECT_UNAVAILABLE', '当前成片的媒体清单无效。', 422);
    }
    return { base, ...loadCapture(repository, projectId, base.captureArtifactId) };
  }
  function enqueue(tx: StudioRepository, task: TaskRecord) {
    tx.saveTask(task);
    tx.appendEvent({ taskId: task.id, type: 'task.phase', payload: { phase: task.phase, label: '等待后期制作' }, createdAt: now() });
  }

  function phase(taskId: string, value: string, label: string) {
    repository.transaction((tx) => {
      const task = tx.getTask(taskId)!;
      if (task.state !== 'running') return;
      tx.saveTask({ ...task, phase: value });
      tx.appendEvent({ taskId, type: 'task.phase', payload: { phase: value, label }, createdAt: now() });
    });
  }

  function output(task: TaskRecord, filename: string, mime: string, metadata: Record<string, unknown>, kind: 'media' | 'video' = 'media') {
    const id = 'a-' + randomUUID();
    const relativePath = 'media/' + id + filename.slice(filename.lastIndexOf('.'));
    const artifact: ArtifactRecord = { id, projectId: task.projectId, taskId: task.id, kind, relativePath,
      mime, metadata, state: 'pending', bytes: 0, createdAt: now() };
    return { artifact, filename };
  }

  async function run(task: TaskRecord, signal: AbortSignal) {
    const input = task.input as RenderInput;
    let directory: string | undefined;
    const moved: string[] = [];
    let committed = false;
    try {
      signal.throwIfAborted();
      if (repository.getTask(task.id)?.state !== 'queued') throw new Error('后期任务已停止。');
      repository.transaction((tx) => {
        const startedAt = now();
        tx.saveTask({ ...task, state: 'running', phase: 'compile_timeline', startedAt });
        tx.appendEvent({ taskId: task.id, type: 'task.started', payload: { state: 'running' }, createdAt: startedAt });
      });
      phase(task.id, 'compile_timeline', '正在按原片时间编译字幕、讲解和标注');
      const { capture, paths } = loadCapture(repository, task.projectId, input.captureArtifactId);
      let manifest: RenderManifest;
      if (input.editedManifest) {
        manifest = { ...input.editedManifest, taskId: task.id };
      } else {
        const { profile, styles } = renderStyles(capture, input.settingsOverride);
        manifest = compileTimeline(capture, profile, { taskId: task.id, captureArtifactId: input.captureArtifactId }, styles);
      }
      const work = workPath(task);
      await mkdir(work);
      directory = work;
      const projectDir = join(work, 'project');
      const { files, timeline, composition } = await writeMediaProject(projectDir, capture, manifest, paths, signal);
      const outputPath = join(work, 'video.mp4');
      const worker = await import(workerModule) as { renderMedia: Renderer; archiveMediaProject: Archiver };
      phase(task.id, 'render_video', '正在渲染成片');
      let lastLabel = '';
      await (options.render ?? worker.renderMedia)({
        projectDir, outputPath, composition, fps: manifest.profile.output.fps, signal,
        onProgress(stage, percent) {
          if (signal.aborted || !Object.hasOwn(renderStageNames, stage)) return;
          const label = `${renderStageNames[stage]} · ${percent}%`;
          if (lastLabel === label) return;
          lastLabel = label;
          // 进度来自子进程的异步输出，单次进度写入失败不应中断渲染或使工作台退出。
          try { phase(task.id, 'render_video', label); }
          catch { /* 后续阶段及成片发布仍按正常事务校验。 */ }
        },
      });
      signal.throwIfAborted();
      phase(task.id, 'verify_video', '正在检查成片并打包工程');
      if (!lstatSync(outputPath, { throwIfNoEntry: false })?.isFile()) {
        throw new PlanError('OUTPUT_INVALID', '渲染工具未生成有效的成片文件。');
      }
      const probe = await (options.probeVideo ?? probeRenderedVideo)(outputPath, signal);
      const canvas = mediaCanvas(capture);
      if (!Number.isFinite(probe.durationMs) || probe.durationMs <= 0 || probe.widthPx !== canvas.widthPx ||
          probe.heightPx !== canvas.heightPx || Math.abs(probe.durationMs - capture.durationMs) > 2000 / manifest.profile.output.fps) {
        throw new PlanError('OUTPUT_INVALID', '成片的画幅或时长与原片时间轴不符。');
      }
      const metadata = { captureArtifactId: input.captureArtifactId, rawArtifactId: capture.rawArtifactId };
      const timelineFile = output(task, 'timeline.json', 'application/json', { ...metadata, subtype: 'timeline' });
      const projectFile = output(task, 'project.zip', 'application/zip', { ...metadata, subtype: 'hyperframes_project' });
      const videoFile = output(task, 'video.mp4', 'video/mp4', { ...metadata, ...probe }, 'video');
      const manifestFile = output(task, 'render.json', 'application/json', { ...metadata, subtype: 'render_manifest' });
      const result = { timelineArtifactId: timelineFile.artifact.id, projectArtifactId: projectFile.artifact.id,
        videoArtifactId: videoFile.artifact.id, renderManifestArtifactId: manifestFile.artifact.id, ...metadata };
      const publishedManifest = { ...manifest, timelineArtifactId: result.timelineArtifactId,
        projectArtifactId: result.projectArtifactId, videoArtifactId: result.videoArtifactId };
      if (!checkRenderManifest(publishedManifest)) throw new PlanError('OUTPUT_INVALID', '成片成果清单无效。');
      const outputs = [timelineFile, projectFile, manifestFile, videoFile];
      await writeFile(join(work, timelineFile.filename), timeline);
      await writeFile(join(work, manifestFile.filename), JSON.stringify(publishedManifest, null, 2));
      await worker.archiveMediaProject(join(work, projectFile.filename), projectDir, files, signal);
      signal.throwIfAborted();
      repository.transaction((tx) => {
        const current = tx.getTask(task.id)!;
        if (current.state !== 'running') throw new Error('后期任务已停止。');
        for (const { artifact } of outputs) tx.registerArtifact(artifact);
      });
      repository.transaction((tx) => {
        const current = tx.getTask(task.id)!;
        if (current.state !== 'running') throw new Error('后期任务已停止。');
        for (const { artifact, filename } of outputs) {
          const staging = join(work, filename);
          const info = lstatSync(staging, { throwIfNoEntry: false });
          if (!info?.isFile() || !info.size) throw new PlanError('OUTPUT_INVALID', '后期成果文件为空或不可用。');
          const target = tx.getNewArtifactPath(task.projectId, artifact.relativePath);
          renameSync(staging, target);
          moved.push(target);
          tx.finalizeArtifact(artifact.id, 'available', info.size);
          tx.appendEvent({ taskId: task.id, type: 'artifact.created',
            payload: { artifactId: artifact.id, kind: artifact.kind, state: 'available' }, createdAt: now() });
        }
        const project = tx.getProject(task.projectId)!;
        tx.updateProject({ ...project, currentVideoId: videoFile.artifact.id, stage: 'review', updatedAt: now() });
        finish(tx, current, 'succeeded', result);
      });
      committed = true;
    } catch (error) {
      const toolError = planObject(error);
      const toolCode = toolError?.code;
      const stage = toolError?.renderStage;
      const exitCode = toolError?.exitCode;
      const signalName = toolError?.signalName;
      const location = typeof stage === 'string' && Object.hasOwn(renderStageNames, stage) ? renderStageNames[stage] : '';
      const exit = Number.isSafeInteger(exitCode) ? `退出码 ${exitCode}`
        : typeof signalName === 'string' && /^SIG[A-Z0-9]+$/.test(signalName) ? `退出信号 ${signalName}` : '';
      const detail = [location, exit].filter(Boolean).join('，');
      const failure = error instanceof PlanError ? error
        : error instanceof MediaProbeError ? new PlanError('RENDER_PROBE_FAILED', error.message)
        : typeof toolCode === 'string' && Object.hasOwn(renderToolErrors, toolCode)
          ? new PlanError(toolCode === 'ENOSPC' ? 'RENDER_DISK_FULL' : toolCode, renderToolErrors[toolCode]! + (detail ? `（${detail}）` : ''))
          : new PlanError('RENDER_FAILED', '后期制作未完成。原片可用于重新渲染。');
      repository.transaction((tx) => {
        const current = tx.getTask(task.id)!;
        const cancelled = signal.aborted || current.state === 'cancelling';
        for (const artifact of tx.listArtifacts(task.projectId).filter((entry) => entry.taskId === task.id && entry.state === 'pending')) {
          tx.finalizeArtifact(artifact.id, 'missing', 0);
        }
        finish(tx, current, cancelled ? 'cancelled' : 'failed', cancelled
          ? { code: 'TASK_CANCELLED', message: '后期制作已停止。', retryable: true }
          : { code: failure.code, message: failure.message, field: failure.field, retryable: failure.code !== 'NEEDS_RERECORD' });
      });
    } finally {
      const releaseDraft = editLocks.get(task.id);
      editLocks.delete(task.id);
      await Promise.allSettled([
        ...(releaseDraft ? [releaseDraft(committed)] : []),
        ...(!committed ? moved.map((path) => rm(path, { force: true })) : []),
        ...(directory ? [rm(directory, { recursive: true, force: true })] : []),
      ]);
    }
  }

  function dispatch(taskId: string) {
    const task = repository.getTask(taskId);
    if (closing || !task || task.state !== 'queued' || jobs.has(taskId)) return;
    const controller = new AbortController();
    const done = Promise.resolve().then(() => run(task, controller.signal)).finally(() => jobs.delete(taskId));
    jobs.set(taskId, { controller, done });
    void done.catch(() => {});
  }

  const cleanup: Promise<unknown>[] = [];
  for (const { id } of repository.listProjects()) {
    for (const task of repository.listTasks(id).filter(isMediaTask)) {
      if (task.state === 'queued') dispatch(task.id);
      else if (activeMediaStates.has(task.state)) {
        repository.transaction((tx) => {
          for (const artifact of tx.listArtifacts(id).filter((entry) => entry.taskId === task.id && entry.state === 'pending')) {
            const partial = artifact.relativePath + '.partial';
            let size = 0;
            try {
              const file = tx.getNewArtifactPath(id, artifact.relativePath);
              const target = tx.getNewArtifactPath(id, partial);
              const prior = lstatSync(target, { throwIfNoEntry: false });
              const published = lstatSync(file, { throwIfNoEntry: false });
              if (prior?.isFile()) size = prior.size;
              else if (!prior && published?.isFile() && published.size) {
                renameSync(file, target);
                size = published.size;
              }
            } catch {
              // 无法读取或移动的遗留文件只关闭索引。
            }
            tx.finalizeArtifact(artifact.id, size ? 'partial' : 'missing', size, size ? partial : undefined);
          }
          finish(tx, task, 'interrupted', { code: 'TASK_INTERRUPTED', message: '后期制作已中断，可用原片重试。', retryable: true });
        });
        cleanup.push(Promise.resolve().then(() => rm(workPath(task), { recursive: true, force: true })).catch(() => {}));
      }
    }
  }

  return {
    enqueueCapture(tx: StudioRepository, projectId: string, captureArtifactId: string) {
      const requestId = internalRequest(captureArtifactId);
      const existing = tx.getTaskByRequest(projectId, requestId);
      if (existing) return existing.id;
      const task = newTask(projectId, requestId, { captureArtifactId });
      enqueue(tx, task);
      return task.id;
    },
    dispatch,
    closeProjectStudio: studio.closeProject,
    async openStudio(projectId: string, body: unknown, parentOrigin: string) {
      const videoId = planObject(body)?.videoArtifactId;
      if (typeof videoId !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(videoId)) {
        throw new PlanError('VALIDATION_FAILED', 'videoArtifactId 无效。', 422);
      }
      const { base, capture, paths } = currentRender(projectId, videoId);
      if (repository.listTasks(projectId).some((task) => isMediaTask(task) && activeMediaStates.has(task.state))) {
        throw new PlanError('STUDIO_BUSY', '当前项目正在渲染，请完成后再打开 Studio。', 409);
      }
      const session = await studio.open(projectId, editPath(projectId, videoId), parentOrigin, capture, base, paths);
      if (repository.getProject(projectId)?.currentVideoId !== videoId) {
        throw new PlanError('VIDEO_STALE', '当前成片已更换，请打开新成片的工程。', 409);
      }
      return session;
    },
    start(projectId: string, body: unknown) {
      if (!repository.getProject(projectId)) throw new PlanError('VALIDATION_FAILED', '找不到此项目。', 404);
      let values = planObject(body);
      const requestId = values?.requestId;
      if (values?.retryRenderTaskId !== undefined) {
        const priorId = values.retryRenderTaskId;
        const task = typeof priorId === 'string' ? repository.getTask(priorId) : null;
        const input = task?.projectId === projectId ? retryableCaptureRender(task) : null;
        if (!input || Object.keys(values).some((key) => key !== 'requestId' && key !== 'retryRenderTaskId')) {
          throw new PlanError('VALIDATION_FAILED', '找不到可以按原设置重试的渲染任务。', 422, 'retryRenderTaskId');
        }
        values = { requestId, ...input };
      }
      const captureArtifactId = values?.captureArtifactId;
      const videoId = values?.videoArtifactId;
      const idPattern = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;
      if (typeof requestId !== 'string' || !idPattern.test(requestId)) {
        throw new PlanError('VALIDATION_FAILED', 'requestId 无效。', 422, 'requestId');
      }
      if (videoId !== undefined) {
        if (typeof videoId !== 'string' || !idPattern.test(videoId) || captureArtifactId !== undefined || values?.settingsOverride !== undefined) {
          throw new PlanError('VALIDATION_FAILED', '请选择当前成片的 Studio 工程。', 422, 'videoArtifactId');
        }
        const request = { operation: 'render', videoArtifactId: videoId };
        const prior = repository.getTaskByRequest(projectId, requestId);
        if (prior) {
          if (!isDeepStrictEqual(prior.request, request)) throw new PlanError('REQUEST_CONFLICT', '同一请求标识已用于其他请求。', 409);
          dispatch(prior.id);
          return { taskId: prior.id, state: prior.state };
        }
        if (closing || repository.listTasks(projectId).some(({ state }) => activeMediaStates.has(state))) {
          throw new PlanError('RESOURCE_BUSY', '项目已有任务正在执行。', 409);
        }
        const { base, capture } = currentRender(projectId, videoId);
        const draft = editPath(projectId, videoId);
        const release = studio.freeze(projectId, draft);
        try {
          const editedManifest = readStudioEdits(draft, base, capture.durationMs);
          if (!checkRenderManifest(editedManifest)) throw new PlanError('MEDIA_EDIT_INVALID', '编辑后的文字或时间轴格式无效。', 422);
          const task = { ...newTask(projectId, requestId, { captureArtifactId: base.captureArtifactId, editedManifest }), request };
          repository.transaction((tx) => enqueue(tx, task));
          editLocks.set(task.id, release);
          dispatch(task.id);
          return { taskId: task.id, state: task.state };
        } catch (reason) {
          void release(false);
          throw reason;
        }
      }
      if (typeof captureArtifactId !== 'string' || !idPattern.test(captureArtifactId)) throw invalidCapture('captureArtifactId 无效。');
      const input = { captureArtifactId, ...(values!.settingsOverride === undefined ? {} : { settingsOverride: values!.settingsOverride }) };
      const task = newTask(projectId, requestId, input);
      const accepted = repository.transaction((tx) => {
        const prior = tx.getTaskByRequest(projectId, requestId);
        if (prior) {
          if (!isDeepStrictEqual(prior.request, task.request)) throw new PlanError('REQUEST_CONFLICT', '同一请求标识已用于其他请求。', 409);
          return prior;
        }
        if (closing || tx.listTasks(projectId).some(({ state }) => activeMediaStates.has(state))) {
          throw new PlanError('RESOURCE_BUSY', '项目已有任务正在执行。', 409);
        }
        const { capture } = loadCapture(tx, projectId, captureArtifactId);
        renderStyles(capture, input.settingsOverride);
        enqueue(tx, task);
        return task;
      });
      dispatch(accepted.id);
      return { taskId: accepted.id, state: accepted.state };
    },
    cancel(task: TaskRecord) {
      const job = jobs.get(task.id);
      if (!job || !activeMediaStates.has(task.state)) return false;
      if (task.state !== 'cancelling') repository.transaction((tx) => {
        tx.saveTask({ ...task, state: 'cancelling', phase: 'cancelling' });
        tx.appendEvent({ taskId: task.id, type: 'task.phase', payload: { phase: 'cancelling', label: '正在停止后期制作' }, createdAt: now() });
      });
      job.controller.abort();
      return true;
    },
    async close() {
      closing = true;
      for (const job of jobs.values()) job.controller.abort();
      await Promise.allSettled([...cleanup, ...[...jobs.values()].map(({ done }) => done), studio.close()]);
    },
  };
}
