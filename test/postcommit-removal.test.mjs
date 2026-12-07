import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const fixture = fileURLToPath(new URL('./postcommit-removal.test.ps1', import.meta.url));

test('obsolete post-commit cleanup сохраняет legacy hooks и удаляет CodeIntel automation', { timeout: 120_000 }, () => {
    const result = spawnSync('pwsh', [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy', 'Bypass',
        '-File', fixture,
    ], {
        encoding: 'utf8',
        timeout: 120_000,
        windowsHide: true,
    });
    const transcript = [result.stdout, result.stderr].filter(Boolean).join('\n');
    assert.equal(result.error, undefined, transcript);
    assert.equal(result.status, 0, transcript);
    assert.match(transcript, /ALL_POSTCOMMIT_REMOVAL_TESTS_PASSED/);
});
