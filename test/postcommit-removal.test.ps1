$ErrorActionPreference = 'Stop'

$RepoRoot = Split-Path -Parent $PSScriptRoot
$Cleanup = Join-Path $RepoRoot 'scripts\remove-codeintel-post-commit.ps1'
$FixtureParent = Join-Path $RepoRoot 'debug_logs'
$FixtureRoot = Join-Path $FixtureParent ("postcommit-removal-fixture-{0}" -f [guid]::NewGuid().ToString('N'))
$Block = @'
# >>> CODEINTEL MANDATORY POST-COMMIT >>>
echo obsolete-codeintel-runner
# <<< CODEINTEL MANDATORY POST-COMMIT <<<
'@

function Assert-True {
    param([bool]$Condition, [string]$Message)
    if (-not $Condition) { throw "assertion failed: $Message" }
}

function Invoke-Git {
    param([string]$WorkingDirectory, [string[]]$Arguments)
    $output = @(& git -C $WorkingDirectory @Arguments 2>&1)
    if ($LASTEXITCODE -ne 0) {
        throw "git $($Arguments -join ' ') failed in ${WorkingDirectory}: $($output -join [Environment]::NewLine)"
    }
    return $output
}

function Initialize-Repo {
    param([string]$Path)
    New-Item -ItemType Directory -Force -Path $Path | Out-Null
    Invoke-Git -WorkingDirectory $Path -Arguments @('init', '--quiet') | Out-Null
}

function Get-GitDir {
    param([string]$Path)
    return [string](Invoke-Git -WorkingDirectory $Path -Arguments @('rev-parse', '--absolute-git-dir') | Select-Object -First 1)
}

$resolvedFixtureParent = [System.IO.Path]::GetFullPath($FixtureParent).TrimEnd([System.IO.Path]::DirectorySeparatorChar) + [System.IO.Path]::DirectorySeparatorChar
$resolvedFixtureRoot = [System.IO.Path]::GetFullPath($FixtureRoot)
Assert-True -Condition $resolvedFixtureRoot.StartsWith($resolvedFixtureParent, [System.StringComparison]::OrdinalIgnoreCase) -Message 'fixture cleanup boundary'

$oldLegacyLog = $env:LEGACY_HOOK_LOG
try {
    New-Item -ItemType Directory -Force -Path $FixtureRoot | Out-Null
    $legacyLog = Join-Path $FixtureRoot 'legacy-hook.log'
    $legacyRepo = Join-Path $FixtureRoot 'legacy-repo'
    Initialize-Repo -Path $legacyRepo
    $legacyHook = Join-Path $legacyRepo '.git\hooks\post-commit'
    [System.IO.File]::WriteAllText($legacyHook, @"
#!/bin/sh
$Block
printf 'legacy\n' >> "`$LEGACY_HOOK_LOG"
exit 0
"@.TrimStart(), [System.Text.UTF8Encoding]::new($false))

    if (-not $IsWindows) {
        [System.IO.File]::SetUnixFileMode($legacyHook, [System.IO.UnixFileMode]'UserRead,UserWrite,UserExecute')
    }

    $plainRepo = Join-Path $FixtureRoot 'plain-repo'
    Initialize-Repo -Path $plainRepo
    $plainHook = Join-Path $plainRepo '.git\hooks\post-commit'
    [System.IO.File]::WriteAllText($plainHook, @"
#!/bin/sh
$Block
exit 0
"@.TrimStart(), [System.Text.UTF8Encoding]::new($false))

    $huskyRepo = Join-Path $FixtureRoot 'husky-repo'
    Initialize-Repo -Path $huskyRepo
    New-Item -ItemType Directory -Force -Path (Join-Path $huskyRepo '.husky\_') | Out-Null
    [System.IO.File]::WriteAllText((Join-Path $huskyRepo '.husky\_\h'), "#!/bin/sh`n")
    Invoke-Git -WorkingDirectory $huskyRepo -Arguments @('config', 'core.hooksPath', '.husky/_') | Out-Null
    $huskyHook = Join-Path $huskyRepo '.husky\post-commit'
    [System.IO.File]::WriteAllText($huskyHook, "#!/bin/sh`n$Block`nexit 0`n", [System.Text.UTF8Encoding]::new($false))

    foreach ($repo in @($legacyRepo, $plainRepo, $huskyRepo)) {
        [System.IO.File]::WriteAllText((Join-Path (Get-GitDir -Path $repo) 'codeintel-post-commit.failed'), 'obsolete')
    }

    $templateHook = Join-Path $FixtureRoot 'template\hooks\post-commit'
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $templateHook) | Out-Null
    [System.IO.File]::WriteAllText($templateHook, "#!/bin/sh`n$Block`nexit 0`n", [System.Text.UTF8Encoding]::new($false))

    $runner = Join-Path $FixtureRoot 'installed\codeintel-post-commit.ps1'
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $runner) | Out-Null
    [System.IO.File]::WriteAllText($runner, "`$env:CODEINTEL_POSTCOMMIT_COMMAND`npost-commit reindex start`n")

    $first = (& $Cleanup -Root $FixtureRoot -RunnerTarget $runner -TemplatePath $templateHook | Out-String) | ConvertFrom-Json
    Assert-True -Condition ($first.repositories -eq 3) -Message 'all fixture repositories are discovered'
    Assert-True -Condition ($first.hooksChanged -eq 3) -Message 'all managed hook blocks are removed'
    Assert-True -Condition ($first.hooksDeleted -eq 2) -Message 'CodeIntel-only hooks are deleted'
    Assert-True -Condition ($first.failureMarkersRemoved -eq 3) -Message 'failure markers are deleted'
    Assert-True -Condition (-not (Test-Path -LiteralPath $plainHook)) -Message 'plain no-op hook is deleted'
    Assert-True -Condition (-not (Test-Path -LiteralPath $huskyHook)) -Message 'Husky no-op hook is deleted'
    Assert-True -Condition (-not (Test-Path -LiteralPath $templateHook)) -Message 'template hook is deleted'
    Assert-True -Condition ((Test-Path -LiteralPath $runner) -and $first.runner.skipped) -Message 'custom runner containing historical markers is preserved'

    $legacyText = [System.IO.File]::ReadAllText($legacyHook)
    Assert-True -Condition (-not $legacyText.Contains($Block.Trim())) -Message 'managed block is absent from legacy hook'
    Assert-True -Condition ($legacyText.Contains("printf 'legacy\n'")) -Message 'legacy hook body is preserved'
    $env:LEGACY_HOOK_LOG = $legacyLog
    Invoke-Git -WorkingDirectory $legacyRepo -Arguments @('hook', 'run', 'post-commit') | Out-Null
    Assert-True -Condition ([System.IO.File]::ReadAllText($legacyLog).Trim() -eq 'legacy') -Message 'legacy hook still executes'

    $second = (& $Cleanup -Root $FixtureRoot -RunnerTarget $runner -TemplatePath $templateHook | Out-String) | ConvertFrom-Json
    Assert-True -Condition ($second.hooksChanged -eq 0) -Message 'cleanup is idempotent'
    Assert-True -Condition (-not [bool]$second.template.changed) -Message 'template cleanup is idempotent'
    Assert-True -Condition (-not [bool]$second.runner.changed) -Message 'runner cleanup is idempotent'

    $damaged = Join-Path $FixtureRoot 'damaged-repo'
    Initialize-Repo -Path $damaged
    $damagedHook = Join-Path $damaged '.git\hooks\post-commit'
    $nl = [Environment]::NewLine
    $start = '# >>> CODEINTEL MANDATORY POST-COMMIT >>>'
    $end = '# <<< CODEINTEL MANDATORY POST-COMMIT <<<'
    $utf8Bom = [System.Text.UTF8Encoding]::new($true)
    $utf16Bom = [System.Text.UnicodeEncoding]::new($false,$true,$true)
    foreach ($bad in @(
        (@('#!/bin/sh', $start, 'echo author', $start, $end) -join $nl),
        (@('#!/bin/sh', $start, 'echo author', "$end suffix") -join $nl),
        (@('#!/bin/sh', $end, 'echo author') -join $nl),
        (@('#!/bin/sh', "$end unexpected", 'echo author', $start, $end) -join $nl),
        ("#!/bin/sh" + $nl + $start + $nl + $end + [char]13 + 'invalid' + $nl + $end)
    )) {
        [System.IO.File]::WriteAllText($damagedHook, $bad, $utf8Bom)
        $before = [Convert]::ToBase64String([System.IO.File]::ReadAllBytes($damagedHook))
        $rejected = $false
        try { & $Cleanup -Root $FixtureRoot -Repository @($damaged) -RunnerTarget $runner -TemplatePath $templateHook | Out-Null }
        catch { $rejected = $_.Exception.Message -like '*CodeIntel hook marker*' }
        Assert-True -Condition $rejected -Message 'ambiguous markers are rejected'
        Assert-True -Condition ([Convert]::ToBase64String([System.IO.File]::ReadAllBytes($damagedHook)) -ceq $before) -Message 'damaged hook is preserved byte for byte'
    }

    $expectedHook = Join-Path $FixtureRoot 'expected-hook'
    $beforeLines = @('#!/bin/sh', $start, $end, 'echo author', $start, $end)
    foreach ($encoding in @($utf8Bom, $utf16Bom)) {
        [System.IO.File]::WriteAllText($damagedHook, ($beforeLines -join $nl), $encoding)
        [System.IO.File]::WriteAllText($expectedHook, ("#!/bin/sh" + $nl + 'echo author' + $nl), $encoding)
        & $Cleanup -Root $FixtureRoot -Repository @($damaged) -RunnerTarget $runner -TemplatePath $templateHook | Out-Null
        Assert-True -Condition ([Convert]::ToBase64String([System.IO.File]::ReadAllBytes($damagedHook)) -ceq
            [Convert]::ToBase64String([System.IO.File]::ReadAllBytes($expectedHook))) -Message 'multiple blocks preserve BOM and surrounding bytes'
    }
    $userCommands = "#!/bin/sh" + $nl + 'EXIT 0' + $nl
    [System.IO.File]::WriteAllText($damagedHook, $userCommands + $Block + $nl)
    & $Cleanup -Root $FixtureRoot -Repository @($damaged) -RunnerTarget $runner -TemplatePath $templateHook | Out-Null
    Assert-True -Condition ([System.IO.File]::ReadAllText($damagedHook) -ceq $userCommands) -Message 'case-sensitive user commands remain in the hook'

    if ($IsWindows) {
        $unsafeHusky = Join-Path $FixtureRoot 'unsafe-husky'
        Initialize-Repo -Path $unsafeHusky
        $huskyDir = Join-Path $unsafeHusky '.husky'
        $externalDispatcher = Join-Path $FixtureRoot 'external-dispatcher'
        New-Item -ItemType Directory -Path $huskyDir, $externalDispatcher | Out-Null
        [System.IO.File]::WriteAllText((Join-Path $externalDispatcher 'h'), 'external')
        $localHook = Join-Path $huskyDir 'post-commit'
        [System.IO.File]::WriteAllText($localHook, $Block)
        $dispatchLink = Join-Path $huskyDir '_'
        New-Item -ItemType Junction -Path $dispatchLink -Target $externalDispatcher | Out-Null
        Invoke-Git -WorkingDirectory $unsafeHusky -Arguments @('config', 'core.hooksPath', '.husky/_') | Out-Null
        try {
            & $Cleanup -Root $FixtureRoot -Repository @($unsafeHusky) -RunnerTarget $runner -TemplatePath $templateHook | Out-Null
            Assert-True -Condition ([System.IO.File]::ReadAllText($localHook) -ceq $Block) -Message 'an external dispatcher cannot trigger cleanup of a local hook'
        } finally { Remove-Item -LiteralPath $dispatchLink -Force }

        $autoScope = Join-Path $FixtureRoot 'scan'
        Initialize-Repo -Path $autoScope
        $parent = Join-Path $autoScope '.worktrees'
        New-Item -ItemType Directory -Path $parent | Out-Null
        $ordinary = Join-Path $parent 'ordinary'
        Initialize-Repo -Path $ordinary
        $ordinaryHook = Join-Path $ordinary '.git\hooks\post-commit'
        [System.IO.File]::WriteAllText($ordinaryHook, $Block)
        $unrelated = Join-Path $FixtureRoot 'independent'
        Initialize-Repo -Path $unrelated
        $unrelatedHook = Join-Path $unrelated '.git\hooks\post-commit'
        [System.IO.File]::WriteAllText($unrelatedHook, $Block)
        $link = Join-Path $parent 'linked'
        New-Item -ItemType Junction -Path $link -Target $unrelated | Out-Null
        try {
            & $Cleanup -Root $autoScope -SearchDepth 1 -RunnerTarget $runner -TemplatePath $templateHook | Out-Null
            Assert-True -Condition ([System.IO.File]::ReadAllText($ordinaryHook) -ceq $Block) -Message 'worktrees do not bypass the depth bound'
            & $Cleanup -Root $autoScope.ToUpperInvariant() -SearchDepth 2 -RunnerTarget $runner -TemplatePath $templateHook | Out-Null
            Assert-True -Condition ([System.IO.File]::ReadAllText($ordinaryHook) -ceq '') -Message 'ordinary worktree inside the bound is found'
            Assert-True -Condition ([System.IO.File]::ReadAllText($unrelatedHook) -ceq $Block) -Message 'an independent repository is untouched'
        } finally { Remove-Item -LiteralPath $link -Force }
    }

    $common = Join-Path $FixtureRoot 'shared-repo'
    $linkedName = if ($IsWindows) { 'linked-worktree' } else { 'linked-worktree ' }
    $linked = Join-Path $FixtureRoot $linkedName
    Initialize-Repo -Path $common
    Invoke-Git -WorkingDirectory $common -Arguments @('-c','user.name=CodeIntel Test','-c','user.email=test@example.com','-c','commit.gpgsign=false','commit','--allow-empty','-m','test') | Out-Null
    Invoke-Git -WorkingDirectory $common -Arguments @('worktree','add','--detach',$linked) | Out-Null
    $sharedHook = Join-Path $common '.git\hooks\post-commit'
    $linkedMarker = Join-Path (Get-GitDir -Path $linked) 'codeintel-post-commit.failed'
    [System.IO.File]::WriteAllText($sharedHook, $Block)
    [System.IO.File]::WriteAllText($linkedMarker, 'obsolete')
    & $Cleanup -Root $FixtureRoot -Repository @($linked) -RunnerTarget $runner -TemplatePath $templateHook | Out-Null
    Assert-True -Condition ([System.IO.File]::ReadAllText($sharedHook) -ceq '') -Message 'linked worktree can clean its verified common hook'
    Assert-True -Condition (-not (Test-Path -LiteralPath $linkedMarker)) -Message 'linked worktree owns its failure marker'
    if ($IsWindows -and (Test-Path -LiteralPath (Join-Path $common '.git\HOOKS'))) {
        Invoke-Git -WorkingDirectory $common -Arguments @('config', 'extensions.worktreeConfig', 'true') | Out-Null
        $upperHooks = Join-Path $common '.git\HOOKS'
        Invoke-Git -WorkingDirectory $linked -Arguments @('config', '--worktree', 'core.hooksPath', $upperHooks) | Out-Null
    }
    [System.IO.File]::WriteAllText($sharedHook, $Block)
    $combined = & $Cleanup -Root $FixtureRoot -Repository @($common, $linked) -RunnerTarget $runner -TemplatePath $templateHook | ConvertFrom-Json
    Assert-True -Condition ($combined.hookTargets -eq 1 -and $combined.hooksChanged -eq 1) -Message 'a common hook is cleaned only once'

    $backlink = Join-Path (Get-GitDir -Path $linked) 'gitdir'
    $backlinkBytes = [System.IO.File]::ReadAllBytes($backlink)
    [System.IO.File]::WriteAllText($sharedHook, $Block)
    [System.IO.File]::WriteAllText($backlink, [System.Text.Encoding]::UTF8.GetString($backlinkBytes), $utf8Bom)
    try {
        & $Cleanup -Root $FixtureRoot -Repository @($linked) -RunnerTarget $runner -TemplatePath $templateHook | Out-Null
    } finally {
        [System.IO.File]::WriteAllBytes($backlink, $backlinkBytes)
    }
    Assert-True -Condition ([System.IO.File]::ReadAllText($sharedHook) -ceq $Block) -Message 'a BOM in a backlink cannot authorize hook edits'

    foreach ($nestedName in @('.git\modules\nested', '.git\embedded\nested', 'embedded-repo')) {
        $nested = Join-Path $common $nestedName
        Invoke-Git -WorkingDirectory $common -Arguments @('init', '--bare', '--quiet', $nested) | Out-Null
        $nestedHooks = Join-Path $nested 'hooks'
        $nestedHook = Join-Path $nestedHooks 'post-commit'
        [System.IO.File]::WriteAllText($nestedHook, $Block)
        Invoke-Git -WorkingDirectory $common -Arguments @('config', 'core.hooksPath', $nestedHooks) | Out-Null
        & $Cleanup -Root $FixtureRoot -Repository @($common) -RunnerTarget $runner -TemplatePath $templateHook | Out-Null
        Assert-True -Condition ([System.IO.File]::ReadAllText($nestedHook) -ceq $Block) -Message 'a repository cannot clean hooks of another nested Git repository'
    }

    $processBase = Join-Path $FixtureRoot 'process-location'
    $sessionBase = Join-Path $FixtureRoot 'session-location'
    $processRepo = Join-Path $processBase 'repo'
    $sessionRepo = Join-Path $sessionBase 'repo'
    Initialize-Repo -Path $processRepo
    Initialize-Repo -Path $sessionRepo
    $processHook = Join-Path $processRepo '.git\hooks\post-commit'
    $sessionHook = Join-Path $sessionRepo '.git\hooks\post-commit'
    [System.IO.File]::WriteAllText($processHook, $Block)
    [System.IO.File]::WriteAllText($sessionHook, $Block)
    $savedProcessLocation = [Environment]::CurrentDirectory
    Push-Location -LiteralPath $sessionBase
    try {
        [Environment]::CurrentDirectory = $processBase
        & $Cleanup -Root $FixtureRoot -Repository @('repo') -RunnerTarget $runner -TemplatePath $templateHook | Out-Null
    } finally {
        [Environment]::CurrentDirectory = $savedProcessLocation
        Pop-Location
    }
    Assert-True -Condition ([System.IO.File]::ReadAllText($processHook) -ceq $Block) -Message 'the process directory cannot redirect a relative repository argument'
    Assert-True -Condition ([System.IO.File]::ReadAllText($sessionHook) -ceq '') -Message 'relative repository is resolved from the PowerShell location'

    $gitApplication = (Get-Command git -CommandType Application | Select-Object -First 1).Source
    function git {
        if ($args -contains '--git-path' -and $args -contains 'hooks') {
            $global:LASTEXITCODE = 0
            Split-Path -Parent $processHook
            'second component'
        } else {
            & $gitApplication @args
        }
    }
    try {
        $ambiguousPath = $false
        try { & $Cleanup -Root $FixtureRoot -Repository @($processRepo) -RunnerTarget $runner -TemplatePath $templateHook | Out-Null }
        catch { $ambiguousPath = $_.Exception.Message -like '*could not resolve hooks path*' }
        Assert-True -Condition $ambiguousPath -Message 'Git hook paths with ambiguous line boundaries are rejected'
        Assert-True -Condition ([System.IO.File]::ReadAllText($processHook) -ceq $Block) -Message 'the first line alone cannot select another hook'
    } finally { Remove-Item -LiteralPath 'Function:git' }

    'ALL_POSTCOMMIT_REMOVAL_TESTS_PASSED'
} finally {
    if ($null -eq $oldLegacyLog) { Remove-Item Env:LEGACY_HOOK_LOG -ErrorAction SilentlyContinue } else { $env:LEGACY_HOOK_LOG = $oldLegacyLog }
    if ($resolvedFixtureRoot.StartsWith($resolvedFixtureParent, [System.StringComparison]::OrdinalIgnoreCase) -and (Test-Path -LiteralPath $resolvedFixtureRoot)) {
        Remove-Item -LiteralPath $resolvedFixtureRoot -Recurse -Force
    }
}
