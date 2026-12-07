import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const script = readFileSync(join(here, '..', 'scripts', 'codeintel-reindex-projects.ps1'), 'utf8');

test('startup-reindex не смешивает stderr warning с JSON stdout', () => {
    assert.match(script, /\$out\s*=\s*& codeintel @Arguments 2> \$stderrFile/);
    assert.doesNotMatch(script, /& codeintel @Arguments 2>&1/);
    assert.match(script, /return \(\$out -join \[Environment\]::NewLine\)/);
});

test('startup-reindex не пишет success marker после частичных ошибок', t => {
    const root = mkdtempSync(join(realpathSync.native(tmpdir()), 'ci-reindex-failure-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const scripts = join(root, 'scripts'), workspace = join(root, 'projects');
    mkdirSync(scripts);
    for (const name of ['ok', 'failed']) mkdirSync(join(workspace, name), { recursive: true });
    for (const file of ['codeintel-reindex-projects.ps1', 'codeintel-path-boundary.ps1']) {
        copyFileSync(join(here, '..', 'scripts', file), join(scripts, file));
    }
    const result = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', `
        function global:codeintel {
            $global:LASTEXITCODE = 0
            switch ($args[0]) {
                'catalog_scan' { '{"scanned":2,"added":0}' }
                'catalog_list' { @{projects=@(Get-ChildItem -LiteralPath $env:CI_WORKSPACE | ForEach-Object { @{root_path=$_.FullName} })} | ConvertTo-Json -Compress }
                'index_status' { '{"initialized":true}' }
                'reindex' {
                    $name = Split-Path -Leaf $args[$args.IndexOf('--root') + 1]
                    Add-Content -LiteralPath $env:CI_ATTEMPTS -Value $name
                    if ($name -eq 'failed') { $global:LASTEXITCODE = 7 } else { '{"scanned":1}' }
                }
                default { throw "unexpected command $($args[0])" }
            }
        }
        & $env:CI_SCRIPT -Root $env:CI_WORKSPACE -SkipNames '' -NoEmbed
        exit $LASTEXITCODE
    `], { encoding: 'utf8', windowsHide: true, timeout: 30000, env: { ...process.env, CI_SCRIPT: join(scripts, 'codeintel-reindex-projects.ps1'),
        CI_WORKSPACE: workspace, CI_ATTEMPTS: join(root, 'attempts') } });
    assert.equal(result.error, undefined);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.deepEqual(readFileSync(join(root, 'attempts'), 'utf8').trim().split(/\r?\n/).sort(), ['failed', 'ok']);
    assert.equal(existsSync(join(root, 'logs', 'last-reindex.json')), false);
});

test('startup-reindex атомарно владеет lock и не удаляет чужой', () => {
    assert.match(script, /Open-CodeIntelReindexLock \$LockFile/);
    assert.match(script, /\$script:ReindexLock\.Dispose\(\)/);
    assert.doesNotMatch(script, /Remove-Item -LiteralPath \$LockFile/);
});

test('ошибка записи lock/success marker завершает startup-reindex ошибкой', () => {
    assert.match(script, /New-Item -ItemType Directory[^\n]+-ErrorAction Stop/);
    assert.match(script, /Set-Content -LiteralPath \$LastSuccessFile[^\n]+-ErrorAction Stop/);
});
