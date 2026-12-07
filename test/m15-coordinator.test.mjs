import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';

const HOME = mkdtempSync(join(tmpdir(), 'ci-home-coordinator-'));
process.env.CODEINTEL_HOME = HOME;
process.env.CODEINTEL_COORDINATOR_NO_KICK = '1';

const {
    attachWorker,
    claimNextJob,
    coordinatorSnapshot,
    enqueueJob,
    finishStoredJob,
    getStoredJob,
    isTransientCoordinatorDbError,
    listStoredJobs,
    recoverExpiredJobs,
    updateStoredJobProgress,
} = await import('../src/coordinator/store.mjs');
const { jobSummary } = await import('../src/checks/jobManager.mjs');
const { priorityFor } = await import('../src/coordinator/policy.mjs');

function project() {
    return mkdtempSync(join(tmpdir(), 'ci-coordinator-project-'));
}

function enqueueInWorker(root, gate) {
    return new Promise((resolve, reject) => {
        const worker = new Worker(new URL('./fixtures/coordinator-enqueue-worker.mjs', import.meta.url), {
            workerData: { home: HOME, root, type: 'check_run', payload: { targets: ['b.mjs', 'a.mjs'] }, gate },
        });
        worker.once('message', (message) => message.ok ? resolve(message.job) : reject(new Error(message.error)));
        worker.once('error', reject);
    });
}

test('SQLite locking protocol считается временной конкуренцией и допускает retry', () => {
    assert.equal(isTransientCoordinatorDbError(new Error('database is locked')), true);
    assert.equal(isTransientCoordinatorDbError(new Error('locking protocol')), true);
    assert.equal(isTransientCoordinatorDbError({ code: 'SQLITE_PROTOCOL', message: 'open failed' }), true);
    assert.equal(isTransientCoordinatorDbError(new Error('no such table: jobs')), false);
});

test('concurrent enqueue из независимых SQLite connections даёт один queued job', async () => {
    const root = project();
    const gate = new SharedArrayBuffer(4);
    const jobs = Array.from({ length: 6 }, () => enqueueInWorker(root, gate));
    Atomics.store(new Int32Array(gate), 0, 1);
    Atomics.notify(new Int32Array(gate), 0, 6);
    const results = await Promise.all(jobs);
    assert.equal(new Set(results.map((job) => job.jobId)).size, 1);
    assert.equal(listStoredJobs(root).filter((job) => job.status === 'queued').length, 1);
    assert.equal(results.filter((job) => job.deduplicated).length, 5);
    rmSync(root, { recursive: true, force: true });
});

test('явные reindex-запросы агента имеют максимальный приоритет', () => {
    assert.equal(priorityFor('manual'), 100);
    assert.equal(priorityFor('cli'), 100);
    assert.equal(priorityFor('obsolete-hook'), 50);
});

test('claim сериализует один root, но разрешает два разных root параллельно', () => {
    const rootA = project();
    const rootB = project();
    enqueueJob(rootA, 'fixture_job', { name: 'a1' }, { jobId: 'root-a-1', now: 10_000 });
    enqueueJob(rootA, 'fixture_job', { name: 'a2' }, { jobId: 'root-a-2', now: 10_001 });
    enqueueJob(rootB, 'fixture_job', { name: 'b1' }, { jobId: 'root-b-1', now: 10_002 });

    const first = claimNextJob('test-owner', { now: 20_000, maxWorkers: 2 });
    const second = claimNextJob('test-owner', { now: 20_000, maxWorkers: 2 });
    assert.equal(first.jobId, 'root-a-1');
    assert.equal(second.jobId, 'root-b-1');
    assert.equal(claimNextJob('test-owner', { now: 20_000, maxWorkers: 2 }), null, 'A2 ждёт завершения A1');

    finishStoredJob(first.jobId, first.leaseToken, { status: 'done', result: { ok: true } }, 21_000);
    const third = claimNextJob('test-owner', { now: 21_001, maxWorkers: 2 });
    assert.equal(third.jobId, 'root-a-2');
    finishStoredJob(second.jobId, second.leaseToken, { status: 'done' }, 21_002);
    finishStoredJob(third.jobId, third.leaseToken, { status: 'done' }, 21_003);
    rmSync(rootA, { recursive: true, force: true });
    rmSync(rootB, { recursive: true, force: true });
});

test('протухший lease мёртвого worker восстанавливается с fencing token', () => {
    const root = project();
    enqueueJob(root, 'build', {}, { jobId: 'recover-me', now: 30_000, maxAttempts: 2 });
    const first = claimNextJob('owner-1', { now: 31_000, leaseMs: 10_000 });
    attachWorker(first.jobId, first.leaseToken, 999_999_999, 31_001);
    assert.equal(recoverExpiredJobs({ now: 42_000, leaseMs: 10_000 }), 1);
    assert.equal(getStoredJob(root, first.jobId).status, 'queued');
    const second = claimNextJob('owner-2', { now: 44_000, leaseMs: 10_000 });
    assert.equal(second.jobId, first.jobId);
    assert.notEqual(second.leaseToken, first.leaseToken);
    assert.equal(finishStoredJob(first.jobId, first.leaseToken, { status: 'done' }, 45_000), false, 'старый token отгорожен');
    assert.equal(finishStoredJob(second.jobId, second.leaseToken, { status: 'done' }, 45_001), true);
    rmSync(root, { recursive: true, force: true });
});

test('hard timeout fence-ит даже живой, но зависший worker', () => {
    const root = project();
    enqueueJob(root, 'fixture_hung', {}, { jobId: 'hung-job', priority: 1_000 });
    const claimed = claimNextJob('hung-owner', { leaseMs: 10_000 });
    assert.equal(claimed.jobId, 'hung-job');
    attachWorker(claimed.jobId, claimed.leaseToken, process.pid);
    recoverExpiredJobs({ now: claimed.hardDeadline + 1, leaseMs: 10_000 });
    const fenced = getStoredJob(root, claimed.jobId);
    assert.equal(fenced.status, 'error');
    assert.match(fenced.error, /hard timeout/);
    assert.equal(finishStoredJob(claimed.jobId, claimed.leaseToken, { status: 'done' }), false);
    rmSync(root, { recursive: true, force: true });
});

test('job progress публикуется с fencing и виден в job_status record', () => {
    const root = project();
    enqueueJob(root, 'reindex', { full: true }, { jobId: 'progress-job', now: 50_000 });
    const claimed = claimNextJob('progress-owner', { now: 50_100 });
    assert.equal(updateStoredJobProgress(claimed.jobId, claimed.leaseToken, { phase: 'embedding', completed: 48, total: 96 }, 50_200), true);
    assert.deepEqual(getStoredJob(root, claimed.jobId).progress, { phase: 'embedding', completed: 48, total: 96 });
    assert.equal(updateStoredJobProgress(claimed.jobId, 'stale-token', { phase: 'wrong' }, 50_300), false);
    finishStoredJob(claimed.jobId, claimed.leaseToken, { status: 'done', result: { ok: true } }, 50_400);
    assert.deepEqual(getStoredJob(root, claimed.jobId).progress, { phase: 'embedding', completed: 48, total: 96 });
    rmSync(root, { recursive: true, force: true });
});

test('job list summary не тащит огромные payload/result, explicit record остаётся отдельным контрактом', () => {
    const summary = jobSummary({
        jobId: 'reindex-example',
        status: 'done',
        progress: { phase: 'done', completed: 10, total: 10 },
        payload: { full: true, paths: Array.from({ length: 1000 }, (_, i) => `src/${i}.mjs`) },
        result: {
            changedFileIds: Array.from({ length: 10_000 }, (_, i) => i),
            changedRels: Array.from({ length: 10_000 }, (_, i) => `src/${i}.mjs`),
        },
    });
    assert.equal(summary.jobId, 'reindex-example');
    assert.equal(summary.hasResult, true);
    assert.deepEqual(summary.payloadKeys, ['full', 'paths']);
    assert.equal('payload' in summary, false);
    assert.equal('result' in summary, false);
    assert.ok(JSON.stringify(summary).length < 500);
});

test('legacy running JSON импортируется terminal error и миграция идемпотентна', () => {
    const root = project();
    const jobsDir = join(root, '.codeintel', 'jobs');
    mkdirSync(jobsDir, { recursive: true });
    writeFileSync(join(jobsDir, 'coverage-mpwqqqob-koo3f.json'), JSON.stringify({
        jobId: 'coverage-mpwqqqob-koo3f', type: 'coverage', status: 'running', startedAt: 1780411003787, payload: {},
    }));
    writeFileSync(join(jobsDir, 'done.json'), JSON.stringify({
        jobId: 'done-legacy', type: 'build', status: 'done', startedAt: 1780411000000, endedAt: 1780411001000, payload: {}, result: { ok: true },
    }));
    writeFileSync(join(jobsDir, 'broken.json'), '{');

    const first = listStoredJobs(root);
    const stale = first.find((job) => job.jobId === 'coverage-mpwqqqob-koo3f');
    assert.equal(stale.status, 'error');
    assert.match(stale.error, /legacy worker state unavailable/);
    assert.equal(first.find((job) => job.jobId === 'done-legacy').status, 'done');
    assert.equal(listStoredJobs(root).length, first.length, 'повторный импорт не дублирует строки');
    rmSync(root, { recursive: true, force: true });
});

test('coordinator status показывает durable queue агрегированно', () => {
    const snapshot = coordinatorSnapshot();
    assert.ok(snapshot.counts.done >= 3);
    assert.equal(Array.isArray(snapshot.running), true);
});

test.after(() => rmSync(HOME, { recursive: true, force: true }));
