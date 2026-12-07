import { test } from 'node:test';
import assert from 'node:assert/strict';
import { closeSync, fstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createJobLog } from '../src/checks/jobLog.mjs';

test('job logs have distinct exclusive descriptors and require an ordinary log directory', t => {
    const root = mkdtempSync(join(tmpdir(), 'ci-job-log-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const home = mkdtempSync(join(tmpdir(), 'ci-private-logs-'));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    process.env.CODEINTEL_HOME = home;
    const first = createJobLog(root, 'coverage', 'same'), second = createJobLog(root, 'coverage', 'same');
    try {
        assert.notEqual(first.abs, second.abs);
        writeSync(first.fd, 'first');
        assert.equal(fstatSync(second.fd).size, 0);
        assert.equal(readFileSync(first.abs, 'utf8'), 'first');
    } finally { closeSync(first.fd); closeSync(second.fd); }
    const logs = dirname(first.abs), alternate = join(home, 'other');
    mkdirSync(alternate);
    rmSync(logs, { recursive: true });
    symlinkSync(alternate, logs, process.platform === 'win32' ? 'junction' : 'dir');
    assert.throws(() => createJobLog(root, 'coverage', 'same'), /log directory/);
    assert.deepEqual(readdirSync(alternate), []);
});
