import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const script = readFileSync(join(here, '..', 'scripts', 'codeintel-supervisor.ps1'), 'utf8');

test('gateway liveness использует дешёвый /live и требует подтверждённые последовательные сбои', () => {
    assert.match(script, /\[int\]\$GatewayFailureThreshold = 3/);
    assert.match(script, /127\.0\.0\.1:\$Port\/live/);
    assert.doesNotMatch(script, /127\.0\.0\.1:\$Port\/health/);
    assert.match(script, /\$gatewayHealthFailures\+\+/);
    assert.match(script, /\$gatewayHealthFailures % \$GatewayFailureThreshold/);
    const confirmed = script.indexOf('gateway liveness failure confirmed');
    const graceProbe = script.indexOf('if (Test-HttpHealth)', confirmed);
    const recovery = script.indexOf('if (Start-Gateway)', graceProbe);
    const notify = script.indexOf('gateway remains unavailable after automatic recovery');
    assert.ok(confirmed >= 0 && confirmed < graceProbe && graceProbe < recovery && recovery < notify,
        'уведомление идёт только после grace-проверки и неудачной попытки восстановления');
});

test('успешный gateway probe сбрасывает счётчик и пишет recovery', () => {
    assert.match(script, /gateway liveness recovered after \$gatewayHealthFailures failed probe\(s\)/);
    assert.match(script, /\$gatewayHealthFailures = 0/);
    assert.match(script, /-TimeoutSec \$GatewayHealthTimeoutSeconds/);
});

test('фоновые Node-процессы скрывают только известный warning node:sqlite', () => {
    assert.match(script, /--disable-warning=ExperimentalWarning/);
    assert.doesNotMatch(script, /--no-warnings'/);
});

test('supervisor не устанавливает и не восстанавливает Git post-commit hooks', () => {
    assert.doesNotMatch(script, /Install-PostCommitHooks/);
    assert.doesNotMatch(script, /install-codeintel-post-commit\.ps1/);
    assert.doesNotMatch(script, /post-commit hook repair/);
});

test('startup reindex refuses a replacement directory with the same name and creation time', (t) => {
    const root = mkdtempSync(join(realpathSync.native(tmpdir()), 'ci-reindex-root-'));
    t.after(() => rmSync(root, { force: true, recursive: true }));
    const scripts = join(root, 'scripts');
    const workspace = join(root, 'workspace');
    mkdirSync(scripts);
    mkdirSync(join(workspace, 'project'), { recursive: true });
    for (const name of ['codeintel-reindex-projects.ps1', 'codeintel-path-boundary.ps1']) {
        copyFileSync(join(here, '..', 'scripts', name), join(scripts, name));
    }
    const fixture = `
        $ErrorActionPreference = 'Stop'
        $global:CiTestRoot = $env:CODEINTEL_REINDEX_TEST_ROOT
        $global:CiTestWorkspace = Join-Path $global:CiTestRoot 'workspace'
        $global:CiTestProject = Join-Path $global:CiTestWorkspace 'project'
        $global:CiTestCreationTime = (Get-Item -LiteralPath $global:CiTestProject).CreationTimeUtc
        function global:codeintel {
            $global:LASTEXITCODE = 0
            switch ($args[0]) {
                'catalog_scan' { '{"scanned":1,"added":0}' }
                'catalog_list' { @{ projects = @(@{ root_path = $global:CiTestProject }) } | ConvertTo-Json -Compress }
                'index_status' {
                    $displaced = Join-Path $global:CiTestWorkspace 'displaced'
                    [System.IO.Directory]::Move($global:CiTestProject, $displaced)
                    [System.IO.Directory]::CreateDirectory($global:CiTestProject) | Out-Null
                    if ($IsWindows) { (Get-Item -LiteralPath $global:CiTestProject).CreationTimeUtc = $global:CiTestCreationTime }
                    '{"initialized":false}'
                }
                default {
                    [System.IO.File]::WriteAllText((Join-Path $global:CiTestRoot 'unexpected-operation'), $args[0])
                    throw "unexpected codeintel invocation: $($args[0])"
                }
            }
        }
        & (Join-Path $global:CiTestRoot 'scripts/codeintel-reindex-projects.ps1') -Root $global:CiTestWorkspace -NoEmbed -SkipNames ''
        exit $LASTEXITCODE
    `;
    const result = spawnSync('pwsh', [
        '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
        '-EncodedCommand', Buffer.from(fixture, 'utf16le').toString('base64'),
    ], { encoding: 'utf8', env: { ...process.env, CODEINTEL_REINDEX_TEST_ROOT: root }, timeout: 30_000 });
    assert.equal(result.error, undefined);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.ok(!readdirSync(root).includes('unexpected-operation'));
    const logs = join(root, 'logs');
    const log = readdirSync(logs).find((name) => name.startsWith('reindex-') && name.endsWith('.log'));
    assert.ok(log);
    assert.match(readFileSync(join(logs, log), 'utf8'), /project target no longer valid/);
});
