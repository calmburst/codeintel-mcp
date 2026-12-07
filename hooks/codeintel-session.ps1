# Самостоятельный SessionStart-хук codeintel (для Claude Code и Codex — один контракт additionalContext).
# Эмитит cached-статус индекса без filesystem/vector scan, наличие инструмента, живость/авто-старт шлюза.
# Авто-старт шлюза — opt-in через CODEINTEL_GATEWAY_AUTOSTART=1 (иначе только статус, без поднятия демона).
# Не ломает гейты syntax-check/regression-guard/precommit (это отдельные хуки; здесь — только чтение статуса).
$ErrorActionPreference = 'SilentlyContinue'

try {
    if (-not (Get-Command codeintel -ErrorAction SilentlyContinue)) { exit 0 }
    $ciArgs = @('hook', '--quick')
    if ($env:CODEINTEL_GATEWAY_AUTOSTART -ne '1') { $ciArgs += '--no-gateway' }
    $out = & codeintel @ciArgs 2>$null
    if ($LASTEXITCODE -ne 0) { exit 0 }
    $context = ($out -split "`r?`n" | Where-Object { $_ }) -join [Environment]::NewLine
    if ($context) {
        @{ hookSpecificOutput = @{ hookEventName = 'SessionStart'; additionalContext = $context } } | ConvertTo-Json -Depth 5 -Compress
    }
} catch { }
exit 0
