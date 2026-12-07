param(
    [string]$Root = (Get-Location).Path,
    [string]$GatewayRoot = (Split-Path -Parent $PSScriptRoot),
    [int]$Port = 7077,
    [int]$RestartDelaySeconds = 5,
    [int]$HealthIntervalSeconds = 15,
    [int]$GatewayHealthTimeoutSeconds = 2,
    [int]$GatewayFailureThreshold = 3,
    [int]$OllamaHealthTimeoutSeconds = 5,
    [int]$OllamaFailureThreshold = 3,
    [switch]$NoReindex,
    [switch]$Once
)

. (Join-Path $PSScriptRoot 'codeintel-path-boundary.ps1')
$ErrorActionPreference = 'Continue'
if ([Environment]::GetEnvironmentVariable('CODEINTEL_START_OLLAMA', 'User') -eq '0') { $env:CODEINTEL_START_OLLAMA = '0' }

if ($GatewayHealthTimeoutSeconds -lt 1) { throw 'GatewayHealthTimeoutSeconds must be at least 1' }
if ($GatewayFailureThreshold -lt 1) { throw 'GatewayFailureThreshold must be at least 1' }
if ($OllamaHealthTimeoutSeconds -lt 1) { throw 'OllamaHealthTimeoutSeconds must be at least 1' }
if ($OllamaFailureThreshold -lt 1) { throw 'OllamaFailureThreshold must be at least 1' }

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$RepoDir = Split-Path -Parent $ScriptDir
$LogDir = Join-Path $RepoDir 'logs'
New-Item -ItemType Directory -Force -Path $LogDir | Out-Null

$SupervisorLog = Join-Path $LogDir 'supervisor.log'
$script:LastGatewayHealthError = $null
$script:LastOllamaHealthError = $null

function Write-Log {
    param([string]$Message)
    "$(Get-Date -Format o) $Message" | Tee-Object -FilePath $SupervisorLog -Append | Out-Null
}

function Notify-CodeIntelError {
    param([string]$Message)
    Write-Log "notify: $Message"
    $msg = Get-Command msg.exe -ErrorAction SilentlyContinue
    if ($msg) {
        & $msg.Source $env:USERNAME "CodeIntel: $Message" 2>$null | Out-Null
    }
}

function Test-HttpHealth {
    try {
        $health = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/live" -TimeoutSec $GatewayHealthTimeoutSeconds
        $listener = Get-PortOwner
        if ($health.ok -ne $true -or $health.port -ne $Port -or -not $listener -or $health.pid -ne $listener.Id) {
            $script:LastGatewayHealthError = 'liveness response does not match the listener'
            return $false
        }
        $script:LastGatewayHealthError = $null
        return $true
    } catch {
        $script:LastGatewayHealthError = $_.Exception.Message
        return $false
    }
}

function Test-OllamaHealth {
    try {
        $r = Invoke-RestMethod -Uri 'http://127.0.0.1:11434/api/version' -TimeoutSec $OllamaHealthTimeoutSeconds
        $script:LastOllamaHealthError = $null
        return -not [string]::IsNullOrWhiteSpace([string]$r.version)
    } catch {
        $script:LastOllamaHealthError = $_.Exception.Message
        return $false
    }
}

function Get-PortOwner {
    $conn = Get-NetTCPConnection -LocalAddress 127.0.0.1 -LocalPort $Port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $conn) { return $null }
    return Get-Process -Id $conn.OwningProcess -ErrorAction SilentlyContinue
}

function Start-OllamaIfNeeded {
    if ($env:CODEINTEL_START_OLLAMA -eq '0') { return }
    try {
        if (Test-OllamaHealth) { return }

        $ollama = Get-Command ollama -ErrorAction SilentlyContinue
        if (-not $ollama) {
            Write-Log 'ollama not found; embeddings will degrade to BM25-only'
            return
        }

        $listener = Get-NetTCPConnection -LocalAddress 127.0.0.1 -LocalPort 11434 -State Listen -ErrorAction SilentlyContinue |
            Select-Object -First 1
        if ($listener) {
            Write-Log "ollama API is not healthy but :11434 is still listening pid=$($listener.OwningProcess); duplicate start skipped: $script:LastOllamaHealthError"
            return
        }

        # CodeIntel uses only local models. Cloud recommendations can make /api/tags return 500
        # when ollama.com is unavailable, even though the local server remains healthy.
        if (-not $env:OLLAMA_NO_CLOUD) { $env:OLLAMA_NO_CLOUD = 'true' }

        $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
        $out = Join-Path $LogDir "ollama-$stamp.out.log"
        $err = Join-Path $LogDir "ollama-$stamp.err.log"
        Write-Log "starting ollama serve: $($ollama.Source)"
        Start-Process -FilePath $ollama.Source -ArgumentList @('serve') -WorkingDirectory $Root -WindowStyle Hidden -RedirectStandardOutput $out -RedirectStandardError $err | Out-Null

        for ($i = 0; $i -lt 20; $i++) {
            Start-Sleep -Seconds 1
            if (Test-OllamaHealth) {
                Write-Log 'ollama is healthy'
                return
            }
        }
        Write-Log 'ollama did not become healthy within 20s; reindex may run BM25-only'
    } catch {
        Write-Log "ollama start failed: $($_.Exception.Message)"
    }
}

function Stop-UnresponsiveOwnedGateway {
    $process = $script:OwnedGateway
    if (-not $process -or $process.HasExited) { return }
    if (Test-HttpHealth) { return }
    $listener = Get-PortOwner
    if (-not $listener -or $listener.Id -ne $process.Id -or $listener.StartTime -ne $process.StartTime) { return }
    try {
        Write-Log "terminating unresponsive supervisor-owned gateway pid=$($process.Id)"
        $process.Kill()
        if (-not $process.WaitForExit(5000)) { throw 'gateway did not exit within five seconds' }
        $deadline = [DateTime]::UtcNow.AddSeconds(5)
        while ((Get-PortOwner) -and [DateTime]::UtcNow -lt $deadline) { Start-Sleep -Milliseconds 100 }
    } catch { Write-Log "could not terminate owned gateway: $($_.Exception.Message)" }
}

function Start-Gateway {
    if (Test-HttpHealth) {
        $owner = Get-PortOwner
        if ($owner) { Write-Log "gateway already healthy on :$Port pid=$($owner.Id)" }
        else { Write-Log "gateway already healthy on :$Port" }
        return $true
    }

    $owner = Get-PortOwner
    if ($owner) {
        $message = "port $Port is occupied by PID $($owner.Id) ($($owner.ProcessName)) but /live is not OK"
        Write-Log $message
        return $false
    }

    $node = Get-Command node -ErrorAction Stop
    $gateway = Join-Path $RepoDir 'bin\codeintel-gateway.mjs'
    $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
    $out = Join-Path $LogDir "gateway-$stamp.out.log"
    $err = Join-Path $LogDir "gateway-$stamp.err.log"

    $nodeOptions = [string]$env:NODE_OPTIONS
    if ($nodeOptions -notmatch '(?:--no-warnings|--disable-warning(?:=|\s+)ExperimentalWarning)') {
        $nodeOptions = ($nodeOptions + ' --disable-warning=ExperimentalWarning').Trim()
    }
    $envBlock = @{
        CODEINTEL_PROJECT = $GatewayRoot
        CODEINTEL_GATEWAY_PORT = [string]$Port
        CODEINTEL_LOG = $(if ($env:CODEINTEL_LOG) { $env:CODEINTEL_LOG } else { 'info' })
        NODE_OPTIONS = $nodeOptions
    }
    foreach ($key in $envBlock.Keys) { [Environment]::SetEnvironmentVariable($key, $envBlock[$key], 'Process') }

    Write-Log "starting gateway: $($node.Source) $gateway gatewayRoot=$GatewayRoot port=$Port"
    $p = Start-Process -FilePath $node.Source -ArgumentList ('"{0}"' -f $gateway) -WorkingDirectory $GatewayRoot -WindowStyle Hidden -PassThru -RedirectStandardOutput $out -RedirectStandardError $err
    if ($script:OwnedGateway) { $script:OwnedGateway.Dispose() }
    $script:OwnedGateway = $p

    for ($i = 0; $i -lt 20; $i++) {
        Start-Sleep -Milliseconds 500
        if (Test-HttpHealth) {
            Write-Log "gateway healthy pid=$($p.Id)"
            return $true
        }
        if ($p.HasExited) {
            Write-Log "gateway exited during start pid=$($p.Id) code=$($p.ExitCode)"
            return $false
        }
    }
    Write-Log "gateway start timed out pid=$($p.Id)"
    return $false
}

function Start-ReindexJob {
    if ($NoReindex -or $env:CODEINTEL_REINDEX_ON_STARTUP -eq '0') {
        Write-Log 'startup reindex disabled'
        return
    }
    $lock = Join-Path $LogDir 'reindex.lock'
    if (Test-CodeIntelReindexLocked $lock) {
        Write-Log 'startup reindex skipped: lock exists'
        return
    }

    # Supervisor/task restart не должен повторно будить десятки проектов и Ollama сразу после
    # успешного прохода. Нулевой интервал по-прежнему можно задать явно через env.
    $minInterval = 60
    if ($env:CODEINTEL_REINDEX_MIN_INTERVAL_MIN -match '^\d+$') {
        $minInterval = [int]$env:CODEINTEL_REINDEX_MIN_INTERVAL_MIN
    }
    if ($minInterval -gt 0) {
        $lastSuccess = Join-Path $LogDir 'last-reindex.json'
        if (Test-Path -LiteralPath $lastSuccess) {
            try {
                $last = Get-Content -LiteralPath $lastSuccess -Raw | ConvertFrom-Json
                $completed = [datetime]$last.completedAt
                $ageMin = ((Get-Date) - $completed).TotalMinutes
                if ($ageMin -lt $minInterval) {
                    Write-Log "startup reindex skipped: last success ${ageMin}min ago (< ${minInterval}min)"
                    return
                }
            } catch {
                Write-Log "last reindex marker ignored: $($_.Exception.Message)"
            }
        }
    }

    $pwsh = Get-Command pwsh -ErrorAction SilentlyContinue
    if (-not $pwsh) {
        Write-Log 'startup reindex skipped: PowerShell 7 (pwsh) is required'
        return
    }
    $script = Join-Path $ScriptDir 'codeintel-reindex-projects.ps1'
    $args = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ('"{0}"' -f $script), '-Root', ('"{0}"' -f ($Root -replace '(\\+)\z', '$1$1')))
    if ($env:CODEINTEL_REINDEX_FULL -eq '1') { $args += '-Full' }
    if ($env:CODEINTEL_REINDEX_NO_EMBED -eq '1') { $args += '-NoEmbed' }
    if ($env:CODEINTEL_REINDEX_EMBED_LIMIT -match '^\d+$' -and [int]$env:CODEINTEL_REINDEX_EMBED_LIMIT -gt 0) {
        $args += @('-EmbedLimit', $env:CODEINTEL_REINDEX_EMBED_LIMIT)
    }

    Write-Log "starting startup reindex worker: $($pwsh.Source)"
    Start-Process -FilePath $pwsh.Source -ArgumentList $args -WorkingDirectory $Root -WindowStyle Hidden | Out-Null
}

Write-Log "supervisor start root=$Root gatewayRoot=$GatewayRoot port=$Port once=$Once"
Start-OllamaIfNeeded
$gatewayReady = Start-Gateway
if (-not $gatewayReady) {
    Write-Log "gateway startup incomplete; supervisor will retry after confirmed liveness failures: $script:LastGatewayHealthError"
}
Start-ReindexJob

if ($Once) { exit 0 }

$ollamaHealthFailures = 0
$gatewayHealthFailures = 0
while ($true) {
    Start-Sleep -Seconds $HealthIntervalSeconds
    if ($env:CODEINTEL_START_OLLAMA -eq '0' -or (Test-OllamaHealth)) {
        if ($ollamaHealthFailures -gt 0) {
            Write-Log "ollama health recovered after $ollamaHealthFailures failed probe(s)"
        }
        $ollamaHealthFailures = 0
    } else {
        $ollamaHealthFailures++
        Write-Log "ollama health probe failed (consecutive=$ollamaHealthFailures threshold=$OllamaFailureThreshold): $script:LastOllamaHealthError"
        if (($ollamaHealthFailures % $OllamaFailureThreshold) -eq 0) {
            Write-Log 'ollama health failure confirmed; attempting recovery'
            Start-OllamaIfNeeded
            if (Test-OllamaHealth) {
                Write-Log 'ollama recovered without supervisor restart'
                $ollamaHealthFailures = 0
            } elseif ($ollamaHealthFailures -eq $OllamaFailureThreshold) {
                Notify-CodeIntelError "ollama is unavailable after $OllamaFailureThreshold probes; automatic recovery failed"
            }
        }
    }
    if (Test-HttpHealth) {
        if ($gatewayHealthFailures -gt 0) {
            Write-Log "gateway liveness recovered after $gatewayHealthFailures failed probe(s)"
        }
        $gatewayHealthFailures = 0
        continue
    }

    $gatewayHealthFailures++
    Write-Log "gateway liveness probe failed (consecutive=$gatewayHealthFailures threshold=$GatewayFailureThreshold): $script:LastGatewayHealthError"
    if (($gatewayHealthFailures % $GatewayFailureThreshold) -ne 0) { continue }

    Write-Log "gateway liveness failure confirmed; rechecking in $RestartDelaySeconds seconds before recovery"
    Start-Sleep -Seconds $RestartDelaySeconds
    if (Test-HttpHealth) {
        Write-Log 'gateway recovered during liveness grace period; restart skipped'
        $gatewayHealthFailures = 0
        continue
    }
    Start-OllamaIfNeeded
    Stop-UnresponsiveOwnedGateway
    if (Start-Gateway) {
        Write-Log 'gateway recovered after confirmed liveness failure'
        $gatewayHealthFailures = 0
        continue
    }
    Write-Log "gateway automatic recovery failed: $script:LastGatewayHealthError"
    if ($gatewayHealthFailures -eq $GatewayFailureThreshold) {
        Notify-CodeIntelError "gateway remains unavailable after automatic recovery: $script:LastGatewayHealthError"
    }
}
