function Resolve-CodeIntelOrdinaryPath {
    param([string]$Path)
    if (-not [System.IO.Path]::IsPathFullyQualified($Path)) { return $null }
    $full = [System.IO.Path]::GetFullPath($Path)
    $volume = [System.IO.Path]::GetPathRoot($full)
    $cursor = if ($volume -match '^[a-zA-Z]:[\\/]\z') { $volume.ToUpperInvariant() } else { $volume }
    try { $item = Get-Item -LiteralPath $cursor -Force -ErrorAction Stop }
    catch { return $null }
    if (($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) { return $null }
    $separators = [char[]]@([System.IO.Path]::DirectorySeparatorChar, [System.IO.Path]::AltDirectorySeparatorChar)
    $parts = $full.Substring($volume.Length).Split($separators, [StringSplitOptions]::RemoveEmptyEntries)
    foreach ($part in $parts) {
        $parent = $item
        $cursor = Join-Path $cursor $part
        try { $item = Get-Item -LiteralPath $cursor -Force -ErrorAction Stop }
        catch [System.Management.Automation.ItemNotFoundException] { $item = $null; continue }
        catch { return $null }
        if (($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) { return $null }
        if ($IsWindows -and $parent) {
            # Use enumerated directory-entry spelling, including on case-sensitive directories.
            try { $siblings = @($parent.EnumerateFileSystemInfos($part)) }
            catch { return $null }
            $exact = $siblings | Where-Object Name -CEQ $part | Select-Object -First 1
            if (-not $exact -and $siblings.Count -ne 1) { return $null }
            $entry = if ($exact) { $exact } else { $siblings[0] }
            $cursor = Join-Path ([System.IO.Path]::GetDirectoryName($cursor)) $entry.Name
            # Keep the Get-Item result: callers rely on the provider's PSIsContainer property.
        }
    }
    return [pscustomobject]@{ FullName = $cursor; Item = $item }
}

function Get-CodeIntelOrdinaryPath {
    param([string]$Path, [string]$Scope)
    $base = Resolve-CodeIntelOrdinaryPath -Path $Scope
    $target = Resolve-CodeIntelOrdinaryPath -Path $Path
    if (-not $base -or -not $base.Item.PSIsContainer -or -not $target) { return $null }
    $separators = [char[]]@([System.IO.Path]::DirectorySeparatorChar, [System.IO.Path]::AltDirectorySeparatorChar)
    $boundary = $base.FullName.TrimEnd($separators)
    if (-not [string]::Equals($target.FullName.TrimEnd($separators), $boundary, [StringComparison]::Ordinal) -and
        -not $target.FullName.StartsWith($boundary + [System.IO.Path]::DirectorySeparatorChar, [StringComparison]::Ordinal)) { return $null }
    $relative = [System.IO.Path]::GetRelativePath($base.FullName, $target.FullName)
    $depth = if ($relative -eq '.') { 0 } else { ($relative -split [regex]::Escape([string][System.IO.Path]::DirectorySeparatorChar)).Count }
    return [pscustomobject]@{ FullName = $target.FullName; Depth = $depth; Item = $target.Item }
}

# The sentinel persists. Only the open FileShare.None handle denotes an active reindex.
function Open-CodeIntelReindexLock {
    param([string]$Path)
    $timer = [System.Diagnostics.Stopwatch]::StartNew()
    while ($true) {
        try {
            return [System.IO.File]::Open($Path, [System.IO.FileMode]::OpenOrCreate, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None)
        } catch [System.IO.IOException] {
            if ($timer.ElapsedMilliseconds -ge 1500) { throw }
            Start-Sleep -Milliseconds 25
        }
    }
}

function Test-CodeIntelReindexLocked {
    param([string]$Path)
    if (-not [System.IO.File]::Exists($Path)) { return $false }
    try {
        $probe = [System.IO.File]::Open($Path, 'Open', 'Read', 'ReadWrite')
        $probe.Dispose()
        return $false
    } catch [System.IO.FileNotFoundException] {
        return $false
    } catch [System.IO.IOException] {
        return $true
    }
}
