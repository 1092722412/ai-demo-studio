import { execFile } from 'node:child_process';
import { Buffer } from 'node:buffer';
import { join } from 'node:path';

export const recordingBrowserScope = 'recording-browser';
export type RecordingBrowser = { browser: 'edge' | 'chrome'; executablePath: string | null };
export type ResolveRecordingBrowser = (settings: RecordingBrowser) => Promise<string | null>;
const executables = { edge: 'msedge.exe', chrome: 'chrome.exe' } as const;

export function parseRecordingBrowser(value: unknown): RecordingBrowser | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const { browser, executablePath } = value as Record<string, unknown>;
  if (browser !== 'edge' && browser !== 'chrome') return;
  if (executablePath === null) return { browser, executablePath };
  if (typeof executablePath !== 'string') return;
  const path = executablePath.trim();
  if (!path) return { browser, executablePath: null };
  if (path.length > 1024 || !/^[a-z]:\\[^<>:"|?*\x00-\x1f/]+$/i.test(path) ||
      path.split('\\').some((part) => part === '.' || part === '..') ||
      path.split('\\').at(-1)?.toLowerCase() !== executables[browser]) return;
  return { browser, executablePath: path };
}

export function savedRecordingBrowser(value: unknown): RecordingBrowser {
  return parseRecordingBrowser(value) ?? { browser: 'edge', executablePath: null };
}

const discover = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Import-Module (Join-Path $PSHOME 'Modules/Microsoft.PowerShell.Security/Microsoft.PowerShell.Security.psd1')
$name = $env:DEMO_STUDIO_BROWSER_EXE
if ($name -eq 'msedge.exe') {
  $vendor = 'Microsoft Corporation'
  $install = 'Microsoft\Edge\Application\msedge.exe'
} else {
  $vendor = 'Google LLC'
  $install = 'Google\Chrome\Application\chrome.exe'
}
if ($env:DEMO_STUDIO_BROWSER_PATH) { $candidates = @($env:DEMO_STUDIO_BROWSER_PATH) }
else {
  $candidates = @(
    foreach ($hive in @('CurrentUser', 'LocalMachine')) {
      foreach ($view in @('Registry64', 'Registry32')) {
        $base = [Microsoft.Win32.RegistryKey]::OpenBaseKey($hive, $view)
        try {
          $key = $base.OpenSubKey("SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\$name")
          if ($key) { try { $key.GetValue('') } finally { $key.Dispose() } }
        } finally { $base.Dispose() }
      }
    }
    foreach ($root in @($env:ProgramW6432, $env:ProgramFiles, [Environment]::GetEnvironmentVariable('ProgramFiles(x86)'), $env:LOCALAPPDATA)) {
      if ($root) { [IO.Path]::Combine($root, $install) }
    }
  )
}
foreach ($candidate in ($candidates | Select-Object -Unique)) {
  if ($candidate -notmatch '^[A-Za-z]:\\' -or [IO.Path]::GetFileName($candidate) -ine $name) { continue }
  try {
    $file = Get-Item -LiteralPath $candidate -ErrorAction Stop
    if ($file.PSIsContainer -or ($file.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $file.VersionInfo.OriginalFilename -ine $name) { continue }
    $signature = Get-AuthenticodeSignature -LiteralPath $file.FullName
    if ($signature.Status -eq 'Valid' -and $signature.SignerCertificate.GetNameInfo('SimpleName', $false) -eq $vendor) {
      [Console]::WriteLine($file.FullName)
      break
    }
  } catch { continue }
}
`;

export const resolveRecordingBrowser: ResolveRecordingBrowser = ({ browser, executablePath }) => {
  if (process.platform !== 'win32') return Promise.resolve(null);
  const powershell = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return new Promise((done) => {
    execFile(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(discover, 'utf16le').toString('base64')], {
      windowsHide: true, timeout: 12_000, encoding: 'utf8', env: { ...process.env,
        DEMO_STUDIO_BROWSER_EXE: executables[browser], DEMO_STUDIO_BROWSER_PATH: executablePath ?? '' },
    }, (error, stdout) => {
      done(error ? null : parseRecordingBrowser({ browser, executablePath: stdout.trim() })?.executablePath ?? null);
    });
  });
};
