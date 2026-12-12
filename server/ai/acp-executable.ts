import { constants } from 'node:fs';
import { access, readFile, realpath, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { basename, delimiter, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { AcpAgent } from './agent-registry.js';
import { AiTaskError } from './contracts.js';

const require = createRequire(import.meta.url);

export async function findAcpExecutable(agent: AcpAgent, { override, localOnly = false }: {
  override?: string; localOnly?: boolean;
} = {}) {
  const windows = process.platform === 'win32';
  const allowed = windows ? [agent.command + '.exe', agent.command + '.cmd'] : [agent.command];
  const pathValue = Object.entries(process.env).find(([key]) => key.toLowerCase() === 'path')?.[1] ?? '';
  const folders = pathValue.split(delimiter).map((folder) => windows ? folder.trim().replace(/^"(.*)"$/, '$1') : folder);
  if (windows && process.env.APPDATA && isAbsolute(process.env.APPDATA)) folders.push(join(process.env.APPDATA, 'npm'));
  const acceptedFolder = windows && localOnly ? (folder: string) => /^[a-z]:[/\\]/i.test(folder) : isAbsolute;
  if (agent.id === 'codex-acp') {
    let entry: string | undefined;
    try { entry = require.resolve('@agentclientprotocol/codex-acp'); } catch { /* 可继续查找本机安装的桥接。 */ }
    if (entry && (!override || (isAbsolute(override) && resolve(override) === entry)) && await accessibleFile(entry, constants.R_OK)) {
      return { executablePath: entry, command: process.execPath, args: [entry] };
    }
  }
  const candidates = override ? [override] : [...new Set(folders.filter(acceptedFolder).map((folder) => resolve(folder)))]
    .flatMap((folder) => allowed.map((name) => join(folder, name)));

  let invalidShim = false;
  for (const candidate of candidates) {
    const name = basename(candidate);
    if (!isAbsolute(candidate) || !allowed.includes(windows ? name.toLowerCase() : name)) continue;
    const executablePath = resolve(candidate);
    if (!await accessibleFile(executablePath, constants.X_OK)) continue;
    if (windows && extname(executablePath).toLowerCase() === '.cmd') {
      const target = await resolveNpmEntry(agent, executablePath);
      if (target) return { executablePath, command: process.execPath, args: [target] };
      invalidShim = true;
      continue;
    }
    return { executablePath, command: executablePath, args: [] };
  }

  const detail = invalidShim ? '无法识别官方 npm 启动入口，请指定 CLI 的原生可执行文件。'
    : '未找到 ' + agent.name + '。' + agent.guide;
  throw new AiTaskError('CONNECTION_UNAVAILABLE', detail);
}

async function accessibleFile(path: string, mode: number) {
  try {
    if (!(await stat(path)).isFile()) return false;
    await access(path, mode);
    return true;
  } catch {
    return false;
  }
}

async function resolveNpmEntry(agent: AcpAgent, shim: string) {
  if (!agent.npmEntry) return null;
  try {
    const location = dirname(shim);
    const modules = basename(location).toLowerCase() === '.bin' ? dirname(location) : join(location, 'node_modules');
    const packageRoot = await realpath(join(modules, agent.npmEntry));
    const manifest = JSON.parse(await readFile(join(packageRoot, 'package.json'), 'utf8'));
    const entry = typeof manifest?.bin === 'string' ? manifest.bin : manifest?.bin?.[agent.command];
    if (manifest?.name !== agent.npmEntry || typeof entry !== 'string' || !entry) return null;
    const target = resolve(packageRoot, entry);
    if (!isWithinPackage(packageRoot, target)) return null;
    const realTarget = await realpath(target);
    return isWithinPackage(packageRoot, realTarget) && await accessibleFile(realTarget, constants.R_OK) ? realTarget : null;
  } catch {
    return null;
  }
}

function isWithinPackage(packageRoot: string, target: string) {
  const fromRoot = relative(packageRoot, target);
  return fromRoot !== '' && !isAbsolute(fromRoot) && fromRoot !== '..' && !fromRoot.startsWith('..' + sep);
}
