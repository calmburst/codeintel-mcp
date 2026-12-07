import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('retry and expired leases preserve both job IDs and let other roots run', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'ci-retry-collision-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const temp = (prefix) => mkdtempSync(join(dir, prefix));
    process.env.CODEINTEL_HOME = temp('home-');
    const store = await import('../src/coordinator/store.mjs');
    const push = (root, target, now, options = {}) =>
        store.enqueueJob(root, 'check_run', { targets: [target] }, { now, ...options }).jobId;
    const take = (id, now) => {
        const job = store.claimNextJob('test', { now, leaseMs: 50, maxWorkers: 1 });
        assert.equal(job?.jobId, id);
        return job;
    };
    const finish = (job, targets, now) => {
        assert.deepEqual(job.payload.targets, targets);
        assert.equal(store.finishStoredJob(job.jobId, job.leaseToken, { result: targets }, now), true);
    };
    for (const explicit of [true, false]) {
        const root = temp('root-');
        const other = temp('other-');
        const start = 10_000;
        const a = push(root, 'a.js', start);
        const first = take(a, start);
        const b = push(root, 'b.js', start);
        assert.notEqual(a, b);
        const independent = push(other, 'z.js', start, { priority: 1000 });
        const now = start + 51;
        if (explicit) assert.equal(store.failOrRetryJob(a, first.leaseToken, 'retry', { now }), true);
        finish(take(independent, now), ['z.js'], now);
        finish(take(b, now), ['b.js'], now);
        assert.equal(push(root, 'c.js', now), a);
        const retry = take(a, now + 1000);
        assert.equal(retry.attempts, 2);
        assert.equal(store.failOrRetryJob(a, first.leaseToken, 'late', { now: now + 1000 }), false);
        finish(retry, ['a.js', 'c.js'], now + 1000);
        assert.deepEqual(store.getStoredJob(root, a).result, ['a.js', 'c.js']);
        assert.deepEqual(store.getStoredJob(root, b).result, ['b.js']);
    }
});

test('a busy root cannot hide another root or finish after its hard deadline', async t => {
    const home = mkdtempSync(join(tmpdir(), 'ci-job-admission-'));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    process.env.CODEINTEL_HOME = home;
    const store = await import('../src/coordinator/store.mjs');
    const busy = mkdtempSync(join(home, 'busy-'));
    const free = mkdtempSync(join(home, 'free-'));
    const now = 32000;
    const first = store.enqueueJob(busy, 'check_run', { targets: ['a.mjs'] }, { now });
    const running = store.claimNextJob('worker', { now });
    assert.equal(running.jobId, first.jobId);
    for (let i = 0; i < 101; i++) store.enqueueJob(busy, 'e2e', { script: `test:${i}` }, { now, priority: 500 });
    const next = store.enqueueJob(free, 'check_run', { targets: ['b.mjs'] }, { now, priority: 10 });
    const nextJob = store.claimNextJob('worker', { now: now + 1 });
    assert.equal(nextJob.jobId, next.jobId);
    assert.equal(store.finishStoredJob(nextJob.jobId, nextJob.leaseToken, {}, now + 2), true);
    assert.equal(store.finishStoredJob(running.jobId, running.leaseToken, {}, running.hardDeadline), false);
    assert.equal(store.getJobForWorker(running.jobId, running.leaseToken, running.hardDeadline), null);
    const fresh = store.enqueueJob(busy, 'check_run', { targets: ['a.mjs'] }, { now: running.hardDeadline });
    assert.notEqual(fresh.jobId, running.jobId);
    store.recoverExpiredJobs({ now: running.hardDeadline });
    assert.equal(store.getStoredJob(busy, running.jobId).status, 'error');
    assert.equal(store.getStoredJob(busy, fresh.jobId).status, 'queued');
});

test('bound MCP enqueue does not adopt an unbound local payload', async t => {
    const home = mkdtempSync(join(tmpdir(), 'ci-job-separate-'));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    process.env.CODEINTEL_HOME = home;
    const store = await import('../src/coordinator/store.mjs');
    const root = mkdtempSync(join(home, 'root-'));
    const first = store.enqueueJob(root, 'check_run', { targets: ['legacy.mjs'] });
    const second = store.enqueueJob(root, 'check_run', { targets: ['fresh.mjs'] }, { source: 'mcp' });
    assert.notEqual(first.jobId, second.jobId);
    assert.deepEqual(store.getStoredJob(root, first.jobId).payload.targets, ['legacy.mjs']);
    assert.deepEqual(store.getStoredJob(root, second.jobId).payload.targets, ['fresh.mjs']);
});

test('MCP worker checks its recorded project before loading project settings', async t => {
    const home = mkdtempSync(join(tmpdir(), 'ci-job-binding-'));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    process.env.CODEINTEL_HOME = home;
    const store = await import('../src/coordinator/store.mjs');
    const { main } = await import('../src/cli.mjs');
    for (const [source, reason] of [['mcp', 'old-record'], ['watcher', 'old-record'], ['mcp', 'replaced-directory']]) {
        const root = mkdtempSync(join(home, 'project-'));
        const job = store.enqueueJob(root, 'check_run', { targets: [] }, { source });
        const lease = store.claimNextJob('test');
        assert.equal(lease.jobId, job.jobId);
        assert.ok(store.getJobForWorker(job.jobId, lease.leaseToken).rootIdentity);
        if (reason === 'old-record') {
            const db = store.openCoordinatorDb();
            try { db.prepare('DELETE FROM job_root_bindings WHERE job_id=?').run(job.jobId); }
            finally { db.close(); }
        } else {
            renameSync(root, root + '-old');
            mkdirSync(root);
        }
        await main(['__job', '--jobid', job.jobId, '--lease-token', lease.leaseToken]);
        const recorded = store.getStoredJob(root, job.jobId);
        assert.equal(recorded.status, 'error');
        assert.match(recorded.error, /project registration/);
    }
});
