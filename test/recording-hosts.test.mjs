import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { hasRecordingHostsMapping } from '../dist-server/recording-address.js';

const helper = fileURLToPath(new URL('../scripts/recording-hosts.ps1', import.meta.url));
const lease = '01234567-89ab-4cde-8012-3456789abcde';

test('Windows 录制域名覆盖冲突映射并保留其他主机，按字节恢复原内容', { skip: process.platform !== 'win32' }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'studio-hosts-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'hosts');
  const original = Buffer.from('\uFEFF# 原注释\r\n192.0.2.4 Other.test OPS-DEMO.test. # 原行\n::1 ops-demo.test\r\n127.0.0.1 another.test', 'utf8');
  await writeFile(path, original);
  function execute(operation) {
    const script = `$ErrorActionPreference = 'Stop'; . $env:STUDIO_TEST_HOSTS_HELPER; ${operation}`;
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand',
      Buffer.from(script, 'utf16le').toString('base64')], { windowsHide: true, timeout: 15_000, env: { ...process.env,
      STUDIO_TEST_HOSTS_HELPER: helper, STUDIO_TEST_HOSTS_FILE: path, STUDIO_TEST_HOSTS_LEASE: lease,
    } });
  }
  execute(`Update-RecordingHosts $env:STUDIO_TEST_HOSTS_FILE {
    param($text) Set-RecordingHostsMapping $text 'ops-demo.test' $env:STUDIO_TEST_HOSTS_LEASE
  }`);
  const active = await readFile(path, 'utf8');
  assert.ok(hasRecordingHostsMapping(active, 'ops-demo.test'));
  assert.match(active, /192\.0\.2\.4 Other\.test/);
  assert.match(active, /127\.0\.0\.1 another\.test$/);
  const concurrent = Buffer.from('\r\n192.0.2.9 newcomer.test', 'utf8');
  await writeFile(path, Buffer.concat([await readFile(path), concurrent]));
  // 模拟辅助进程中断后的下一次恢复，不需要知道旧租约编号。
  execute('Update-RecordingHosts $env:STUDIO_TEST_HOSTS_FILE { param($text) Restore-RecordingHostsMapping $text }');
  assert.deepEqual(await readFile(path), Buffer.concat([original, concurrent]));

  execute(`
    $Hostname = 'ops-demo.test'; $LeaseId = $env:STUDIO_TEST_HOSTS_LEASE
    $OwnerId = 1; $OwnerStart = 1; $ActiveFile = $env:STUDIO_TEST_HOSTS_FILE + '.active'
    $Port = 12345; $OwnerSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $script:bypass = '<local>;original.test'
    $script:probe = 0
    function Clear-RecordingDns {}
    function Test-RecordingManualProxy { return $true }
    function Read-RecordingProxyBypass { return $script:bypass }
    function Write-RecordingProxyBypass([string] $value) { $script:bypass = $value }
    function Test-RecordingOwner {
      $script:probe++
      if ($script:probe -le 2) { return $true }
      if (![IO.File]::ReadAllText($env:STUDIO_TEST_HOSTS_FILE).Contains('127.0.0.1 ops-demo.test #')) { throw 'Mapping not active.' }
      if ($script:bypass -ne '<local>;original.test;ops-demo.test:12345') { throw 'Proxy rule not active.' }
      $script:bypass += ';concurrent.test'
      return $false
    }
    $result = Invoke-RecordingHosts $env:STUDIO_TEST_HOSTS_FILE ('Local\\StudioHostsTest-' + $PID)
    if ($result -ne 0) { throw ('Lifecycle failed: ' + $result) }
    if ($script:bypass -ne '<local>;original.test;concurrent.test') { throw 'Proxy rule not restored.' }
  `);
  assert.deepEqual(await readFile(path), Buffer.concat([original, concurrent]));
});
