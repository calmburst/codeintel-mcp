param(
    [string]$Root = (Get-Location).Path,
    [string]$GatewayRoot = (Split-Path -Parent $PSScriptRoot),
    [int]$Port = 7077,
    [string]$TaskPath = '\CodeIntel\',
    [string]$TaskName = 'CodeIntel Supervisor'
)

$ErrorActionPreference = 'Continue'

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$RepoDir = Split-Path -Parent $ScriptDir
$LogDir = Join-Path $RepoDir 'logs'

Write-Host '== Scheduled task =='
Get-ScheduledTask -TaskPath $TaskPath -TaskName $TaskName -ErrorAction SilentlyContinue | Select-Object TaskPath,TaskName,State | Format-List
Get-ScheduledTaskInfo -TaskPath $TaskPath -TaskName $TaskName -ErrorAction SilentlyContinue | Select-Object LastRunTime,LastTaskResult,NextRunTime,NumberOfMissedRuns | Format-List

Write-Host '== Gateway health =='
try {
    Invoke-RestMethod -Uri "http://127.0.0.1:$Port/live" -TimeoutSec 3 | ConvertTo-Json -Depth 8
} catch {
    Write-Host "health failed: $($_.Exception.Message)"
}

Write-Host '== Ollama health =='
try {
    Invoke-RestMethod -Uri 'http://127.0.0.1:11434/api/version' -TimeoutSec 5 | ConvertTo-Json -Depth 5
} catch {
    Write-Host "ollama health failed: $($_.Exception.Message)"
}

Write-Host '== Port owner =='
$conn = Get-NetTCPConnection -LocalAddress 127.0.0.1 -LocalPort $Port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
if ($conn) {
    Get-CimInstance Win32_Process -Filter "ProcessId=$($conn.OwningProcess)" | Select-Object ProcessId,ParentProcessId,Name,CommandLine | Format-List
} else {
    Write-Host "no listener on 127.0.0.1:$Port"
}

Write-Host '== CodeIntel index =='
$statusRoot = $Root
$indexStatus = codeintel index_status --root $statusRoot --no-refresh --json | ConvertFrom-Json
if (-not $indexStatus.initialized) {
    $statusRoot = $GatewayRoot
    $indexStatus = codeintel index_status --root $statusRoot --no-refresh --json | ConvertFrom-Json
}
$indexStatus | ConvertTo-Json -Depth 8

Write-Host '== Latest logs =='
Get-ChildItem -LiteralPath $LogDir -File -ErrorAction SilentlyContinue |
    Sort-Object LastWriteTime -Descending |
    Select-Object -First 10 Name,Length,LastWriteTime |
    Format-Table -AutoSize
