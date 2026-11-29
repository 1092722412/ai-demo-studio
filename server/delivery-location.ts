import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { StudioRepository } from './store/repository.js';

export function openWindowsFolder(directory: string): Promise<void> {
  if (process.platform !== 'win32') return Promise.reject(new Error('此操作需要 Windows。'));
  const explorer = join(process.env.SystemRoot ?? 'C:\\Windows', 'explorer.exe');
  return new Promise((resolve, reject) => {
    // 文件夹路径作为一个参数传给资源管理器，保留路径中的空格和逗号。
    const child = spawn(explorer, [`"${directory}"`], { stdio: 'ignore', windowsVerbatimArguments: true });
    child.once('error', reject);
    child.once('spawn', () => {
      child.unref();
      resolve();
    });
  });
}

export function writePlanExport(repository: StudioRepository, projectId: string, filename: string, contents: string): string {
  const path = repository.getNewArtifactPath(projectId, 'plan/' + filename);
  const temporary = path + '.' + randomUUID() + '.tmp';
  writeFileSync(temporary, contents, { flag: 'wx' });
  try {
    // 使用同目录替换，避免资源管理器显示写了一半的方案文件。
    renameSync(temporary, path);
  } catch (error) {
    try { unlinkSync(temporary); } catch { /* 保留原始错误。 */ }
    throw error;
  }
  return path;
}
