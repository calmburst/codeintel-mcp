[CmdletBinding()]
param(
    [string]$Root = (Get-Location).Path,
    [string[]]$Repository,
    [int]$SearchDepth = 6,
    [string]$RunnerTarget = (Join-Path $HOME '.codex\scripts\codeintel-post-commit.ps1'),
    [string]$TemplatePath
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'codeintel-path-boundary.ps1')

$BlockStart = '# >>> CODEINTEL MANDATORY POST-COMMIT >>>'
$BlockEnd = '# <<< CODEINTEL MANDATORY POST-COMMIT <<<'
$GitLineEndings = [char[]]"`r`n"
$GitPathEncoding = [System.Text.UTF8Encoding]::new($false, $true)
$IgnoredDirectoryNames = @(
    '.claude', '.codeintel', '.codex', '.git', '.next', '.nuxt', '.nx', '.output', '.turbo', '.venv', 'build', 'coverage',
    'data', 'debug_logs', 'dist', 'logs', 'node_modules', 'target', 'vendor'
)

function Resolve-FullPath {
    param([string]$Path)
    if (-not $Path) { throw 'path must not be empty' }
    $resolved = Resolve-Path -LiteralPath $Path -ErrorAction Stop
    if ($resolved.Provider.Name -ne 'FileSystem') { throw "expected a file system path: $Path" }
    return [System.IO.Path]::GetFullPath($resolved.ProviderPath)
}

function Read-GitPathPointer {
    param([string]$Path)
    return $GitPathEncoding.GetString([System.IO.File]::ReadAllBytes($Path)).TrimEnd($GitLineEndings)
}

function Get-RepositoryRoot {
    param([string]$Candidate)
    $start = Resolve-CodeIntelOrdinaryPath -Path (Resolve-FullPath -Path $Candidate)
    if (-not $start -or -not $start.Item.PSIsContainer) { throw "unsafe Git path: $Candidate" }
    $verified = $null
    for ($cursor = $start.FullName; $cursor; $cursor = [System.IO.Path]::GetDirectoryName($cursor)) {
        $marker = Get-CodeIntelOrdinaryPath -Path (Join-Path $cursor '.git') -Scope $cursor
        if (-not $marker) { throw "unsafe Git marker: $cursor" }
        if (-not $marker.Item) { continue }
        $gitPath = $marker
        if (-not $marker.Item.PSIsContainer) {
            $content = Read-GitPathPointer -Path $marker.FullName
            if ($content -cnotmatch '\Agitdir: ([^\r\n]+)\z') { throw "invalid Git marker: $cursor" }
            $pointer = [System.IO.Path]::GetFullPath($Matches[1], $cursor)
            $gitPath = Resolve-CodeIntelOrdinaryPath -Path $pointer
            if (-not $gitPath -or -not $gitPath.Item.PSIsContainer) { throw "unsafe Git directory: $cursor" }
        }
        $common = Get-CodeIntelOrdinaryPath -Path (Join-Path $gitPath.FullName 'commondir') -Scope $gitPath.FullName
        if (-not $common) { throw "unsafe common Git marker: $cursor" }
        if ($common.Item) {
            $target = Read-GitPathPointer -Path $common.FullName
            $commonPath = Resolve-CodeIntelOrdinaryPath -Path ([System.IO.Path]::GetFullPath($target, $gitPath.FullName))
            if (-not $commonPath -or -not $commonPath.Item.PSIsContainer) { throw "unsafe common Git directory: $cursor" }
        }
        $verified = $cursor
        break
    }
    if (-not $verified) { throw "not a Git worktree: $Candidate" }
    $root = @(& git -C $verified rev-parse --show-toplevel 2>$null)
    if ($LASTEXITCODE -ne 0 -or $root.Count -ne 1 -or -not $root[0]) {
        throw "not a Git worktree: $Candidate"
    }
    $actual = Resolve-CodeIntelOrdinaryPath -Path ([System.IO.Path]::GetFullPath([string]$root[0]))
    if (-not $actual -or -not [string]::Equals($actual.FullName, $verified, [StringComparison]::Ordinal)) { throw "unexpected Git worktree: $Candidate" }
    return $actual.FullName
}

function Find-GitRepositories {
    param(
        [string]$SearchRoot,
        [int]$MaxDepth
    )

    $queue = [System.Collections.Generic.Queue[object]]::new()
    $queue.Enqueue([pscustomobject]@{ Path = $SearchRoot; Depth = 0 })
    $seen = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::Ordinal)
    $repos = [System.Collections.Generic.List[string]]::new()

    while ($queue.Count -gt 0) {
        $entry = $queue.Dequeue()
        $path = [System.IO.Path]::GetFullPath([string]$entry.Path)
        $allowed = Get-CodeIntelOrdinaryPath -Path $path -Scope $SearchRoot
        if (-not $allowed -or -not $allowed.Item.PSIsContainer -or $allowed.Depth -gt $MaxDepth) { continue }
        $path = $allowed.FullName
        if (-not $seen.Add($path)) { continue }

        $gitMarker = Get-CodeIntelOrdinaryPath -Path (Join-Path $path '.git') -Scope $SearchRoot
        $isRepository = $gitMarker -and $gitMarker.Item
        if ($isRepository) {
            try {
                $repo = Get-CodeIntelOrdinaryPath -Path (Get-RepositoryRoot -Candidate $path) -Scope $SearchRoot
                if ($repo -and [string]::Equals($repo.FullName, $path, [StringComparison]::Ordinal)) { $repos.Add($repo.FullName) }
            } catch { }

            foreach ($worktreeParent in @('.agents\worktrees', '.claude\worktrees', '.worktrees')) {
                $parent = Join-Path $path $worktreeParent
                $branch = Get-CodeIntelOrdinaryPath -Path $parent -Scope $SearchRoot
                if (-not $branch -or -not $branch.Item.PSIsContainer -or $branch.Depth -ge $MaxDepth) { continue }
                foreach ($child in @(Get-ChildItem -LiteralPath $parent -Directory -Force -ErrorAction SilentlyContinue)) {
                    if (($child.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -eq 0) {
                        $queue.Enqueue([pscustomobject]@{ Path = $child.FullName; Depth = $branch.Depth + 1 })
                    }
                }
            }
            if ([int]$entry.Depth -gt 0) { continue }
        }

        if ([int]$entry.Depth -ge $MaxDepth) { continue }
        foreach ($child in @(Get-ChildItem -LiteralPath $path -Directory -Force -ErrorAction SilentlyContinue)) {
            if ($IgnoredDirectoryNames -contains $child.Name) { continue }
            if (($child.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) { continue }
            $queue.Enqueue([pscustomobject]@{ Path = $child.FullName; Depth = [int]$entry.Depth + 1 })
        }
    }

    return @($repos)
}

function Get-PostCommitPath {
    param([string]$RepoRoot)
    $hooks = @(& git -C $RepoRoot rev-parse --path-format=absolute --git-path hooks 2>$null)
    if ($LASTEXITCODE -ne 0 -or $hooks.Count -ne 1 -or -not $hooks[0]) {
        throw "could not resolve hooks path for $RepoRoot"
    }
    return Join-Path ([System.IO.Path]::GetFullPath([string]$hooks[0])) 'post-commit'
}

function Get-RepositoryMetadata {
    param([string]$RepoRoot, [string]$ScanRoot)
    $repo = Resolve-CodeIntelOrdinaryPath -Path $RepoRoot
    if (-not $repo -or -not $repo.Item.PSIsContainer) { return $null }
    $gitDir = @(& git -C $repo.FullName rev-parse --absolute-git-dir 2>$null)
    if ($LASTEXITCODE -ne 0 -or $gitDir.Count -ne 1) { return $null }
    $commonDir = @(& git -C $repo.FullName rev-parse --path-format=absolute --git-common-dir 2>$null)
    if ($LASTEXITCODE -ne 0 -or $commonDir.Count -ne 1) { return $null }
    $gitPath = Resolve-CodeIntelOrdinaryPath -Path ([string]$gitDir[0])
    $common = Resolve-CodeIntelOrdinaryPath -Path ([string]$commonDir[0])
    if (-not $gitPath -or -not $common -or -not $gitPath.Item.PSIsContainer -or -not $common.Item.PSIsContainer) { return $null }
    if ($ScanRoot -and (-not (Get-CodeIntelOrdinaryPath -Path $gitPath.FullName -Scope $ScanRoot) -or
        -not (Get-CodeIntelOrdinaryPath -Path $common.FullName -Scope $ScanRoot))) { return $null }
    $ownMarker = Get-CodeIntelOrdinaryPath -Path (Join-Path $repo.FullName '.git') -Scope $repo.FullName
    if (-not $ownMarker -or -not $ownMarker.Item) { return $null }
    if ($ownMarker.Item.PSIsContainer) {
        if (-not [string]::Equals($gitPath.FullName, $ownMarker.FullName, [StringComparison]::Ordinal) -or
            -not [string]::Equals($common.FullName, $ownMarker.FullName, [StringComparison]::Ordinal)) { return $null }
    } else {
        # A linked worktree's administration directory lives inside the common Git directory.
        # Its backlink must name this worktree's own .git file.
        $linked = Get-CodeIntelOrdinaryPath -Path $gitPath.FullName -Scope (Join-Path $common.FullName 'worktrees')
        $backlink = Get-CodeIntelOrdinaryPath -Path (Join-Path $gitPath.FullName 'gitdir') -Scope $gitPath.FullName
        if (-not $linked -or $linked.Depth -ne 1 -or -not $backlink -or -not $backlink.Item -or $backlink.Item.PSIsContainer) { return $null }
        try { $marker = [System.IO.Path]::GetFullPath((Read-GitPathPointer -Path $backlink.FullName), $gitPath.FullName) }
        catch { return $null }
        $safeMarker = Get-CodeIntelOrdinaryPath -Path $marker -Scope $repo.FullName
        if (-not $safeMarker -or -not [string]::Equals($safeMarker.FullName, (Join-Path $repo.FullName '.git'), [StringComparison]::Ordinal)) { return $null }
    }
    return [pscustomobject]@{ Repo = $repo.FullName; GitDir = $gitPath.FullName; CommonDir = $common.FullName }
}

function Test-HookOwnership {
    param([string]$HookPath, [string]$Scope)
    for ($parent = [System.IO.Path]::GetDirectoryName($HookPath); $parent; $parent = [System.IO.Path]::GetDirectoryName($parent)) {
        if ([string]::Equals($parent, $Scope, [StringComparison]::Ordinal)) { return $true }
        $marker = Get-CodeIntelOrdinaryPath -Path (Join-Path $parent '.git') -Scope $Scope
        $head = Get-CodeIntelOrdinaryPath -Path (Join-Path $parent 'HEAD') -Scope $Scope
        if (-not $marker -or -not $head -or $marker.Item) { return $false }
        if ($head.Item -and -not $head.Item.PSIsContainer) {
            & git rev-parse --resolve-git-dir $parent 2>$null | Out-Null
            if ($LASTEXITCODE -eq 0) { return $false }
        }
    }
    return $false
}

function Test-NoOpHook {
    param([string]$Content)
    $normalized = $Content.Replace("`r`n", "`n")
    $shell = '\A#![ \t]*(?:/bin/(?:sh|bash|dash)|/usr/bin/env[ \t]+(?:sh|bash|dash))[ \t]*'
    return $normalized -cmatch ($shell + '(?:(?:\n[ \t]*)+exit[ \t]+0[ \t]*)?(?:\n[ \t]*)*\z')
}

function Remove-ManagedBlock {
    param([string]$HookPath, [string]$Scope = ([System.IO.Path]::GetPathRoot($HookPath)))

    $result = [ordered]@{ path = [System.IO.Path]::GetFullPath($HookPath); found = $false; changed = $false; deleted = $false }
    $target = Get-CodeIntelOrdinaryPath -Path $result.path -Scope $Scope
    if (-not $target -or -not $target.Item -or $target.Item.PSIsContainer) { return [pscustomobject]$result }

    $bytes = [System.IO.File]::ReadAllBytes($HookPath)
    $existing = [Convert]::ToBase64String($bytes)
    $leading = [BitConverter]::ToString($bytes, 0, [Math]::Min(4, $bytes.Length))
    # Match the longest BOM first. For byte-oriented hooks Latin1 preserves arbitrary bytes.
    $encoding = [System.Text.Encoding]::Latin1
    $offset = 0
    switch -Regex ($leading) {
        '^FF-FE-00-00' { $encoding = [System.Text.UTF32Encoding]::new($false,$false,$true); $offset = 4; break }
        '^00-00-FE-FF' { $encoding = [System.Text.UTF32Encoding]::new($true,$false,$true); $offset = 4; break }
        '^EF-BB-BF' { $offset = 3; break }
        '^FF-FE' { $encoding = [System.Text.UnicodeEncoding]::new($false,$false,$true); $offset = 2; break }
        '^FE-FF' { $encoding = [System.Text.UnicodeEncoding]::new($true,$false,$true); $offset = 2; break }
    }
    $prefix = if ($offset) { $bytes[0..($offset - 1)] } else { @() }
    $body = $encoding.GetString($bytes, $offset, $bytes.Length - $offset)
    $start = [regex]::Escape($BlockStart)
    $end = [regex]::Escape($BlockEnd)
    $markers = [regex]::Matches($body, "(?:\A|(?<=[\r\n]))(?:(?<start>$start)|$end)(?<suffix>[^\r\n]*)(?<newline>\r\n|\n|\r|\z)")
    if ($markers.Count -eq 0) { return [pscustomobject]$result }

    $ranges = [System.Collections.Generic.List[object]]::new()
    $open = -1
    foreach ($marker in $markers) {
        $newline = $marker.Groups['newline'].Value
        if ($marker.Groups['suffix'].Length -or $newline -ceq [string][char]13 -or
            ($marker.Index -gt 0 -and $body[$marker.Index - 1] -eq [char]13)) {
            throw "malformed CodeIntel hook marker in $HookPath"
        }
        if ($marker.Groups['start'].Success) {
            if ($open -ge 0) { throw "nested CodeIntel hook marker in $HookPath" }
            $open = $marker.Index
        } else {
            if ($open -lt 0) { throw "unpaired CodeIntel hook marker in $HookPath" }
            $ranges.Add(@{ start = $open; length = $marker.Index + $marker.Length - $open })
            $open = -1
        }
    }
    if ($open -ge 0) { throw "unclosed CodeIntel hook marker in $HookPath" }
    for ($i = $ranges.Count - 1; $i -ge 0; $i--) {
        $body = $body.Remove($ranges[$i].start, $ranges[$i].length)
    }

    $result.found = $true
    $result.changed = $true
    if (-not (Get-CodeIntelOrdinaryPath -Path $result.path -Scope $Scope) -or
        [Convert]::ToBase64String([System.IO.File]::ReadAllBytes($HookPath)) -cne $existing) {
        throw "hook changed during cleanup: $HookPath"
    }
    if (Test-NoOpHook -Content $body) {
        Remove-Item -LiteralPath $HookPath -Force
        $result.deleted = $true
        return [pscustomobject]$result
    }

    $temp = Join-Path (Split-Path -Parent $HookPath) ([System.IO.Path]::GetRandomFileName())
    $backup = Join-Path (Split-Path -Parent $HookPath) ([System.IO.Path]::GetRandomFileName())
    $committed = $false
    try {
        [System.IO.File]::WriteAllBytes($temp, [byte[]]($prefix + $encoding.GetBytes($body)))
        if (-not $IsWindows) {
            [System.IO.File]::SetUnixFileMode($temp, [System.IO.File]::GetUnixFileMode($HookPath))
        }
        if (-not (Get-CodeIntelOrdinaryPath -Path $result.path -Scope $Scope) -or
            [Convert]::ToBase64String([System.IO.File]::ReadAllBytes($HookPath)) -cne $existing) {
            throw "hook changed during cleanup: $HookPath"
        }
        if ($IsWindows) { [System.IO.File]::Replace($temp, $HookPath, $backup) }
        else { [System.IO.File]::Move($temp, $HookPath, $true) }
        $committed = $true
    } finally {
        if (Test-Path -LiteralPath $temp) { Remove-Item -LiteralPath $temp -Force }
        if ($committed -and (Test-Path -LiteralPath $backup)) { Remove-Item -LiteralPath $backup -Force }
    }
    return [pscustomobject]$result
}

function Resolve-TemplateHookPath {
    param([string]$ExplicitPath)
    if ($ExplicitPath) { return [System.IO.Path]::GetFullPath($ExplicitPath) }

    $configured = @(& git config --global --get init.templateDir 2>$null)
    $templateDir = if ($LASTEXITCODE -eq 0 -and $configured.Count -gt 0 -and $configured[0]) {
        $value = [Environment]::ExpandEnvironmentVariables([string]$configured[0])
        if ($value.StartsWith('~/') -or $value.StartsWith('~\')) { $value = Join-Path $HOME $value.Substring(2) }
        if (-not [System.IO.Path]::IsPathRooted($value)) { $value = Join-Path $HOME $value }
        [System.IO.Path]::GetFullPath($value)
    } else {
        [System.IO.Path]::GetFullPath((Join-Path $HOME '.git-templates'))
    }
    return Join-Path $templateDir 'hooks\post-commit'
}

function Remove-InstalledRunner {
    param([string]$Path)
    $result = [ordered]@{ path = [System.IO.Path]::GetFullPath($Path); found = $false; changed = $false; skipped = $false }
    $target = Get-CodeIntelOrdinaryPath -Path $result.path -Scope ([System.IO.Path]::GetPathRoot($result.path))
    if (-not $target -or -not $target.Item -or $target.Item.PSIsContainer) { return [pscustomobject]$result }

    $result.found = $true
    $content = [System.IO.File]::ReadAllText($Path).Replace("`r`n", "`n")
    $digest = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData([Text.Encoding]::UTF8.GetBytes($content)))
    if ($digest -ne '94daaa1d53e681e3e06ef2a4cbf9eba3c4df9fe753f547ea911826cbdf7cf61f') {
        $result.skipped = $true
        return [pscustomobject]$result
    }
    Remove-Item -LiteralPath $Path -Force
    $result.changed = $true
    return [pscustomobject]$result
}

$resolvedRoot = Resolve-FullPath -Path $Root
$repos = if ($Repository -and $Repository.Count -gt 0) {
    $explicitRoots = [System.Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
    foreach ($candidate in $Repository) {
        $resolved = Get-RepositoryRoot -Candidate $candidate
        if ($explicitRoots.Add($resolved)) { $resolved }
    }
} else {
    Find-GitRepositories -SearchRoot $resolvedRoot -MaxDepth $SearchDepth
}

$scanRoot = if ($Repository -and $Repository.Count -gt 0) { '' } else { $resolvedRoot }
$metadata = @($repos | ForEach-Object { Get-RepositoryMetadata -RepoRoot $_ -ScanRoot $scanRoot } | Where-Object { $_ })
$hookOwners = [System.Collections.Generic.Dictionary[string, object]]::new([StringComparer]::Ordinal)
$unverified = [System.Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
foreach ($repo in $repos) { [void]$unverified.Add($repo) }
foreach ($owner in $metadata) {
    $hook = [System.IO.Path]::GetFullPath((Get-PostCommitPath -RepoRoot $owner.Repo))
    $scope = $null
    $target = $null
    foreach ($candidate in @($owner.GitDir, $owner.CommonDir, $owner.Repo)) {
        $target = Get-CodeIntelOrdinaryPath -Path $hook -Scope $candidate
        if ($target) { $scope = $candidate; break }
    }
    if (-not $scope) { continue }
    $hook = $target.FullName
    if ($scope -ceq $owner.CommonDir -and
        [System.IO.Path]::GetRelativePath($owner.CommonDir, $hook) -match '\A(?:modules|worktrees)(?:[\\/]|\z)') { continue }
    if (-not (Test-HookOwnership -HookPath $hook -Scope $scope)) { continue }
    $hooksDir = [System.IO.Path]::GetDirectoryName($hook)
    if ((Split-Path -Leaf $hooksDir) -ceq '_') {
        $dispatcher = Get-CodeIntelOrdinaryPath -Path (Join-Path $hooksDir 'h') -Scope $scope
        if (-not $dispatcher) { continue }
        if ($dispatcher.Item -and -not $dispatcher.Item.PSIsContainer) {
            $legacyHook = Join-Path ([System.IO.Path]::GetDirectoryName($hooksDir)) 'post-commit'
            $legacyTarget = Get-CodeIntelOrdinaryPath -Path $legacyHook -Scope $scope
            if (-not $legacyTarget -or -not (Test-HookOwnership -HookPath $legacyTarget.FullName -Scope $scope)) { continue }
            $hook = $legacyTarget.FullName
        }
    }
    if (-not $hookOwners.ContainsKey($hook)) { $hookOwners[$hook] = @{ Path = $hook; Scope = $scope } }
    if (-not [IO.File]::Exists((Join-Path $owner.Repo '.gitmodules'))) { [void]$unverified.Remove($owner.Repo) }
}

$hooks = [System.Collections.Generic.List[object]]::new()
foreach ($hook in @($hookOwners.Values | Sort-Object { $_.Path })) {
    $hooks.Add((Remove-ManagedBlock -HookPath $hook.Path -Scope $hook.Scope))
}

$failureMarkersRemoved = 0
$seenGitDirs = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::Ordinal)
foreach ($owner in $metadata) {
    $resolvedGitDir = $owner.GitDir
    if (-not $seenGitDirs.Add($resolvedGitDir)) { continue }
    $marker = Join-Path $resolvedGitDir 'codeintel-post-commit.failed'
    $target = Get-CodeIntelOrdinaryPath -Path $marker -Scope $resolvedGitDir
    if ($target -and $target.Item -and -not $target.Item.PSIsContainer) {
        Remove-Item -LiteralPath $marker -Force
        $failureMarkersRemoved++
    }
}

$template = Remove-ManagedBlock -HookPath (Resolve-TemplateHookPath -ExplicitPath $TemplatePath)
$runner = if ($unverified.Count -or $Repository) {
    [pscustomobject]@{ path = $RunnerTarget; changed = $false; skipped = $true }
} else { Remove-InstalledRunner -Path ([System.IO.Path]::GetFullPath($RunnerTarget)) }

[pscustomobject]@{
    root = $resolvedRoot
    repositories = $repos.Count
    unverifiedHookOwners = @($unverified)
    hookTargets = $hooks.Count
    hooksChanged = @($hooks | Where-Object changed).Count
    hooksDeleted = @($hooks | Where-Object deleted).Count
    hooks = @($hooks)
    template = $template
    runner = $runner
    failureMarkersRemoved = $failureMarkersRemoved
} | ConvertTo-Json -Depth 5
