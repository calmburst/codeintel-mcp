import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import child, { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { syncBuiltinESMExports } from 'node:module';
import fs, { linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { tryAcquireResource, releaseResource } from '../src/coordinator/store.mjs';
import { changedFiles } from '../src/commands/agentCmd.mjs';
import { IdleScheduler } from '../src/index/scheduler.mjs';
import { loadConfig } from '../src/core/config.mjs';
import { openIndexDb } from '../src/core/db.mjs';
import { vectorSchemaSql } from '../src/core/schema.mjs';
import { profilePath, recordProfile, profileSummary } from '../src/core/profile.mjs';
import { runJobWork } from '../src/checks/l2runners.mjs';
import { runEslint, runTsc } from '../src/checks/runners/staticRunners.mjs';
import { aggregateStatus } from '../src/checks/normalize.mjs';
import { buildCoverageMatrix } from '../src/checks/coverage.mjs';
import { callers, callees } from '../src/structural/structural.mjs';

const dir = mkdtempSync(join(tmpdir(), 'ci-ts-release-'));
process.env.CODEINTEL_HOME = join(dir, 'operator');
test.after(() => rmSync(dir, { recursive: true, force: true }));
const project = () => mkdtempSync(join(dir, 'project-'));

test('a live resource owner survives TTL and releases explicitly', () => {
    assert.ok(tryAcquireResource('fixture', 'A', { now: 1, leaseMs: 1 }));
    assert.equal(tryAcquireResource('fixture', 'B', { now: 3 }), false);
    releaseResource('fixture', 'A');
    assert.ok(tryAcquireResource('fixture', 'B', { now: 4 }));
});

test('a process dying with the PowerShell lock releases the handle for the next run', async () => {
    const root = project();
    const env = { ...process.env, CI_LOCK: join(root, 'reindex.lock'),
        CI_LOCK_HELPER: fileURLToPath(new URL('../scripts/codeintel-path-boundary.ps1', import.meta.url)) };
    const args = ['-NoProfile', '-NonInteractive', '-Command'];
    const owner = spawn('pwsh', [...args, ". $env:CI_LOCK_HELPER; $held = Open-CodeIntelReindexLock $env:CI_LOCK; [Console]::WriteLine('ready'); Start-Sleep 60"], { env, windowsHide: true });
    const closed = once(owner, 'close');
    try {
        await Promise.race([once(owner.stdout, 'data'), closed.then(() => { throw Error('fixture lock owner exited early'); })]);
        const probe = ". $env:CI_LOCK_HELPER; if (!(Test-CodeIntelReindexLocked $env:CI_LOCK)) {exit 2}; try {$h=Open-CodeIntelReindexLock $env:CI_LOCK; $h.Dispose(); exit 3} catch {exit 0}";
        execFileSync('pwsh', [...args, probe], { env, windowsHide: true });
    } finally { owner.kill('SIGKILL'); await closed; }
    execFileSync('pwsh', [...args, ". $env:CI_LOCK_HELPER; if (Test-CodeIntelReindexLocked $env:CI_LOCK) {exit 2}; $h=Open-CodeIntelReindexLock $env:CI_LOCK; $h.Dispose()"], { env, windowsHide: true });
});

test('uncommitted includes staged content restored in the working tree', () => {
    const root = project();
    const git = (...args) => execFileSync('git', ['-C', root, '-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args]);
    git('init', '-q');
    const file = join(root, 'x.mts');
    writeFileSync(file, 'original'); git('add', '.'); git('commit', '-qm', 'initial');
    writeFileSync(file, 'staged'); git('add', '.'); writeFileSync(file, 'original');
    assert.deepEqual(changedFiles(root), ['x.mts']);
});

test('failed scheduler batch reports failure and is retried on the next notification', async () => {
    const seen = [];
    const scheduler = new IdleScheduler({ watermarkMs: 1, run(batch) {
        seen.push(batch);
        if (seen.length === 1) throw new Error('fixture reconcile failed');
    } });
    scheduler.notify('first'); scheduler.timer.ref();
    await assert.rejects(scheduler.waitIdle(), /fixture reconcile/);
    await assert.rejects(scheduler.waitIdle(), /fixture reconcile/);
    scheduler.notify('second'); scheduler.timer.ref();
    await scheduler.waitIdle();
    assert.deepEqual(seen, [['first'], ['first', 'second']]);
});

test('invalid dimensions fail before DDL and legacy vectors migrate to cosine intact', () => {
    for (const bad of [0, -2, 1.5, '768', 8193]) assert.throws(() => vectorSchemaSql(bad));
    for (const dim of [1, 8192]) openIndexDb(project(), { create: true, embedDim: dim }).close();
    const root = project();
    mkdirSync(join(root, '.codeintel'));
    const cfg = join(root, '.codeintel/config.json');
    writeFileSync(cfg, JSON.stringify({ embedder: 'hash', embedDim: '768' }));
    assert.throws(() => loadConfig(root));
    const db = openIndexDb(root, { create: true, embedDim: 2 });
    db.exec("DROP TABLE vec_chunks; CREATE VIRTUAL TABLE vec_chunks USING vec0(chunk_id INTEGER PRIMARY KEY,embedding FLOAT[2]); UPDATE meta SET value='9' WHERE key='schema_version'");
    db.prepare('INSERT INTO vec_chunks VALUES(?,?)').run(1n, new Float32Array([3, 0]));
    db.close();
    const updated = openIndexDb(root, { embedDim: 2 });
    try {
        const row = updated.prepare("SELECT chunk_id,distance FROM vec_chunks WHERE embedding MATCH '[1,0]' AND k=1").get();
        assert.equal(row.chunk_id, 1); assert.equal(row.distance, 0);
    } finally { updated.close(); }
});

test('waitIdle waits for the retry prompted during a failed batch', async () => {
    const entered = Promise.withResolvers(), proceed = Promise.withResolvers();
    const retried = Promise.withResolvers(), finish = Promise.withResolvers();
    const scheduler = new IdleScheduler({ watermarkMs: 1, async run(paths) {
        if (paths.includes('second')) { retried.resolve(paths); await finish.promise; return; }
        entered.resolve(); await proceed.promise; throw Error('first failed');
    } });
    const timer = setTimeout(() => {}, 4000);
    try {
        scheduler.notify('first'); const first = scheduler.waitIdle();
        await entered.promise; scheduler.notify('second'); proceed.resolve();
        await assert.rejects(first, /first failed/);
        assert.deepEqual((await retried.promise).sort(), ['first','second']);
        const idle = scheduler.waitIdle(); finish.resolve(); await idle;
    } finally { clearTimeout(timer); scheduler.stop(); }
});

test('profiling refuses linked profile files for both reading and appending', () => {
    const root = project(); mkdirSync(join(root, '.codeintel'));
    const outside = join(dir, 'original.jsonl');
    const bytes = JSON.stringify({ v: 1, ts: Date.now(), tool: 'outside', ok: true }) + '\n';
    writeFileSync(outside, bytes); linkSync(outside, profilePath(root));
    assert.equal(recordProfile(root, { tool: 'append' }), false);
    assert.equal(readFileSync(outside, 'utf8'), bytes);
    assert.equal(profileSummary(root).events, 0);
});

test('first profile append pins the newly created directory before opening the file', () => {
    const root = project(), path = profilePath(root);
    const parent = join(path, '..');
    let opened = false;
    const open = fs.openSync, stat = fs.lstatSync;
    const openSpy = mock.method(fs, 'openSync', (...args) => {
        const fd = open(...args);
        if (args[0] === path) opened = true;
        return fd;
    });
    const statSpy = mock.method(fs, 'lstatSync', (...args) => {
        const result = stat(...args);
        if (opened && args[0] === parent && args[1]?.bigint && result) result.ino += 1n;
        return result;
    });
    syncBuiltinESMExports();
    try { assert.equal(recordProfile(root, { tool: 'fixture' }), false); }
    finally { statSpy.mock.restore(); openSpy.mock.restore(); syncBuiltinESMExports(); }
    assert.ok(opened);
    assert.equal(readFileSync(path).length, 0);
});

test('web-only affected plan is explicitly incomplete and never cached as successful', async () => {
    const root = project(); mkdirSync(join(root, 'apps/web'), { recursive: true });
    writeFileSync(join(root, 'apps/web/foo.ts'), 'export const foo = 1');
    const cfg = loadConfig(root);
    openIndexDb(root, { create: true, embedDim: cfg.embedDim }).close();
    const result = await runJobWork(root, cfg, 'test_affected', { changedFiles: ['apps/web/foo.ts'] });
    assert.equal(result.web.status, 'not-run');
    assert.equal(result.complete, false);
    const db = openIndexDb(root);
    try { assert.equal(db.prepare("SELECT COUNT(*) AS n FROM check_cache WHERE target='tests:affected'").get().n, 0); }
    finally { db.close(); }
    mkdirSync(join(root, 'test'));
    writeFileSync(join(root, 'test/ok.test.mjs'), "import { test } from 'node:test'; test('ordinary', () => {});");
    const mixed = await runJobWork(root, cfg, 'test_affected', { changedFiles: ['test/ok.test.mjs', 'apps/web/foo.ts'] });
    assert.ok(mixed.serverTestsRun > 0);
    assert.equal(mixed.web.status, 'not-run');
    assert.equal(mixed.complete, false);
});

test('failed ESLint configuration produces an error diagnostic', async () => {
    const root = project(), pkg = join(root, 'node_modules/eslint');
    mkdirSync(pkg, { recursive: true });
    writeFileSync(join(pkg, 'package.json'), '{"version":"1.0.0","main":"index.cjs"}');
    writeFileSync(join(pkg, 'index.cjs'), 'exports.ESLint = class { constructor() {throw Error("bad config")} }');
    writeFileSync(join(root, 'f.mjs'), '');
    const result = await runEslint(root, 'f.mjs');
    assert.equal(aggregateStatus(result.diagnostics), 'error');
    assert.equal(result.diagnostics[0].code, 'ESLINT_RUNNER_FAILED');
});

test('missing or malformed V8 data preserves the last successful coverage rows', () => {
    const root = project(); writeFileSync(join(root, 'sample.test.mjs'), '');
    const db = openIndexDb(root, { create: true });
    db.prepare('INSERT INTO coverage_matrix VALUES(?,?,?,?)').run('sample.test.mjs','lib.mjs','fn',1);
    for (const content of [null, '{', '{}', JSON.stringify({ result: [{ url: 'node:internal/example', functions: [] }] }),
        JSON.stringify({ result: [{ url: 'file:///module', functions: [{ functionName: 'fn' }] }] })]) {
        const spawn = mock.method(child, 'spawnSync', (_cmd, _args, opts) => {
            if (content !== null) writeFileSync(join(opts.env.NODE_V8_COVERAGE, 'coverage-fixture.json'), content);
            return { status: 0 };
        });
        syncBuiltinESMExports();
        try {
            const result = buildCoverageMatrix(db, root, ['sample.test.mjs']);
            assert.equal(result.succeeded, 0); assert.ok(result.failures.length);
            assert.equal(db.prepare('SELECT covered_fn FROM coverage_matrix').get().covered_fn, 'fn');
        } finally { spawn.mock.restore(); syncBuiltinESMExports(); }
    }
    db.close();
});

test('a warm pre-v7 language service reports a changed invalid project config', async () => {
    const root = project(), modules = join(root, 'node_modules');
    mkdirSync(modules);
    const req = createRequire(import.meta.url);
    symlinkSync(join(req.resolve('typescript-parser/package.json'), '..'), join(modules, 'typescript'), process.platform === 'win32' ? 'junction' : 'dir');
    writeFileSync(join(root, 'f.ts'), 'export const x = 1;');
    const config = join(root, 'tsconfig.json');
    writeFileSync(config, '{"files":["f.ts"]}');
    assert.equal(aggregateStatus((await runTsc(root, 'f.ts')).diagnostics), 'ok');
    writeFileSync(config, '{"compilerOptions":{"nonexistentSetting":true},"files":["f.ts"]}');
    assert.equal(aggregateStatus((await runTsc(root, 'f.ts')).diagnostics), 'error');
});

test('qualified CRG queries exclude a different file with the same suffix', () => {
    const root = project(); mkdirSync(join(root, '.code-review-graph'));
    const db = new DatabaseSync(join(root, '.code-review-graph/graph.db'));
    db.exec("CREATE TABLE nodes(qualified_name,file_path,kind,name,line_start); CREATE TABLE edges(source_qualified,target_qualified,kind); INSERT INTO nodes VALUES('one','src/f.ts','function','f',1),('two','nested/src/f.ts','function','f',1),('x','x.ts','function','x',1); INSERT INTO edges VALUES('two','x','CALLS'),('x','two','CALLS')");
    db.close();
    const ref = { name:'f', file:'src/f.ts', kind:'function', line:1 };
    assert.equal(callers(root, ref).count, 0); assert.equal(callees(root, ref).count, 0);
    assert.equal(callers(root, { ...ref, file:'nested/src/f.ts' }).count, 1);
});
