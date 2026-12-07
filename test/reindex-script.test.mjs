import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const script = readFileSync(join(here, '..', 'scripts', 'codeintel-reindex-projects.ps1'), 'utf8');

test('startup-reindex не смешивает stderr warning с JSON stdout', () => {
    assert.match(script, /\$out\s*=\s*& codeintel @Arguments 2> \$stderrFile/);
    assert.doesNotMatch(script, /& codeintel @Arguments 2>&1/);
    assert.match(script, /return \(\$out -join \[Environment\]::NewLine\)/);
});

test('startup-reindex не пишет success marker после частичных ошибок', () => {
    const failureGate = script.indexOf('if ($projectFailures -gt 0)');
    const completed = script.indexOf("Write-Log 'startup reindex completed'");
    const successMarker = script.indexOf('Set-Content -LiteralPath $LastSuccessFile');
    assert.ok(failureGate >= 0 && failureGate < completed, 'failure gate стоит до completed');
    assert.ok(completed < successMarker, 'last-reindex записывается только после completed');
    assert.match(script, /failed\s*=\s*0/);
});

test('startup-reindex атомарно владеет lock и не удаляет чужой', () => {
    assert.match(script, /\[System\.IO\.FileMode\]::CreateNew/);
    assert.match(script, /\$script:OwnsReindexLock\s*=\s*\$true/);
    assert.match(script, /if \(\$script:OwnsReindexLock -and \(Test-Path -LiteralPath \$LockFile\)\)/);
    assert.match(script, /if \(\[string\]\$owner -eq \[string\]\$PID\)/);
});

test('ошибка записи lock/success marker завершает startup-reindex ошибкой', () => {
    assert.match(script, /New-Item -ItemType Directory[^\n]+-ErrorAction Stop/);
    assert.match(script, /Set-Content -LiteralPath \$LastSuccessFile[^\n]+-ErrorAction Stop/);
});
