import { spawn, execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { AiTaskError } from '../../dist-server/ai/contracts.js';
import { findAcpExecutable } from '../../dist-server/ai/acp-executable.js';

const exec = promisify(execFile);
const runtimeEnv = /^(path|pathext|systemroot|windir|comspec|temp|tmp|tmpdir|home|userprofile|appdata|localappdata|programdata|xdg_config_home|xdg_cache_home|xdg_data_home|lang|lc_.*|https?_proxy|no_proxy|ssl_cert_(file|dir)|node_extra_ca_certs|codebuddy_code_git_bash_path)$/i;

export async function launchAcpAgent(agent, connection, cwd, task = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => runtimeEnv.test(key)));
  if (connection.kind === 'api-key') {
    env.STUDIO_PI_SESSION = JSON.stringify({ connection, ...task });
    return { command: process.execPath, args: [fileURLToPath(new URL('./pi-worker.mjs', import.meta.url))], env };
  }
  const { command, args } = await findAcpExecutable(agent, { override: connection.executablePath });
  if (agent.id === 'codex-acp') {
    env.INITIAL_AGENT_MODE = task.readOnly ? 'read-only' : 'workspace-write';
    const codexPath = process.env.DEMO_STUDIO_CODEX || await existingWindowsCodex(args[0], cwd, env);
    if (codexPath) env.CODEX_PATH = codexPath;
    if (process.env.CODEX_HOME) env.CODEX_HOME = process.env.CODEX_HOME;
  }
  const method = agent.auth.find(({ id }) => id === connection.authMethod) ?? agent.auth[0];
  if (method.env && connection.credential) env[method.env] = connection.credential;
  const versionArgs = [...args, '--version'];
  let version;
  try {
    const { stdout } = await exec(command, versionArgs, { cwd, env, timeout: 5000, maxBuffer: 32768, windowsHide: true });
    version = stdout.match(/\b\d+\.\d+\.\d+(?:-[\w.-]+)?\b/)?.[0];
    if (version && env.CODEX_PATH) {
      const native = await exec(env.CODEX_PATH, ['--version'], { cwd, env, timeout: 5000, maxBuffer: 32768, windowsHide: true });
      const nativeVersion = native.stdout.match(/\b\d+\.\d+\.\d+(?:-[\w.-]+)?\b/)?.[0];
      if (!nativeVersion) throw new Error('Codex 未报告版本。');
      version += '+codex.' + nativeVersion;
    }
  } catch (error) {
    if (agent.id === 'workbuddy' && /requires git-bash/i.test(String(error.stderr))) {
      throw new AiTaskError('CONNECTION_UNAVAILABLE', 'WorkBuddy Code CLI 找不到 Git Bash。请安装 Git for Windows，或配置 CODEBUDDY_CODE_GIT_BASH_PATH。');
    }
    throw new AiTaskError('CONNECTION_UNAVAILABLE', 'CLI 版本检测失败。' + agent.guide);
  }
  if (!version) throw new AiTaskError('CONNECTION_UNAVAILABLE', 'CLI 未报告可识别的版本。');
  return { command, args: [...args, ...agent.args], env, version };
}

async function existingWindowsCodex(bridgeEntry, cwd, env) {
  if (process.platform !== 'win32') return null;
  try {
    const requireFromBridge = createRequire(bridgeEntry ?? import.meta.url);
    const codex = createRequire(requireFromBridge.resolve('@openai/codex/package.json'));
    codex.resolve('@openai/codex-win32-' + process.arch + '/package.json');
    return null;
  } catch {
    const script = fileURLToPath(new URL('../../scripts/find-codex.ps1', import.meta.url));
    const result = await exec('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script],
      { cwd, env, timeout: 5000, maxBuffer: 32768, windowsHide: true }).catch(() => null);
    return result?.stdout.trim() || null;
  }
}

export async function stopAcpProcess(child) {
  if (!child.pid) return true;
  if (process.platform === 'win32') {
    if (child.exitCode !== null || child.signalCode !== null) return false;
    try {
      await exec('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { timeout: 5000, windowsHide: true });
      return true;
    } catch {
      child.kill();
      return false;
    }
  }
  try {
    process.kill(-child.pid, 'SIGKILL');
    return true;
  } catch (error) {
    return error.code === 'ESRCH';
  }
}

export function spawnAcpProcess(launch, cwd) {
  return spawn(launch.command, launch.args, {
    cwd, env: launch.env, windowsHide: true, detached: process.platform !== 'win32',
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}
