param(
    [string]$Root = (Get-Location).Path,
    [string]$GatewayRoot = (Split-Path -Parent $PSScriptRoot),
    [string]$TaskPath = '\CodeIntel\',
    [string]$TaskName = 'CodeIntel Supervisor'
)

$ErrorActionPreference = 'Stop'

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$Supervisor = Join-Path $ScriptDir 'codeintel-supervisor.ps1'
if (-not (Test-Path -LiteralPath $Supervisor)) { throw "missing supervisor script: $Supervisor" }

$pwsh = Get-Command pwsh -ErrorAction SilentlyContinue
if (-not $pwsh) { $pwsh = Get-Command powershell -ErrorAction Stop }

$arguments = @(
    '-NoProfile',
    '-ExecutionPolicy', 'Bypass',
    '-File', "`"$Supervisor`"",
    '-Root', "`"$Root`"",
    '-GatewayRoot', "`"$GatewayRoot`""
) -join ' '

$action = New-ScheduledTaskAction -Execute $pwsh.Source -Argument $arguments -WorkingDirectory $Root
$trigger = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
$principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet `
    -StartWhenAvailable `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -MultipleInstances IgnoreNew `
    -RestartCount 3 `
    -RestartInterval (New-TimeSpan -Minutes 1) `
    -ExecutionTimeLimit ([TimeSpan]::Zero)

Register-ScheduledTask -TaskPath $TaskPath -TaskName $TaskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null

Write-Host "Installed scheduled task: $TaskPath$TaskName"
Write-Host "Action: $($pwsh.Source) $arguments"
