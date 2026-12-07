// M6 DoD: L2 не блокирует (jobId, detached, опрос); coverage-matrix даёт субфайловую точность функция→тест
// (авторитет для рантайма, что не видит статический граф); build/e2e — отдельные jobId-команды;
// агент НЕ запускает L2 на idle (L1 = только статанализ).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync, readdirSync, existsSync, unlinkSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const HOME = mkdtempSync(join(tmpdir(), 'ci-home-m6-'));
process.env.CODEINTEL_HOME = HOME;

const { loadConfig } = await import('../src/core/config.mjs');
const { projectDir } = await import('../src/core/paths.mjs');
const { openIndexDb } = await import('../src/core/db.mjs');
const { main } = await import('../src/cli.mjs');
const { reindex } = await import('../src/index/indexer.mjs');
const { startJob, getJob, coordinatorStatus } = await import('../src/checks/jobManager.mjs');
const { buildCoverageMatrix, coverageAffected, coverageMatrixSize } = await import('../src/checks/coverage.mjs');
const { runL1 } = await import('../src/checks/policy.mjs');
const { runJobWork } = await import('../src/checks/l2runners.mjs');

function mkProj(files) {
    const root = mkdtempSync(join(tmpdir(), 'ci-m6-'));
    for (const [rel, content] of Object.entries(files)) {
        const abs = join(root, rel);
        mkdirSync(join(abs, '..'), { recursive: true });
        writeFileSync(abs, content);
    }
    return root;
}
async function initIndex(root) {
    await main(['init', '--root', root]);
    const cfg = loadConfig(root);
    reindex(root, cfg);
    return cfg;
}
async function pollJob(root, id, timeoutMs = 30000) {
    const t0 = Date.now();
    for (;;) {
        const j = getJob(root, id);
        if (j && ['done', 'error', 'cancelled'].includes(j.status)) return j;
        if (Date.now() - t0 > timeoutMs) return j || { status: 'timeout' };
        await delay(150);
    }
}

test('jobId не блокирует: startJob возвращает управление до завершения работы', async () => {
    const root = mkProj({ 'a.mjs': 'export const a=1;\n' });
    await initIndex(root);
    const t0 = performance.now();
    const job = startJob(root, 'check_run', { targets: ['a.mjs'] });
    const elapsed = performance.now() - t0;
    // Windows process creation can spike under the full parallel suite; the invariant is that
    // startJob returns a queued/running job instead of waiting for L2 completion.
    assert.ok(elapsed < 3000, `startJob не должен ждать L2-задачу, было ${elapsed.toFixed(0)}ms`);
    assert.ok(['queued', 'running'].includes(job.status));
    assert.ok(job.jobId);
    const done = await pollJob(root, job.jobId);
    assert.equal(done.status, 'done', `задача должна завершиться: ${JSON.stringify(done)}`);
    rmSync(root, { recursive: true, force: true });
});

test('coverage-matrix: субфайловая точность функция→тест (used покрыт, unused — нет)', async () => {
    const root = mkProj({
        'm.mjs': 'export function used(){ return 1; }\nexport function unused(){ return 2; }\n',
        'test/m.test.mjs': "import { test } from 'node:test';\nimport assert from 'node:assert';\nimport { used } from '../m.mjs';\ntest('used', ()=>{ assert.equal(used(), 1); });\n",
    });
    const cfg = await initIndex(root);
    const db = openIndexDb(root, { embedDim: cfg.embedDim });
    const coverage = buildCoverageMatrix(db, root, ['test/m.test.mjs']);
    assert.ok(coverage.logPath);
    assert.ok(isAbsolute(coverage.logPath));
    assert.ok(existsSync(coverage.logPath));
    assert.ok(coverageMatrixSize(db) >= 1, 'матрица не пуста');
    const forUsed = coverageAffected(db, { changedSymbols: ['used'] });
    const forUnused = coverageAffected(db, { changedSymbols: ['unused'] });
    assert.ok(forUsed.includes('test/m.test.mjs'), 'тест покрывает used → affected');
    assert.ok(!forUnused.includes('test/m.test.mjs'), 'тест НЕ покрывает unused → не affected (субфайловая точность)');
    db.close();
    rmSync(root, { recursive: true, force: true });
});

test('test_affected (job): прогон affected node:test, статус done с результатом', async () => {
    const root = mkProj({
        'lib.mjs': 'export function add(a,b){ return a+b; }\n',
        'test/lib.test.mjs': "import { test } from 'node:test';\nimport assert from 'node:assert';\nimport { add } from '../lib.mjs';\ntest('add', ()=>{ console.log('L2_STDOUT_MARKER'); console.error('L2_STDERR_MARKER'); assert.equal(add(2,3), 5); });\n",
    });
    const cfg = await initIndex(root);
    const job = startJob(root, 'test_affected', { changedFiles: ['lib.mjs'] });
    const done = await pollJob(root, job.jobId);
    assert.equal(done.status, 'done');
    assert.ok(done.result.serverTestsRun >= 1, 'прогнан хотя бы один affected-тест');
    assert.ok(done.result.passed >= 1, 'тест прошёл');
    assert.ok(done.result.logPath, 'job возвращает durable logPath');
    assert.ok(isAbsolute(done.result.logPath));
    const fullLog = readFileSync(done.result.logPath, 'utf8');
    assert.match(fullLog, /L2_STDOUT_MARKER/);
    assert.match(fullLog, /L2_STDERR_MARKER/);
    rmSync(root, { recursive: true, force: true });
});

test('test_full script сохраняет полный stdout+stderr в durable job log', async () => {
    const root = mkProj({
        'a.mjs': 'export const a=1;\n',
        'scripts/run-tests.mjs': "process.stdout.write('X'.repeat(300000)); console.log('\\nFULL_STDOUT_MARKER'); console.error('FULL_STDERR_MARKER');\n",
    });
    await initIndex(root);
    const job = startJob(root, 'test_full', {});
    const done = await pollJob(root, job.jobId);
    assert.equal(done.status, 'done');
    assert.equal(done.result.failed, 0);
    const fullLog = readFileSync(done.result.logPath, 'utf8');
    assert.match(fullLog, /FULL_STDOUT_MARKER/);
    assert.match(fullLog, /FULL_STDERR_MARKER/);
    assert.ok(fullLog.length > done.result.failures.join('').length, 'summary bounded, full transcript remains on disk');
    assert.ok(done.result.logBytes > 300000, 'large transcript is preserved in the durable log');
    assert.ok(JSON.stringify(done.result).length < 20000, 'job result stays bounded independently of transcript size');
    rmSync(root, { recursive: true, force: true });
});

test('test subprocess failure without TAP summary becomes a cached synthetic failure', async () => {
    const root = mkProj({
        'a.mjs': 'export const a=1;\n',
        'test/vanished.test.mjs': "import { test } from 'node:test'; test('gone', () => {});\n",
    });
    const cfg = await initIndex(root);
    unlinkSync(join(root, 'test', 'vanished.test.mjs'));
    const result = await runJobWork(root, cfg, 'test_full', {}, { jobId: 'synthetic-failure' });
    assert.notEqual(result.exit, 0);
    assert.ok(result.failed >= 1);
    assert.ok(result.failures.length >= 1);
    assert.ok(result.logPath);
    assert.ok(JSON.stringify(result).length < 20000);
    rmSync(root, { recursive: true, force: true });
});

test('build/e2e — отдельные jobId-команды, не блокируют (контракт L2)', async () => {
    const root = mkProj({ 'a.mjs': 'export const a=1;\n' });
    await initIndex(root);
    const b = startJob(root, 'build', {});
    assert.ok(['queued', 'running'].includes(b.status));
    const done = await pollJob(root, b.jobId);
    assert.equal(done.status, 'done'); // нет apps/web → быстрый ok-результат, но контракт jobId соблюдён
    rmSync(root, { recursive: true, force: true });
});

test('агент НЕ запускает L2 на idle: runL1 не создаёт ни одной задачи (только статанализ)', async () => {
    const root = mkProj({ 'a.mjs': 'export const a=1;\n', 'b.mjs': "import './a.mjs';\nexport const b=2;\n" });
    const cfg = await initIndex(root);
    await runL1(root, cfg, ['a.mjs', 'b.mjs']);
    const jobsDir = join(projectDir(root), 'jobs');
    const jobs = existsSync(jobsDir) ? readdirSync(jobsDir) : [];
    assert.equal(jobs.length, 0, 'L1 не порождает L2-задач (инвариант: агент не запускает L2 авто)');
    rmSync(root, { recursive: true, force: true });
});

test.after(async () => {
    // A terminal job can still have a live drain leader that opens the database.
    const deadline = performance.now() + 10_000;
    while (coordinatorStatus().leader) {
        assert.ok(performance.now() < deadline, 'coordinator did not stop after the M6 tests');
        await delay(50);
    }
    await rm(HOME, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
