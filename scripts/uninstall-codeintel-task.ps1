param(
    [string]$TaskPath = '\CodeIntel\',
    [string]$TaskName = 'CodeIntel Supervisor'
)

$ErrorActionPreference = 'Stop'

$task = Get-ScheduledTask -TaskPath $TaskPath -TaskName $TaskName -ErrorAction SilentlyContinue
if ($task) {
    Stop-ScheduledTask -TaskPath $TaskPath -TaskName $TaskName -ErrorAction SilentlyContinue
    Unregister-ScheduledTask -TaskPath $TaskPath -TaskName $TaskName -Confirm:$false
    Write-Host "Removed scheduled task: $TaskPath$TaskName"
} else {
    Write-Host "Scheduled task not found: $TaskPath$TaskName"
}
