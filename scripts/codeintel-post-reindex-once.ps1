param(
    [string]$Root = (Get-Location).Path,
    [string]$CleanupRoot,
    [string]$TaskPath = '\CodeIntel\',
    [string]$TaskName = 'CodeIntel Supervisor',
    [int]$TimeoutMinutes = 240
)

. (Join-Path $PSScriptRoot 'codeintel-path-boundary.ps1')
$ErrorActionPreference = 'Continue'

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$RepoDir = Split-Path -Parent $ScriptDir
$LogDir = Join-Path $RepoDir 'logs'
New-Item -ItemType Directory -Force -Path $LogDir | Out-Null

$Stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$LogFile = Join-Path $LogDir "post-reindex-$Stamp.log"
$LockFile = Join-Path $LogDir 'reindex.lock'
$LastSuccessFile = Join-Path $LogDir 'last-reindex.json'

function Write-Log {
    param([string]$Message)
    "$(Get-Date -Format o) $Message" | Tee-Object -FilePath $LogFile -Append | Out-Null
}

function Invoke-CodeIntel {
    param([string[]]$Arguments)
    Write-Log "codeintel $($Arguments -join ' ')"
    $out = & codeintel @Arguments 2>&1
    $exit = $LASTEXITCODE
    foreach ($line in $out) { Write-Log "  $line" }
    if ($exit -ne 0) { throw "codeintel exited with $exit for: $($Arguments -join ' ')" }
    return ($out -join [Environment]::NewLine)
}

try {
    Write-Log "waiting for reindex lock: $LockFile"
    $deadline = (Get-Date).AddMinutes($TimeoutMinutes)
    while ((Get-Date) -lt $deadline) {
        if (-not (Test-CodeIntelReindexLocked $LockFile)) { break }
        Start-Sleep -Seconds 15
    }
    if (Test-CodeIntelReindexLocked $LockFile) { throw "timeout waiting for $LockFile" }

    if ($CleanupRoot -and (Test-Path -LiteralPath $CleanupRoot -PathType Container)) {
        Write-Log "cleanup reindex start: $CleanupRoot"
        Invoke-CodeIntel -Arguments @('reindex', '--root', $CleanupRoot, '--json') | Out-Null
        Invoke-CodeIntel -Arguments @('index_status', '--root', $CleanupRoot, '--no-refresh', '--json') | Out-Null
        Write-Log "cleanup reindex ok: $CleanupRoot"
    }

    @{
        root = $Root
        cleanupRoot = $CleanupRoot
        completedAt = (Get-Date).ToString('o')
        logFile = $LogFile
    } | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $LastSuccessFile -Encoding UTF8 -ErrorAction Stop
    Write-Log "last success marker written: $LastSuccessFile"

    Write-Log "restarting scheduled task: $TaskPath$TaskName"
    Stop-ScheduledTask -TaskPath $TaskPath -TaskName $TaskName -ErrorAction Stop
    Start-Sleep -Seconds 3
    Start-ScheduledTask -TaskPath $TaskPath -TaskName $TaskName -ErrorAction Stop
    Write-Log 'scheduled task restarted'
    exit 0
} catch {
    Write-Log "fatal: $($_.Exception.Message)"
    exit 1
}
