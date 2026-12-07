// M5 DoD: составной ключ кеша + инвалидация; нормализатор LSP + агрегация; check_status L0 <100мс без процессов;
// affected-резолвер (reverse import-граф + filename + функц-сигнал + деградация >20); L1-прогон.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const HOME = mkdtempSync(join(tmpdir(), 'ci-home-m5-'));
process.env.CODEINTEL_HOME = HOME;

const { loadConfig } = await import('../src/core/config.mjs');
const { openIndexDb } = await import('../src/core/db.mjs');
const { indexStatus } = await import('../src/core/index.mjs');
const { main } = await import('../src/cli.mjs');
const { reindex } = await import('../src/index/indexer.mjs');
const { computeCacheKey } = await import('../src/checks/cacheKey.mjs');
const { putResult, getStatus, invalidate, statusSummary, toolVersion } = await import('../src/checks/cache.mjs');
const { diag, Severity, aggregateStatus } = await import('../src/checks/normalize.mjs');
const { resolveAffected } = await import('../src/checks/affected.mjs');

function mkProj(files) {
    const root = mkdtempSync(join(tmpdir(), 'ci-m5-'));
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

test('нормализатор: agg статуса error>warning>ok; форма diag', () => {
    assert.equal(aggregateStatus([]), 'ok');
    assert.equal(aggregateStatus([{ severity: 2 }]), 'warning');
    assert.equal(aggregateStatus([{ severity: 2 }, { severity: 1 }]), 'error');
    const d = diag({ source: 'tsc', file: 'C:/x/a.ts', line: 5, character: 3, severity: Severity.Error, code: 'TS2345', message: 'x' });
    assert.equal(d.severity, 1);
    assert.equal(d.range.start.line, 4); // 0-based
    assert.match(d.uri, /^file:\/\//);
});

test('составной ключ: учитывает target и меняется при правке содержимого/tool_version', async () => {
    const root = mkProj({
        'a.mjs': "import './b.mjs';\nexport const a=1;\n",
        'b.mjs': 'export const b=1;\n',
        'same1.mjs': 'export const same=1;\n',
        'same2.mjs': 'export const same=1;\n',
    });
    const cfg = await initIndex(root);
    const db = openIndexDb(root, { embedDim: cfg.embedDim });
    const k1 = computeCacheKey(db, root, 'a.mjs', 'eslint', 'v1');
    const k1b = computeCacheKey(db, root, 'a.mjs', 'eslint', 'v1');
    assert.equal(k1, k1b, 'ключ детерминирован');
    const kVer = computeCacheKey(db, root, 'a.mjs', 'eslint', 'v2');
    assert.notEqual(k1, kVer, 'смена tool_version → новый ключ');
    assert.notEqual(
        computeCacheKey(db, root, 'same1.mjs', 'eslint', 'v1'),
        computeCacheKey(db, root, 'same2.mjs', 'eslint', 'v1'),
        'одинаковое содержимое разных targets не сталкивается по PK',
    );
    db.close();
    // правка содержимого b.mjs (dep) → closure_hash сдвигается → ключ a.mjs другой
    writeFileSync(join(root, 'b.mjs'), 'export const b=2;\n');
    reindex(root, cfg);
    const db2 = openIndexDb(root, { embedDim: cfg.embedDim });
    const k2 = computeCacheKey(db2, root, 'a.mjs', 'eslint', 'v1');
    db2.close();
    assert.notEqual(k1, k2, 'правка зависимости инвалидирует ключ (closure_hash)');
    rmSync(root, { recursive: true, force: true });
});

test('кеш roundtrip + TTL: putResult → getStatus; устаревание → stale; смена версии → промах', async () => {
    const root = mkProj({ 'm.mjs': 'export const m=1;\n' });
    const cfg = await initIndex(root);
    const db = openIndexDb(root, { embedDim: cfg.embedDim });
    const diags = [diag({ source: 'eslint', file: join(root, 'm.mjs'), severity: Severity.Error, code: 'no-x', message: 'bad' })];
    putResult(db, root, { target: 'm.mjs', checkType: 'eslint', runnerVersion: '9.0.0', diagnostics: diags, ttlMs: 2000 });
    const s = getStatus(db, root, { target: 'm.mjs', checkType: 'eslint', runnerVersion: '9.0.0' });
    assert.equal(s.status, 'error');
    assert.equal(s.diagnostics[0].level, 'L0');
    assert.equal(s.diagnostics[0].fresh, 'cache');
    // другая версия раннера → ключ не совпадёт → промах
    assert.equal(getStatus(db, root, { target: 'm.mjs', checkType: 'eslint', runnerVersion: '8.0.0' }), null);
    // Состариваем запись детерминированно: wall-clock sleep флапает под параллельной нагрузкой suite.
    db.prepare('UPDATE check_cache SET computed_at=? WHERE target=? AND check_type=?').run(Date.now() - 3000, 'm.mjs', 'eslint');
    const s2 = getStatus(db, root, { target: 'm.mjs', checkType: 'eslint', runnerVersion: '9.0.0' });
    assert.equal(s2.status, 'stale');
    db.close();
    rmSync(root, { recursive: true, force: true });
});

test('statusSummary схлопывает исторические cache-key по target/checkType', async () => {
    const root = mkProj({ 'm.mjs': 'export const m=1;\n' });
    const cfg = await initIndex(root);
    const db = openIndexDb(root, { embedDim: cfg.embedDim });
    const diags = [diag({ source: 'eslint', file: join(root, 'm.mjs'), severity: Severity.Error, code: 'no-x', message: 'bad' })];
    putResult(db, root, { target: 'm.mjs', checkType: 'eslint', runnerVersion: '9.0.0', diagnostics: diags, ttlMs: cfg.checkTtlMs });
    await new Promise((r) => setTimeout(r, 20));
    putResult(db, root, { target: 'm.mjs', checkType: 'eslint', runnerVersion: '10.0.0', diagnostics: [], ttlMs: cfg.checkTtlMs });
    db.prepare(
        'INSERT INTO check_cache(cache_key,check_type,target,status,diagnostics,computed_at,ttl_ms,tool_version) VALUES(?,?,?,?,?,?,?,?)',
    ).run('legacy-cache-key', 'eslint', 'legacy.mjs', 'ok', '[]', Date.now(), null, 'codeintel@legacy/cache-v1:eslint:1');
    db.close();

    const s = statusSummary(root, cfg, {});
    assert.equal(s.count, 1);
    assert.equal(s.errors, 0);
    assert.deepEqual(
        s.items.map(({ target, checkType, status }) => ({ target, checkType, status })),
        [{ target: 'm.mjs', checkType: 'eslint', status: 'ok' }],
    );
    const index = await indexStatus(root, { refresh: false });
    assert.equal(index.checks, 1, 'index status counts effective current target/check pairs');
    assert.equal(index.checkCacheEntries, 2, 'current runner generations remain observable');
    assert.equal(index.obsoleteCheckCacheEntries, 1, 'old cache generations are reported separately');
    rmSync(root, { recursive: true, force: true });
});

test('statusSummary ограничивает items, но сохраняет точные totals и приоритет ошибок', async () => {
    const root = mkProj({ 'm.mjs': 'export const m=1;\n' });
    const cfg = await initIndex(root);
    const db = openIndexDb(root, { embedDim: cfg.embedDim });
    const insert = db.prepare(
        'INSERT INTO check_cache(cache_key,check_type,target,status,diagnostics,computed_at,ttl_ms,tool_version) VALUES(?,?,?,?,?,?,?,?)',
    );
    for (let i = 0; i < 130; i++) {
        insert.run(
            `bounded-${i}`,
            'eslint',
            `file-${String(i).padStart(3, '0')}.mjs`,
            i === 129 ? 'error' : 'ok',
            '[]',
            Date.now() - i,
            null,
            toolVersion('eslint', 'test'),
        );
    }
    db.close();

    const summary = statusSummary(root, cfg, { limit: 10 });
    assert.equal(summary.count, 130);
    assert.equal(summary.returned, 10);
    assert.equal(summary.omitted, 120);
    assert.equal(summary.truncated, true);
    assert.equal(summary.errors, 1);
    assert.equal(summary.items[0].status, 'error');
    rmSync(root, { recursive: true, force: true });
});

test('check_status L0 <100мс без запуска процессов', async () => {
    const root = mkProj({ 'm.mjs': 'export const m=1;\n' });
    const cfg = await initIndex(root);
    const db = openIndexDb(root, { embedDim: cfg.embedDim });
    putResult(db, root, { target: 'm.mjs', checkType: 'eslint', runnerVersion: '9', diagnostics: [], ttlMs: cfg.checkTtlMs });
    db.close();
    const { checkStatusL0 } = await import('../src/checks/policy.mjs');
    const t0 = performance.now();
    for (let i = 0; i < 50; i++) checkStatusL0(root, cfg, 'm.mjs');
    const avg = (performance.now() - t0) / 50;
    assert.ok(avg < 100, `L0 avg ${avg.toFixed(2)}ms должно быть <100`);
    rmSync(root, { recursive: true, force: true });
});

test('affected: reverse import-граф находит тест, импортирующий изменённый модуль', async () => {
    const root = mkProj({
        'mod.mjs': 'export function target(){ return 1; }\n',
        'consumer.mjs': "import { target } from './mod.mjs';\nexport const u = target();\n",
        'test/mod.test.mjs': "import { target } from '../mod.mjs';\nimport assert from 'node:assert';\nassert.ok(target);\n",
    });
    const cfg = await initIndex(root);
    const r = resolveAffected(root, cfg, { changedFiles: ['mod.mjs'] });
    assert.ok(r.serverTests.includes('test/mod.test.mjs'), 'тест, импортирующий mod, попал в affected');
    assert.ok(!r.degraded);
    rmSync(root, { recursive: true, force: true });
});

test('affected: filename-эвристика и функц-сигнал', async () => {
    const root = mkProj({
        'Commissions.mjs': 'export function getPrioritizedData(){ return 1; }\n',
        'test/Commissions.test.mjs': "import { getPrioritizedData } from '../Commissions.mjs';\n",
        'test/unrelated.test.mjs': 'export const z=1;\n',
    });
    const cfg = await initIndex(root);
    const r = resolveAffected(root, cfg, { changedFiles: ['Commissions.mjs'], changedSymbols: ['getPrioritizedData'] });
    assert.ok(r.serverTests.includes('test/Commissions.test.mjs'));
    assert.ok(!r.serverTests.includes('test/unrelated.test.mjs'));
    assert.match(r.method, /func-graph/);
    rmSync(root, { recursive: true, force: true });
});

test('affected: широкий blast radius → деградация к полному сьюту', async () => {
    const files = { 'core.mjs': 'export const c=1;\n' };
    for (let i = 0; i < 5; i++) files[`u${i}.mjs`] = `import './core.mjs';\nexport const v${i}=1;\n`;
    const root = mkProj(files);
    const cfg = await initIndex(root);
    cfg.affectedDegradeThreshold = 2; // занижаем порог для теста
    const r = resolveAffected(root, cfg, { changedFiles: ['core.mjs'] });
    assert.equal(r.degraded, true);
    assert.equal(r.serverTests, 'ALL');
    assert.match(r.method, /full/);
    rmSync(root, { recursive: true, force: true });
});

test('vitest-ветвь: изменения apps/web идут в related, не в serverTests', async () => {
    const root = mkProj({
        'apps/web/lib/x.ts': 'export const x = 1;\n',
        'apps/web/components/__tests__/x.test.ts': "import { x } from '../../lib/x';\n",
    });
    const cfg = await initIndex(root);
    const r = resolveAffected(root, cfg, { changedFiles: ['apps/web/lib/x.ts'] });
    assert.ok(r.vitest.related.includes('apps/web/lib/x.ts'));
    assert.ok(Array.isArray(r.serverTests) && !r.serverTests.some((t) => t.startsWith('apps/web')));
    rmSync(root, { recursive: true, force: true });
});

test.after(() => rmSync(HOME, { recursive: true, force: true }));
