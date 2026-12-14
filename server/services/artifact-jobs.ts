import { randomUUID } from 'node:crypto';
import { rm, writeFile } from 'node:fs/promises';
import { attachmentType, AttachmentError, createAttachmentExtractor, maxAttachmentBytes } from '../attachments.js';
import type { ArtifactRecord, StudioRepository, TaskRecord } from '../store/repository.js';

// 持有实例锁后才可判定提取进程已丢失。原件独立保存，只有成功的提取才进入材料索引。
export function recoverAttachmentExtractions(repository: StudioRepository) {
  repository.transaction((tx) => {
    for (const task of tx.listActiveTasks()) {
      if (task.kind !== 'build' || task.phase !== 'extract') continue;
      const endedAt = new Date().toISOString();
      const error = { code: 'WORKER_LOST', message: '工作台重启中断了附件提取，原件已保留，请重新上传。', retryable: true };
      tx.saveTask({ ...task, state: 'interrupted', phase: 'interrupted', waitingInput: null, endedAt, error });
      tx.appendEvent({ taskId: task.id, type: 'task.interrupted', payload: error, createdAt: endedAt });
    }
  });
}

export function createArtifactJobs(repository: StudioRepository) {
  const extract = createAttachmentExtractor(repository);
  const jobs = new Map<string, Promise<void>>();
  function finish(task: TaskRecord, state: 'succeeded' | 'failed' | 'cancelled', payload: Record<string, unknown>) {
    const now = new Date().toISOString();
    repository.transaction((tx) => {
      tx.saveTask({ ...task, state, endedAt: now, ...(state === 'succeeded' ? { result: payload } : { error: payload }) });
      tx.appendEvent({ taskId: task.id, type: 'task.' + state, payload, createdAt: now });
    });
  }
  function assertIdle(tx: StudioRepository, projectId: string) {
    if (tx.listActiveTasks(projectId).length) {
      throw new AttachmentError('RESOURCE_BUSY', '项目已有任务正在执行。', 409);
    }
  }
  function track(taskId: string, execute: () => Promise<void>) {
    const job = execute().finally(() => jobs.delete(taskId));
    jobs.set(taskId, job);
    void job.catch(() => {});
  }
  return {
    async upload(projectId: string, name: string, mime: string, bytes: Uint8Array) {
      const type = attachmentType(name, mime);
      if (bytes.byteLength > maxAttachmentBytes) throw new AttachmentError('LIMIT_EXCEEDED', '附件超过 20 MiB 限制。', 413);
      if (!repository.getProject(projectId)) throw new AttachmentError('VALIDATION_FAILED', '未找到项目。', 404);
      const now = new Date().toISOString();
      const taskId = 't-' + randomUUID();
      const artifactId = 'a-' + randomUUID();
      const task: TaskRecord = {
        id: taskId, projectId, kind: 'build', state: 'queued', phase: 'extract',
        input: { artifactId }, requestId: taskId, request: { operation: 'extract', artifactId }, createdAt: now,
      };
      const artifact: ArtifactRecord = {
        id: artifactId, projectId, taskId, kind: 'attachment', relativePath: 'attachments/' + artifactId + type.extension,
        state: 'available', mime: type.mime, bytes: bytes.byteLength, createdAt: now, metadata: { name },
      };
      const path = repository.getNewArtifactPath(projectId, artifact.relativePath);
      await writeFile(path, bytes, { flag: 'wx' });
      try {
        repository.transaction((tx) => {
          assertIdle(tx, projectId);
          tx.saveTask(task);
          tx.registerArtifact(artifact);
          tx.appendEvent({ taskId, type: 'task.started', payload: { state: 'queued' }, createdAt: now });
          tx.appendEvent({ taskId, type: 'artifact.created', payload: { artifactId, kind: 'attachment' }, createdAt: now });
        });
      } catch (error) {
        await rm(path, { force: true });
        throw error;
      }
      track(taskId, async () => {
        const running = { ...task, state: 'running', startedAt: new Date().toISOString() } as const;
        repository.saveTask(running);
        let result: { state: 'succeeded' | 'failed'; payload: Record<string, unknown> };
        try {
          const extracted = await extract(artifact);
          result = { state: 'succeeded', payload: { artifactId, sourceCount: extracted.sourceRefs.length } };
        } catch (error) {
          const failure = error instanceof AttachmentError ? error : new AttachmentError('VALIDATION_FAILED', '无法读取附件原文。', 422);
          result = { state: 'failed', payload: { code: failure.code, message: failure.message, retryable: false } };
        }
        if (repository.getTask(taskId)?.state === 'cancelling') {
          finish(running, 'cancelled', { code: 'TASK_CANCELLED', message: '附件提取已停止。', retryable: false });
        } else {
          finish(running, result.state, result.payload);
        }
      });
      return { artifactId, taskId, extractionState: 'pending' };
    },
    cancel(task: TaskRecord) {
      if (!jobs.has(task.id)) return false;
      if (task.state !== 'cancelling') {
        repository.transaction((tx) => {
          tx.saveTask({ ...task, state: 'cancelling' });
          tx.appendEvent({ taskId: task.id, type: 'task.phase', payload: { phase: 'cancelling' }, createdAt: new Date().toISOString() });
        });
      }
      return true;
    },
    async close() { await Promise.allSettled(jobs.values()); },
  };
}
