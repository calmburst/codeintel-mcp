import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runDrain } from '../src/coordinator/drain.mjs';
import { enqueueJob, getStoredJob } from '../src/coordinator/store.mjs';

test('a saturated drain fences a stalled worker and runs the next job', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'ci-drain-deadline-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const root = join(dir, 'project');
    mkdirSync(root);
    const preload = join(dir, 'stall.cjs');
    const escaped = join(dir, 'worker-finished');
    const started = join(dir, 'worker-started');
    writeFileSync(preload, `
        if (process.argv.includes('slow-worker')) {
            require('node:fs').writeFileSync(${JSON.stringify(started)}, String(process.pid));
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 12000);
            require('node:fs').writeFileSync(${JSON.stringify(escaped)}, 'unexpected');
        }
    `);
    process.env.CODEINTEL_HOME = join(dir, 'state');
    process.env.NODE_OPTIONS = '--require ' + JSON.stringify(preload);
    process.env.CODEINTEL_JOB_HARD_TIMEOUT_MS = '3000';
    enqueueJob(root, 'slow', {}, { jobId: 'slow-worker', priority: 1000 });
    enqueueJob(root, 'catalog_scan', {}, { jobId: 'next-job' });
    const drain = await runDrain({ maxWorkers: 1, idleMs: 100 });
    assert.equal(drain.started, 2);
    assert.match(getStoredJob(root, 'slow-worker').error, /hard timeout/);
    assert.equal(getStoredJob(root, 'next-job').status, 'done');
    const workerPid = Number(readFileSync(started, 'utf8'));
    assert.ok(Number.isInteger(workerPid) && workerPid > 0);
    assert.throws(() => process.kill(workerPid, 0), { code: 'ESRCH' });
    assert.equal(existsSync(escaped), false);
});
