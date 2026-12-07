param(
    [string]$Root = (Get-Location).Path,
    [switch]$Full,
    [switch]$NoEmbed,
    [int]$EmbedLimit = 0,
    [string]$SkipNames = $env:CODEINTEL_REINDEX_SKIP
)

$ErrorActionPreference = 'Continue'

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$RepoDir = Split-Path -Parent $ScriptDir
$LogDir = Join-Path $RepoDir 'logs'
New-Item -ItemType Directory -Force -Path $LogDir -ErrorAction Stop | Out-Null

try {
    [System.Diagnostics.Process]::GetCurrentProcess().PriorityClass = [System.Diagnostics.ProcessPriorityClass]::BelowNormal
} catch { }

$Stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$LogFile = Join-Path $LogDir "reindex-$Stamp.log"
$LockFile = Join-Path $LogDir 'reindex.lock'
$LastSuccessFile = Join-Path $LogDir 'last-reindex.json'
$script:OwnsReindexLock = $false

if (-not $env:CODEINTEL_LOG) {
    $env:CODEINTEL_LOG = 'error'
}

function Write-Log {
    param([string]$Message)
    $line = "$(Get-Date -Format o) $Message"
    $line | Tee-Object -FilePath $LogFile -Append | Out-Null
}

function Remove-StaleLock {
    if (-not (Test-Path -LiteralPath $LockFile)) { return }
    $raw = Get-Content -LiteralPath $LockFile -ErrorAction SilentlyContinue | Select-Object -First 1
    $pidValue = 0
    if ([int]::TryParse([string]$raw, [ref]$pidValue)) {
        $existing = Get-Process -Id $pidValue -ErrorAction SilentlyContinue
        if ($existing) { throw "reindex already running as PID $pidValue" }
    }
    Remove-Item -LiteralPath $LockFile -Force -ErrorAction Stop
}

function Acquire-ReindexLock {
    Remove-StaleLock
    try {
        # CreateNew — атомарный гейт: два одновременных старта не смогут оба считать lock своим.
        $stream = [System.IO.File]::Open($LockFile, [System.IO.FileMode]::CreateNew, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)
    } catch {
        $owner = Get-Content -LiteralPath $LockFile -ErrorAction SilentlyContinue | Select-Object -First 1
        throw "could not acquire reindex lock$(if ($owner) { "; owner=$owner" }): $($_.Exception.Message)"
    }

    $script:OwnsReindexLock = $true
    try {
        $bytes = [System.Text.Encoding]::ASCII.GetBytes([string]$PID)
        $stream.Write($bytes, 0, $bytes.Length)
        $stream.Flush($true)
    } finally {
        $stream.Dispose()
    }
}

function Invoke-CodeIntel {
    param(
        [string[]]$Arguments,
        [switch]$LogOutput
    )
    Write-Log "codeintel $($Arguments -join ' ')"
    $stderrFile = Join-Path ([System.IO.Path]::GetTempPath()) "codeintel-reindex-$PID-$([guid]::NewGuid().ToString('N')).stderr.log"
    try {
        $out = & codeintel @Arguments 2> $stderrFile
        $exit = $LASTEXITCODE
        $err = if (Test-Path -LiteralPath $stderrFile) { @(Get-Content -LiteralPath $stderrFile) } else { @() }
        if ($LogOutput -or $exit -ne 0) {
            foreach ($line in $out) { Write-Log "  stdout: $line" }
            foreach ($line in $err) { Write-Log "  stderr: $line" }
        }
        if ($exit -ne 0) { throw "codeintel exited with $exit for: $($Arguments -join ' ')" }
        return ($out -join [Environment]::NewLine)
    } finally {
        Remove-Item -LiteralPath $stderrFile -Force -ErrorAction SilentlyContinue
    }
}

function ConvertFrom-CodeIntelJson {
    param([string]$Text)
    $json = ($Text -split "`r?`n" | Where-Object { $_ -notmatch '^\s*\[codeintel ' }) -join [Environment]::NewLine
    return $json | ConvertFrom-Json
}

. (Join-Path $PSScriptRoot 'codeintel-path-boundary.ps1')

$DirectoryIdentitySource = @'
const fs = require('node:fs');
const path = process.argv[1];
const stat = fs.lstatSync(path, { bigint: true });
if (!stat.isDirectory() || fs.realpathSync.native(path) !== path) process.exit(1);
process.stdout.write(`${stat.dev}:${stat.ino}`);
'@

function Get-ReindexChild {
    param([string]$Path, [string]$Scope, [string]$ExpectedIdentity)
    $target = Get-CodeIntelOrdinaryPath -Path $Path -Scope $Scope
    if (-not $target -or $target.Depth -ne 1 -or -not $target.Item.PSIsContainer) { return $null }
    $fileId = & $NodeExecutable -e $DirectoryIdentitySource -- $target.FullName 2>$null
    if ($LASTEXITCODE -ne 0 -or $fileId -isnot [string] -or $fileId -notmatch '\A\d+:\d+\z') { return $null }
    $identity = $target.FullName + '|' + $fileId
    if ($ExpectedIdentity -and -not [string]::Equals($ExpectedIdentity, $identity, [StringComparison]::Ordinal)) { return $null }
    return [pscustomobject]@{ FullName = $target.FullName; Identity = $identity }
}

try {
    Acquire-ReindexLock
    $NodeExecutable = (Get-Command node -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source

    $resolvedRoot = (Resolve-Path -LiteralPath $Root).Path
    $base = Get-CodeIntelOrdinaryPath -Path $resolvedRoot -Scope $resolvedRoot
    if (-not $base -or -not $base.Item.PSIsContainer) { throw 'untrusted startup reindex root' }
    $skip = @{}
    if ($SkipNames) {
        foreach ($name in ($SkipNames -split ',')) {
            $trimmed = $name.Trim()
            if ($trimmed) { $skip[$trimmed.ToLowerInvariant()] = $true }
        }
    }

    Write-Log "startup reindex started; root=$resolvedRoot full=$Full noEmbed=$NoEmbed embedLimit=$EmbedLimit"
    $scan = ConvertFrom-CodeIntelJson (Invoke-CodeIntel -Arguments @('catalog_scan', '--root', $resolvedRoot, '--source', 'startup', '--json'))
    Write-Log "catalog_scan ok scanned=$($scan.scanned) added=$($scan.added)"
    $catalogJson = Invoke-CodeIntel -Arguments @('catalog_list', '--root', $resolvedRoot, '--json')
    $catalog = ConvertFrom-CodeIntelJson $catalogJson

    $targets = New-Object System.Collections.Generic.List[object]
    $seen = [System.Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
    foreach ($project in $catalog.projects) {
        $path = [string]$project.root_path
        if (-not $path) { continue }
        $target = Get-ReindexChild -Path $path -Scope $resolvedRoot
        if (-not $target) { continue }
        $canonical = $target.FullName

        $name = Split-Path -Leaf ([System.IO.Path]::GetFullPath($path))
        if ($skip.ContainsKey($name.ToLowerInvariant())) {
            Write-Log "skip project by CODEINTEL_REINDEX_SKIP: $path"
            continue
        }
        if (-not $seen.Add($canonical)) { continue }
        $targets.Add([pscustomobject]@{ Name = $name; Path = $target.FullName; Identity = $target.Identity }) | Out-Null
    }

    Write-Log "targets=$($targets.Count)"
    $projectFailures = 0
    foreach ($target in ($targets | Sort-Object Name)) {
        Write-Log "project start: $($target.Name) $($target.Path)"
        try {
            if (-not (Get-ReindexChild -Path $target.Path -Scope $resolvedRoot -ExpectedIdentity $target.Identity)) { throw 'project target no longer valid' }
            $status = ConvertFrom-CodeIntelJson (Invoke-CodeIntel -Arguments @('index_status', '--root', $target.Path, '--no-refresh', '--json'))
            if (-not $status.initialized) {
                if (-not (Get-ReindexChild -Path $target.Path -Scope $resolvedRoot -ExpectedIdentity $target.Identity)) { throw 'project target no longer valid' }
                $init = ConvertFrom-CodeIntelJson (Invoke-CodeIntel -Arguments @('init', '--root', $target.Path, '--json'))
                Write-Log "init ok: $($target.Name) created=$($init.created) files=$($init.files)"
            }

            $args = @('reindex', '--root', $target.Path, '--source', 'startup', '--json')
            if ($Full) { $args += '--full' }
            if ($NoEmbed) { $args += '--no-embed' }
            if ($EmbedLimit -gt 0) { $args += @('--limit', [string]$EmbedLimit) }
            if (-not (Get-ReindexChild -Path $target.Path -Scope $resolvedRoot -ExpectedIdentity $target.Identity)) { throw 'project target no longer valid' }
            $reindex = ConvertFrom-CodeIntelJson (Invoke-CodeIntel -Arguments $args)
            if (-not (Get-ReindexChild -Path $target.Path -Scope $resolvedRoot -ExpectedIdentity $target.Identity)) { throw 'project target no longer valid' }
            $status = ConvertFrom-CodeIntelJson (Invoke-CodeIntel -Arguments @('index_status', '--root', $target.Path, '--no-refresh', '--json'))
            $embedMode = if ($reindex.embed) { $reindex.embed.mode } else { 'none' }
            $embedded = if ($reindex.embed) { $reindex.embed.embedded } else { 0 }
            Write-Log "project ok: $($target.Name) scanned=$($reindex.scanned) added=$($reindex.added) updated=$($reindex.updated) removed=$($reindex.removed) unchanged=$($reindex.unchanged) skipped=$($reindex.skipped) embedded=$embedded embedMode=$embedMode status=$($status.mode) chunks=$($status.chunks) embeddings=$($status.embeddings)"
        } catch {
            $projectFailures++
            Write-Log "project failed: $($target.Name): $($_.Exception.Message)"
        }
    }

    if ($projectFailures -gt 0) {
        Write-Log "startup reindex failed; failed=$projectFailures succeeded=$($targets.Count - $projectFailures) targets=$($targets.Count)"
        throw "startup reindex failed for $projectFailures of $($targets.Count) projects"
    }

    Write-Log 'startup reindex completed'
    @{
        root = $resolvedRoot
        completedAt = (Get-Date).ToString('o')
        logFile = $LogFile
        targets = $targets.Count
        succeeded = $targets.Count
        failed = 0
    } | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $LastSuccessFile -Encoding UTF8 -ErrorAction Stop
    exit 0
} catch {
    Write-Log "fatal: $($_.Exception.Message)"
    exit 1
} finally {
    if ($script:OwnsReindexLock -and (Test-Path -LiteralPath $LockFile)) {
        $owner = Get-Content -LiteralPath $LockFile -ErrorAction SilentlyContinue | Select-Object -First 1
        if ([string]$owner -eq [string]$PID) {
            Remove-Item -LiteralPath $LockFile -Force -ErrorAction SilentlyContinue
        }
    }
}
