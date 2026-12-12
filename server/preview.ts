import { statSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { openSourceArchive, sourceArchiveLimit } from './artifacts.js';
import { PlanError } from './plans.js';
import type { StudioRepository } from './store/repository.js';
import type { Preparation } from './scripts.js';

const generatedFiles = ['manifest.json', 'page.html', 'style.css', 'app.js', 'seed/data.json', 'seed/state.json'];
const componentFiles = ['demo-ui.js', 'demo-ui.css'];
const legacyFiles = ['spec.json', 'seed/records.json'];
const entries = new Map([...generatedFiles, ...componentFiles, ...legacyFiles].map((name) => [name, 512 * 1024]));

type PreviewServer = {
  on(event: 'request', listener: (request: IncomingMessage, response: ServerResponse) => void): void;
  listening: boolean;
  address(): { port: number } | string | null;
  once(event: 'error', listener: (error: Error) => void): void;
  removeListener(event: 'error', listener: (error: Error) => void): void;
  listen(port: number, host: string, listener: () => void): void;
  close(listener: () => void): void;
  closeAllConnections(): void;
};

type RecordingBridge = { open(hostname?: string): { worker: string; browser: string; close(): void }; close(): void };
type Preview = { sourceId: string; directory: string; server: PreviewServer & { forRecording(hostname: string): PreviewServer };
  previewUrl: string; generated: boolean; recording: RecordingBridge; recordingListener?: PreviewServer };
type Source = NonNullable<ReturnType<StudioRepository['getArtifactPath']>>;

function listen(server: PreviewServer, port = 0): Promise<string> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.removeListener('error', reject);
      const address = server.address();
      if (!address || typeof address === 'string') return reject(new Error('预览监听地址不可用。'));
      resolve('http://127.0.0.1:' + address.port);
    });
  });
}

async function closeListener(server?: PreviewServer) {
  if (server?.listening) {
    await new Promise<void>((resolve) => {
      server.close(resolve);
      server.closeAllConnections();
    });
  }
}

async function dispose(directory: string, server?: PreviewServer) {
  await closeListener(server);
  await rm(directory, { recursive: true, force: true, maxRetries: 3 });
}

function sourceUnavailable(): never {
  throw new PlanError('SOURCE_CHECK_FAILED', '当前源码文件不可用。');
}

function previewUnavailable(): PlanError {
  return new PlanError('PREVIEW_UNAVAILABLE', '当前源码的本机预览未能启动，请重新打开预览。', 503);
}

function getSource(repository: StudioRepository, projectId: string, sourceId: string | null): Source | null {
  if (!sourceId) return null;
  try {
    const source = repository.getArtifactPath(projectId, sourceId);
    if (!source || source.artifact.kind !== 'source' || source.artifact.state !== 'available') return null;
    const { size } = statSync(source.path);
    return size > 0 && size <= sourceArchiveLimit && size === source.artifact.bytes ? source : null;
  } catch {
    return null;
  }
}

async function startPreview(repository: StudioRepository, source: Source, snapshot?: Preview): Promise<Preview> {
  let archive;
  try {
    archive = await readFile(source.path);
  } catch {
    sourceUnavailable();
  }
  if (archive.byteLength !== source.artifact.bytes) sourceUnavailable();
  const { names, files } = openSourceArchive(archive, entries);
  const generated = generatedFiles.every((name) => names.has(name));
  const required = generated ? [...generatedFiles, ...componentFiles.filter((name) => names.has(name))] : legacyFiles;
  if (!required.every((name) => names.has(name))) {
    throw new PlanError('SOURCE_CHECK_FAILED', '当前源码包缺少固定预览模板所需的文件。');
  }
  let directory;
  let server: Preview['server'] | undefined;
  try {
    directory = await mkdtemp(repository.getNewArtifactPath(source.artifact.projectId, 'previews/session-'));
    // ZIP 中只物化模板读取的固定文件，包内的服务端入口不参与预览。
    await mkdir(join(directory, 'seed'));
    for (const name of required) await writeFile(join(directory, name), files[name]);
    const { createRecordingBridge } = await import(new URL('../template/recording-bridge.mjs', import.meta.url).href);
    const recording = createRecordingBridge() as RecordingBridge;
    const options = { sourceDir: directory, dataDir: join(directory, '.runtime'), recording };
    if (snapshot) {
      const runtimeFile = generated ? 'state.json' : 'records.json';
      await mkdir(options.dataDir);
      await copyFile(join(snapshot.directory, '.runtime', runtimeFile), join(options.dataDir, runtimeFile));
    }
    if (generated) {
      const template = await import(new URL('../template/generated-server.mjs', import.meta.url).href);
      server = await template.createGeneratedServer(options) as Preview['server'];
    } else {
      const template = await import(new URL('../template/server.mjs', import.meta.url).href);
      server = await template.createDemoServer({ ...options, preview: true }) as Preview['server'];
    }
    const previewUrl = await listen(server);
    const health = await fetch(previewUrl + '/api/health', { signal: AbortSignal.timeout(3000), redirect: 'error' });
    if (!health.ok) {
      await health.body?.cancel();
      throw previewUnavailable();
    }
    if ((await health.json()).status !== 'ok') throw previewUnavailable();
    return { sourceId: source.artifact.id, directory, server, previewUrl, generated, recording };
  } catch {
    if (directory) await dispose(directory, server);
    throw previewUnavailable();
  }
}

export function createPreviewService(repository: StudioRepository,
  listenRecording: (server: PreviewServer) => Promise<unknown> = (server) => listen(server, 80)) {
  const active = new Map<string, Preview>();
  const rehearsals = new Set<() => Promise<void>>();
  const pending = new Map<string, Promise<unknown>>();
  let closing = false;

  function serialize<T>(projectId: string, action: () => Promise<T>): Promise<T> {
    const next = (pending.get(projectId) ?? Promise.resolve()).catch(() => {}).then(action);
    pending.set(projectId, next);
    const forget = () => { if (pending.get(projectId) === next) pending.delete(projectId); };
    void next.then(forget, forget);
    return next;
  }

  async function stop(projectId: string) {
    const preview = active.get(projectId);
    if (!preview) return;
    preview.recording.close();
    await closeListener(preview.recordingListener);
    await dispose(preview.directory, preview.server);
    active.delete(projectId);
  }

  async function openSession(projectId: string, expectedSourceId?: string) {
    if (closing) throw previewUnavailable();
    const project = repository.getProject(projectId);
    if (!project) throw new PlanError('VALIDATION_FAILED', '未找到项目。', 404);
    if (expectedSourceId && project.currentSourceId !== expectedSourceId) {
      throw new PlanError('PLAN_STALE', '录制所用源码已变更。', 409);
    }
    const source = getSource(repository, projectId, project.currentSourceId);
    if (!source) {
      await stop(projectId);
      sourceUnavailable();
    }
    const current = active.get(projectId);
    if (current?.sourceId === source.artifact.id && current.server.listening) {
      return current;
    }
    await stop(projectId);
    const preview = await startPreview(repository, source);
    active.set(projectId, preview);
    if (closing || repository.getProject(projectId)?.currentSourceId !== preview.sourceId) {
      await stop(projectId);
      throw new PlanError('RESOURCE_BUSY', '预览启动期间当前源码或工作台状态已改变，请重试。', 409);
    }
    return preview;
  }

  function recordingSession(preview: Preview, hostname?: string, listener?: PreviewServer) {
    const { previewUrl, directory, generated, recording } = preview;
    const { close, ...observer } = recording.open(hostname);
    return { url: hostname ? 'http://' + hostname + '/' : previewUrl + '/', workerPort: Number(new URL(previewUrl).port),
      framePath: generated ? '/demo' : null, observer,
      async close() {
        close();
        await closeListener(listener);
        if (preview.recordingListener === listener) preview.recordingListener = undefined;
      },
      ...(generated ? { data: { statePath: join(directory, '.runtime', 'state.json'), seedPath: join(directory, 'seed', 'state.json') } } : {}),
    };
  }

  return {
    async open(projectId: string) {
      return serialize(projectId, async () => ({ previewUrl: (await openSession(projectId)).previewUrl }));
    },
    async recordingTarget(projectId: string, sourceId: string, hostname?: string) {
      return serialize(projectId, async () => {
        const preview = await openSession(projectId, sourceId);
        if (preview.recordingListener?.listening) {
          throw new PlanError('RESOURCE_BUSY', '当前项目已有录制域名正在使用。', 409);
        }
        const listener = hostname ? preview.server.forRecording(hostname) : undefined;
        if (listener) {
          try { await listenRecording(listener); }
          catch {
            await closeListener(listener);
            throw new PlanError('RECORDING_HOST_UNAVAILABLE', '无法监听本机 HTTP 端口 80。请检查是否有其他应用占用端口后重试。', 422, 'hostname');
          }
          if (closing || repository.getProject(projectId)?.currentSourceId !== sourceId) {
            await closeListener(listener);
            throw new PlanError('RESOURCE_BUSY', '录制入口启动期间当前源码或工作台状态已改变，请重试。', 409);
          }
          preview.recordingListener = listener;
        }
        return recordingSession(preview, hostname, listener);
      });
    },
    async rehearsalTarget(projectId: string, sourceId: string, strategy: Preparation['strategy']) {
      return serialize(projectId, async () => {
        if (closing) throw previewUnavailable();
        const stale = () => repository.getProject(projectId)?.currentSourceId !== sourceId;
        if (stale()) throw new PlanError('PLAN_STALE', '自测所用源码已变更。', 409);
        const source = getSource(repository, projectId, sourceId);
        if (!source) sourceUnavailable();
        const current = active.get(projectId);
        const snapshot = strategy === 'keep' && current?.sourceId === sourceId ? current : undefined;
        const preview = await startPreview(repository, source, snapshot);
        if (closing || stale()) {
          await dispose(preview.directory, preview.server);
          throw new PlanError('PLAN_STALE', '自测准备期间工作台状态或源码已变更。', 409);
        }
        const target = recordingSession(preview);
        const failedRequests: string[] = [];
        preview.server.on('request', (request, response) => {
          const path = request.url?.split('?')[0];
          if (!path || !/^\/api\/[a-z0-9/_-]{1,180}$/i.test(path) || path === '/api/health') return;
          response.once('finish', () => {
            if (response.statusCode < 400) return;
            failedRequests.push(`${request.method} ${path} HTTP ${response.statusCode}`);
            if (failedRequests.length > 8) failedRequests.shift();
          });
        });
        let disposing: Promise<void> | undefined;
        const close = () => disposing ??= target.close().then(() => dispose(preview.directory, preview.server))
          .finally(() => rehearsals.delete(close));
        rehearsals.add(close);
        return { ...target, close, takeFailedRequests: () => failedRequests.splice(0) };
      });
    },
    async retire(projectId: string, force = false) {
      if (closing) return;
      await serialize(projectId, async () => {
        if (force || active.get(projectId)?.sourceId !== repository.getProject(projectId)?.currentSourceId) await stop(projectId);
      });
    },
    async close() {
      closing = true;
      await Promise.allSettled(pending.values());
      await Promise.all([...rehearsals].map((close) => close()).concat([...active.keys()].map(stop)));
    },
  };
}
