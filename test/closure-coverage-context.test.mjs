import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const HOME = mkdtempSync(join(tmpdir(), 'ci-home-closure-context-'));
process.env.CODEINTEL_HOME = HOME;

const { openDb } = await import('../src/core/db.mjs');
const { main } = await import('../src/cli.mjs');
const { loadConfig } = await import('../src/core/config.mjs');
const { projectConfigPath } = await import('../src/core/paths.mjs');
const { reindex } = await import('../src/index/indexer.mjs');
const { buildChunkWriter } = await import('../src/search/chunkPipeline.mjs');
const {
    buildCoverageMatrix,
    coverageAffectedDetailed,
    coverageMatrixSize,
    ensureCoverageTable,
} = await import('../src/checks/coverage.mjs');
const { contextPack } = await import('../src/structural/contextPack.mjs');

function write(root, rel, content) {
    const abs = join(root, rel);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, content);
}

function git(root, args) {
    const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', windowsHide: true });
    assert.equal(result.status, 0, result.stderr || `git ${args.join(' ')}`);
    return result.stdout || '';
}

test('coverage read paths do not create a missing table and return an explicit unbuilt state', () => {
    const root = mkdtempSync(join(tmpdir(), 'ci-coverage-readonly-'));
    const db = openDb(join(root, 'legacy.db'), { create: true, vec: false });
    db.exec('CREATE TABLE sentinel(value TEXT)');
    const before = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").all();

    assert.equal(ensureCoverageTable(db), false);
    assert.equal(coverageMatrixSize(db), 0);
    assert.deepEqual(coverageAffectedDetailed(db, { changedFiles: ['lib.mjs'] }), { built: false, tests: [], reasons: {} });
    assert.deepEqual(db.prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").all(), before);

    const build = buildCoverageMatrix(db, root, ['test/missing.test.mjs']);
    assert.equal(build.built, false);
    assert.equal(build.failed, 1);
    assert.match(build.failures[0].error, /coverage_matrix/);
    assert.deepEqual(db.prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").all(), before);
    db.close();
    rmSync(root, { recursive: true, force: true });
});

test('failed and timed-out coverage runs keep last-known-good rows and return compact diagnostics', () => {
    const root = mkdtempSync(join(tmpdir(), 'ci-coverage-stale-'));
    write(root, 'lib.mjs', 'export function used() { return 1; }\n');
    write(
        root,
        'test/fail.test.mjs',
        "import { test } from 'node:test';\nimport { used } from '../lib.mjs';\nconsole.log('coverage stdout marker', used());\nprocess.stderr.write('coverage stderr marker\\n');\ntest('fails', () => { throw new Error('intentional coverage failure'); });\n",
    );
    write(root, 'test/hang.test.mjs', "import { test } from 'node:test';\ntest('hangs', async () => { console.log('hang fixture entered'); await new Promise(resolve => setTimeout(resolve, 60000)); });\n");
    const db = openDb(join(root, 'coverage.db'), { create: true, vec: false });
    db.exec(`CREATE TABLE coverage_matrix (
      test_file TEXT NOT NULL, covered_path TEXT NOT NULL, covered_fn TEXT NOT NULL, updated_at INTEGER,
      PRIMARY KEY (test_file, covered_path, covered_fn)
    )`);
    const insert = db.prepare('INSERT INTO coverage_matrix(test_file,covered_path,covered_fn,updated_at) VALUES(?,?,?,?)');
    insert.run('test/fail.test.mjs', 'old.mjs', 'oldFail', 1);
    insert.run('test/hang.test.mjs', 'old.mjs', 'oldHang', 1);

    // Keep the ordinary failure and intentional timeout in separate invocations: under the
    // parallel full suite, process startup itself can exceed the hang-test timeout.
    const failed = buildCoverageMatrix(db, root, ['test/fail.test.mjs'], { timeoutMs: 5000 });
    const timed = buildCoverageMatrix(db, root, ['test/hang.test.mjs'], { timeoutMs: 5000 });
    assert.equal(failed.built, true);
    assert.equal(failed.failed, 1);
    assert.equal(failed.stale, 1);
    assert.equal(failed.succeeded, 0);
    assert.ok(failed.failures.some((item) => item.status !== 0 && /stdout marker/.test(item.stdout)));
    assert.ok(failed.failures.every((item) => typeof item.stdout === 'string' && typeof item.stderr === 'string'));
    assert.ok(failed.failures.some((item) => /stderr marker/.test(item.stdout + item.stderr)), 'child stderr is retained even when node:test multiplexes it into TAP stdout');
    assert.equal(timed.failed, 1);
    assert.equal(timed.stale, 1);
    assert.ok(timed.failures.some(item => item.timedOut === true && item.stdout.includes('hang fixture entered')), 'the executing test reached the timeout');
    assert.deepEqual(
        db.prepare('SELECT test_file,covered_path,covered_fn FROM coverage_matrix ORDER BY test_file').all().map((row) => ({ ...row })),
        [
            { test_file: 'test/fail.test.mjs', covered_path: 'old.mjs', covered_fn: 'oldFail' },
            { test_file: 'test/hang.test.mjs', covered_path: 'old.mjs', covered_fn: 'oldHang' },
        ],
    );
    db.close();
    rmSync(root, { recursive: true, force: true });
});

test('batch context_pack shares churn history work and reports exact budget omissions', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ci-context-batch-churn-'));
    write(root, '.gitignore', '.codeintel/\n');
    write(
        root,
        'lib.mjs',
        Array.from({ length: 8 }, (_, i) => `export function fn${i}(value) { return value + ${i}; }`).join('\n') + '\n',
    );
    git(root, ['init']);
    git(root, ['add', '.']);
    git(root, ['-c', 'user.name=CodeIntel Test', '-c', 'user.email=codeintel@example.invalid', 'commit', '-m', 'fixture']);
    await main(['init', '--root', root]);
    writeFileSync(projectConfigPath(root), JSON.stringify({ embedder: 'hash' }));
    const cfg = loadConfig(root);
    reindex(root, cfg, { onChangedFile: buildChunkWriter(cfg) });

    const symbols = Array.from({ length: 8 }, (_, i) => ({ name: `fn${i}`, file: 'lib.mjs' }));
    const full = await contextPack(root, cfg, { symbols: symbols.slice(0, 3), sections: ['definition', 'churn'], budget_chars: 20_000 });
    assert.equal(full.requestedCount, 3);
    assert.equal(full.returnedCount, 3);
    assert.equal(full.omittedCount, 0);
    assert.ok(full.diagnostics.churnPatchProcesses <= 1, `one file must need <=1 patch-history process: ${JSON.stringify(full.diagnostics)}`);
    assert.ok(full.diagnostics.churnGitProcesses <= 4, `git metadata/history work must be constant for the batch, not per symbol: ${JSON.stringify(full.diagnostics)}`);
    assert.ok(full.packs.every((pack) => pack.sections.churn.totalCommits === 1));

    const bounded = await contextPack(root, cfg, { symbols, sections: ['definition'], budget_chars: 512 });
    assert.equal(bounded.requestedCount, symbols.length);
    assert.equal(bounded.returnedCount, bounded.packs.length);
    assert.equal(bounded.count, bounded.returnedCount);
    assert.equal(bounded.omittedCount, bounded.requestedCount - bounded.returnedCount);
    assert.ok(bounded.omittedCount > 0, 'tiny budget must honestly report omitted packets');
    assert.ok(JSON.stringify(bounded).length <= bounded.budget.limit, 'batch wrapper itself stays inside the budget');
    rmSync(root, { recursive: true, force: true });
});

test.after(() => rmSync(HOME, { recursive: true, force: true }));
