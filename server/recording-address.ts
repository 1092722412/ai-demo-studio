import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { mkdtemp, readFile, rmdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PlanError } from './plans.js';

export const recordingAddressScope = 'recording-address';
const label = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
const hostnamePattern = new RegExp(`^(?:${label}\\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$`);
const hostsMarker = 'AI-DEMO-STUDIO-RECORDING-HOSTS';
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function normalizeRecordingHostname(value: unknown): string | null | undefined {
  if (value === null) return null;
  if (typeof value !== 'string') return undefined;
  const name = value.trim().toLowerCase();
  if (!name) return null;
  return name.length <= 253 && hostnamePattern.test(name) ? name : undefined;
}

export function savedRecordingHostname(values: unknown): string | null {
  const hostname = values && typeof values === 'object' && 'hostname' in values ? values.hostname : null;
  return normalizeRecordingHostname(hostname) ?? null;
}

export function hasRecordingHostsMapping(contents: string, hostname: string): boolean {
  const addresses = new Set<string>();
  for (const line of contents.split(/\r?\n/)) {
    const [address, ...names] = line.split('#', 1)[0].trim().toLowerCase().split(/\s+/);
    if (names.some((name) => name === hostname || name === hostname + '.')) addresses.add(address);
  }
  return addresses.size === 1 && addresses.has('127.0.0.1');
}

export function readSystemHosts() {
  const file = process.platform === 'win32'
    ? join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'drivers', 'etc', 'hosts') : '/etc/hosts';
  return readFile(file, 'utf8');
}

// 只有辅助进程提升权限。工作台以任务文件通知它归还映射，工作台退出时它也会自行恢复。
const launch = String.raw`
$ErrorActionPreference = 'Stop'
try {
    $owner = Get-Process -Id ([int]$env:STUDIO_HOST_OWNER)
    $ownerSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    function Quote([string] $value) { return "'" + $value.Replace("'", "''") + "'" }
    $command = '& ' + (Quote $env:STUDIO_HOST_HELPER) +
        ' -Hostname ' + (Quote $env:STUDIO_HOST_NAME) + ' -LeaseId ' + (Quote $env:STUDIO_HOST_LEASE) +
        ' -OwnerId ' + $owner.Id + ' -OwnerStart ' + $owner.StartTime.ToFileTimeUtc() +
        ' -Port ' + $env:STUDIO_HOST_PORT + ' -OwnerSid ' + (Quote $ownerSid) +
        ' -ActiveFile ' + (Quote $env:STUDIO_HOST_ACTIVE) + '; exit $LASTEXITCODE'
    $encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($command))
    $child = Start-Process -FilePath (Join-Path $PSHOME 'powershell.exe') -Verb RunAs -WindowStyle Hidden -PassThru -ArgumentList @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', $encoded)
    $child.WaitForExit()
    exit $child.ExitCode
} catch { exit 11 }
`;

export async function acquireRecordingHostname(hostname: string, signal: AbortSignal, port: number): Promise<() => Promise<void>> {
  const unavailable = (message: string) => new PlanError('RECORDING_HOST_UNAVAILABLE', message, 422, 'hostname');
  const restoreFailed = () => new PlanError('RECORDING_HOST_RESTORE_FAILED',
    '录制域名或临时代理规则未能恢复。请检查 Windows 的 hosts 和代理例外设置。', 422, 'hostname');
  const read = () => readSystemHosts().catch(() => null);
  if (process.platform !== 'win32') {
    const existing = await read();
    if (existing && !existing.includes(hostsMarker) && hasRecordingHostsMapping(existing, hostname)) return async () => {};
    throw unavailable('临时录制域名需要在 Windows 上使用。');
  }
  if (normalizeRecordingHostname(hostname) !== hostname || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw unavailable('录制域名或本机端口无效。');
  }
  signal.throwIfAborted();

  const directory = await mkdtemp(join(tmpdir(), 'studio-recording-host-'));
  const active = join(directory, 'active');
  const ready = active + '.ready';
  const leaseId = randomUUID();
  const marker = `${hostsMarker} MAP ${leaseId}`;
  let exitCode: number | null | undefined;
  let applied = false;
  try { await writeFile(active, '', { flag: 'wx' }); }
  catch (error) { await rmdir(directory).catch(() => {}); throw error; }
  const helper = fileURLToPath(new URL('../scripts/recording-hosts.ps1', import.meta.url));
  const child = spawn(join(process.env.SystemRoot || 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-Command', launch], { windowsHide: true, stdio: 'ignore', env: { ...process.env,
      STUDIO_HOST_OWNER: String(process.pid), STUDIO_HOST_HELPER: helper, STUDIO_HOST_NAME: hostname,
      STUDIO_HOST_LEASE: leaseId, STUDIO_HOST_ACTIVE: active, STUDIO_HOST_PORT: String(port),
    } });
  child.once('error', () => { exitCode = null; });
  child.once('exit', (code: number | null) => { exitCode = code; });
  child.unref();

  async function release() {
    try { await rm(active, { force: true }); }
    catch { throw restoreFailed(); }
    // 授权窗口尚未响应时，撤掉信号即可让迟到的辅助进程退出，无需等待用户确认。
    if (!applied && !(await read())?.includes(marker)) {
      await rmdir(directory).catch(() => {});
      return;
    }
    const deadline = Date.now() + 12_000;
    while (exitCode === undefined && Date.now() < deadline) await delay(150);
    const contents = await read();
    if (exitCode === undefined || exitCode === 4 || !contents || contents.includes(marker) || contents.includes(`${hostsMarker} RESTORE ${leaseId}`)) {
      throw restoreFailed();
    }
    await rmdir(directory).catch(() => {});
  }

  try {
    const deadline = Date.now() + 120_000;
    while (Date.now() < deadline) {
      signal.throwIfAborted();
      if (exitCode !== undefined) {
        if (exitCode === 4) throw restoreFailed();
        if (exitCode === 5) throw unavailable('无法为录制域名启用临时直连，请检查 Windows 代理设置后重试。');
        if (exitCode === 2) throw unavailable('另一个录制正在使用临时域名，请等该次录制结束后再试。');
        throw unavailable(exitCode === 11 ? 'Windows 未授权配置本次录制域名。请重试并确认系统提示。' : '无法启用本次录制域名。');
      }
      const hosts = await read();
      if (hosts?.includes(marker) && hasRecordingHostsMapping(hosts, hostname) &&
          await readFile(ready, 'utf8').catch(() => null) === leaseId) {
        applied = true;
        // 等操作系统开始使用回环映射后再打开 Edge。
        const answer = await lookup(hostname).catch(() => null);
        signal.throwIfAborted();
        if (answer?.address === '127.0.0.1') return release;
      }
      await delay(150);
    }
    throw unavailable('等待 Windows 启用录制域名超时，请重试。');
  } catch (error) {
    await release();
    throw error;
  }
}
