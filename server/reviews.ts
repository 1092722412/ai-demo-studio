import { randomUUID } from 'node:crypto';
import { activeMediaStates, availableFile } from './media.js';
import { planObject, PlanError } from './plans.js';
import type { ReviewRecord, StudioRepository } from './store/repository.js';

export function createReviewService(repository: StudioRepository) {
  function video(tx: StudioRepository, projectId: string, id: string) {
    const file = availableFile(tx, projectId, id);
    if (file?.artifact.kind !== 'video') throw new PlanError('VALIDATION_FAILED', '本项目的成片不可用。', 404, 'videoArtifactId');
    return file.artifact;
  }
  return {
    list(projectId: string, videoArtifactId: string) {
      video(repository, projectId, videoArtifactId);
      return repository.listReviews(projectId, videoArtifactId);
    },
    saveReview(projectId: string, body: unknown) {
      const values = planObject(body);
      const { videoArtifactId, decision, timeMs, comment = '' } = values ?? {};
      if (typeof videoArtifactId !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(videoArtifactId)) {
        throw new PlanError('VALIDATION_FAILED', '请指定要审核的成片。', 422, 'videoArtifactId');
      }
      if (decision !== 'comment' && decision !== 'accepted' && decision !== 'changes_requested') {
        throw new PlanError('VALIDATION_FAILED', '审片决定无效。', 422, 'decision');
      }
      if (typeof comment !== 'string' || comment.length > 4000 || (decision !== 'accepted' && !comment.trim())) {
        throw new PlanError('VALIDATION_FAILED', '请输入最多 4000 字的审片意见。', 422, 'comment');
      }
      return repository.transaction((tx) => {
        const artifact = video(tx, projectId, videoArtifactId);
        const duration = planObject(artifact.metadata)?.durationMs;
        let position: number | null = null;
        if (timeMs !== undefined && timeMs !== null) {
          if (typeof timeMs !== 'number' || !Number.isSafeInteger(timeMs) || timeMs < 0 ||
              typeof duration !== 'number' || timeMs > duration) {
            throw new PlanError('VALIDATION_FAILED', '评论时间点超出成片范围。', 422, 'timeMs');
          }
          position = timeMs;
        }
        const project = tx.getProject(projectId)!;
        const current = project.currentVideoId === videoArtifactId;
        if (decision === 'accepted' && !current) throw new PlanError('REVIEW_STALE', '成片已更新，请播放并审核当前成片。', 409);
        if (decision === 'accepted' && tx.listTasks(projectId).some((task) => activeMediaStates.has(task.state) &&
          (task.kind !== 'ai' || task.purpose !== 'discuss'))) {
          throw new PlanError('RESOURCE_BUSY', '请等待当前项目任务结束后再通过成片。', 409);
        }
        const review: ReviewRecord = { id: 'v-' + randomUUID(), projectId, videoArtifactId, decision,
          timeMs: position, comment: comment.trim(), createdAt: new Date().toISOString() };
        tx.saveReview(review);
        if (decision === 'accepted' || (decision === 'changes_requested' && current && project.stage === 'delivered')) {
          tx.updateProject({ ...project, stage: decision === 'accepted' ? 'delivered' : 'review', updatedAt: review.createdAt });
        }
        return review;
      });
    },
  };
}
