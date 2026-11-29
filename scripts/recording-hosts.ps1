param(
    [string] $Hostname,
    [string] $LeaseId,
    [int] $OwnerId,
    [long] $OwnerStart,
    [string] $ActiveFile,
    [int] $Port,
    [string] $OwnerSid
)

. (Join-Path $PSScriptRoot 'recording-proxy.ps1')

$hostsEncoding = [Text.Encoding]::GetEncoding(28591)
$hostsMarker = 'AI-DEMO-STUDIO-RECORDING-HOSTS'
$hostsBom = $hostsEncoding.GetString([byte[]]@(239, 187, 191))

function Set-RecordingHostsMapping([string] $Text, [string] $Name, [string] $Id) {
    $prefix = ''
    if ($Text.StartsWith($hostsBom, [StringComparison]::Ordinal)) {
        $prefix = $hostsBom
        $Text = $Text.Substring($hostsBom.Length)
    }
    $lines = [regex]::Split($Text, '(\r\n|\n|\r)')
    $namePattern = '(?i)(?<=\s)' + [regex]::Escape($Name) + '\.?(?=\s|$)'
    for ($i = 0; $i -lt $lines.Length; $i += 2) {
        $line = $lines[$i]
        $entry, $comment = $line -split '#', 2
        $parts = [regex]::Match($entry, '^\s*\S+(?<names>\s+.*)$')
        if (!$parts.Success) { continue }
        $names = $parts.Groups['names']
        $remaining = [regex]::Replace($names.Value, $namePattern, '')
        if ($remaining -ceq $names.Value) { continue }
        $adjusted = if ($remaining.Trim()) { $entry.Substring(0, $names.Index) + $remaining } else { '' }
        if ($null -ne $comment) { $adjusted += '#' + $comment }
        $encoded = [Convert]::ToBase64String($hostsEncoding.GetBytes($line))
        $lines[$i] = "$adjusted # $hostsMarker RESTORE $Id $encoded"
    }
    return $prefix + "127.0.0.1 $Name # $hostsMarker MAP $Id`r`n" + ($lines -join '')
}

function Restore-RecordingHostsMapping([string] $Text, [string] $Id = '') {
    $prefix = ''
    if ($Text.StartsWith($hostsBom, [StringComparison]::Ordinal)) {
        $prefix = $hostsBom
        $Text = $Text.Substring($hostsBom.Length)
    }
    $lines = [regex]::Split($Text, '(\r\n|\n|\r)')
    $leasePattern = if ($Id) { [regex]::Escape($Id) } else { '[0-9a-f-]{36}' }
    for ($i = 0; $i -lt $lines.Length; $i += 2) {
        if ($lines[$i] -cmatch "^127\.0\.0\.1 [a-z0-9.-]+ # $hostsMarker MAP $leasePattern$") {
            $lines[$i] = ''
            if ($i + 1 -lt $lines.Length) { $lines[$i + 1] = '' }
        } elseif ($lines[$i] -cmatch " # $hostsMarker RESTORE $leasePattern ([A-Za-z0-9+/=]+)$") {
            $lines[$i] = $hostsEncoding.GetString([Convert]::FromBase64String($Matches[1]))
        }
    }
    return $prefix + ($lines -join '')
}

function Update-RecordingHosts([string] $Path, [scriptblock] $Transform) {
    for ($attempt = 0; $attempt -lt 10; $attempt++) {
        $pending = $Path + '.studio-' + [Guid]::NewGuid().ToString('N') + '.tmp'
        $backup = $pending + '.bak'
        try {
            $original = $hostsEncoding.GetString([IO.File]::ReadAllBytes($Path))
            if ($original.IndexOf([char]0) -ge 0) { throw 'Unsupported hosts encoding.' }
            $updated = & $Transform $original
            if ($original -ceq $updated) { return $false }
            [IO.File]::WriteAllBytes($pending, $hostsEncoding.GetBytes($updated))
            if ($original -cne $hostsEncoding.GetString([IO.File]::ReadAllBytes($Path))) { throw 'Hosts file changed during update.' }
            [IO.File]::Replace($pending, $Path, $backup)
            return $true
        } catch {
            if ($attempt -eq 9) { throw }
            Start-Sleep -Milliseconds 200
        } finally {
            if ([IO.File]::Exists($pending)) { [IO.File]::Delete($pending) }
            if ([IO.File]::Exists($backup)) { [IO.File]::Delete($backup) }
        }
    }
}

function Test-RecordingOwner {
    $owner = Get-Process -Id $OwnerId -ErrorAction SilentlyContinue
    if (!$owner) { return $false }
    try { return ($owner.StartTime.ToFileTimeUtc() -eq $OwnerStart -and [IO.File]::Exists($ActiveFile)) }
    finally { $owner.Dispose() }
}

function Clear-RecordingDns {
    & (Join-Path ([Environment]::SystemDirectory) 'ipconfig.exe') /flushdns | Out-Null
}

function Invoke-RecordingHosts([string] $Path, [string] $MutexName = 'Global\AIDemoStudioRecordingHosts') {
    $label = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?'
    if ($Hostname.Length -gt 253 -or $Hostname -cnotmatch "^(?:$label\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$" -or
        $LeaseId -cnotmatch '^[0-9a-f-]{36}$' -or $OwnerId -le 0 -or $OwnerStart -le 0 -or !$ActiveFile) { return 3 }
    $mutex = [Threading.Mutex]::new($false, $MutexName)
    $locked = $false
    try {
        try { $locked = $mutex.WaitOne(0) } catch [Threading.AbandonedMutexException] { $locked = $true }
        if (!$locked) { return 2 }
        if (!(Test-RecordingOwner)) { return 0 }
        $ready = $false
        $proxyApplied = $null
        $proxyOriginal = $null
        $proxyRule = "${Hostname}:$Port"
        $readyFile = $ActiveFile + '.ready'
        try {
            $recovered = Update-RecordingHosts $path { param($content) Restore-RecordingHostsMapping $content }
            if (!(Test-RecordingOwner)) {
                if ($recovered) { Clear-RecordingDns }
                return 0
            }
            $null = Update-RecordingHosts $path { param($content) Set-RecordingHostsMapping $content $Hostname $LeaseId }
            $ready = $true
            Clear-RecordingDns
            if ($Port -gt 0 -and $Port -le 65535) {
                if ([Security.Principal.WindowsIdentity]::GetCurrent().User.Value -ne $OwnerSid) { return 5 }
                try {
                    if (Test-RecordingManualProxy) {
                        $proxyOriginal = Read-RecordingProxyBypass
                        $updated = Add-RecordingProxyRule $proxyOriginal $proxyRule
                        if ($updated -cne $proxyOriginal) {
                            $proxyApplied = $updated
                            Write-RecordingProxyBypass $proxyApplied
                            if (((Read-RecordingProxyBypass) -split ';').Trim() -notcontains $proxyRule) { return 5 }
                        }
                    }
                } catch { return 5 }
            }
            [IO.File]::WriteAllText($readyFile, $LeaseId)
            while (Test-RecordingOwner) { Start-Sleep -Milliseconds 200 }
        } catch {
            return 3
        } finally {
            if ($ready) {
                $restoreFailed = $false
                if ($null -ne $proxyApplied) {
                    try {
                        $currentProxy = Read-RecordingProxyBypass
                        $restored = Remove-RecordingProxyRule $currentProxy $proxyRule $proxyOriginal $proxyApplied
                        if ($restored -cne $currentProxy) { Write-RecordingProxyBypass $restored }
                    } catch { $restoreFailed = $true }
                }
                try {
                    $null = Update-RecordingHosts $path { param($content) Restore-RecordingHostsMapping $content $LeaseId }
                    Clear-RecordingDns
                    [IO.File]::Delete($readyFile)
                } catch { $restoreFailed = $true }
                if ($restoreFailed) { exit 4 }
            }
        }
        return 0
    } finally {
        if ($locked) { $mutex.ReleaseMutex() }
        $mutex.Dispose()
    }
}

if ($MyInvocation.InvocationName -ne '.') {
    $ErrorActionPreference = 'Stop'
    exit (Invoke-RecordingHosts (Join-Path ([Environment]::SystemDirectory) 'drivers/etc/hosts'))
}
