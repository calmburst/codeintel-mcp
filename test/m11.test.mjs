// DRY-расширение: семантические дубликаты (клики, анти-чейнинг, игнор) + pre-write проверка find_existing.
// Offline 'hash'-эмбеддер — детерминированный лексический сигнал, полный конвейер без сети.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const HOME = mkdtempSync(join(tmpdir(), 'ci-home-m11-'));
process.env.CODEINTEL_HOME = HOME;

const { loadConfig } = await import('../src/core/config.mjs');
const { projectConfigPath, projectDir } = await import('../src/core/paths.mjs');
const { openIndexDb } = await import('../src/core/db.mjs');
const { main } = await import('../src/cli.mjs');
const { reindex } = await import('../src/index/indexer.mjs');
const { buildChunkWriter, embedPending } = await import('../src/search/chunkPipeline.mjs');
const { findDuplicates, maximalCliques } = await import('../src/search/duplicates.mjs');
const { findExisting } = await import('../src/search/findExisting.mjs');
const { loadChunkVectors } = await import('../src/search/cosine.mjs');
const { knn } = await import('../src/search/vector.mjs');

function tmpProject(files) {
    const root = mkdtempSync(join(tmpdir(), 'ci-m11-'));
    for (const [rel, content] of Object.entries(files)) {
        const abs = join(root, rel);
        mkdirSync(join(abs, '..'), { recursive: true });
        writeFileSync(abs, content);
    }
    return root;
}
async function initHashProject(root, extra = {}) {
    await main(['init', '--root', root]);
    writeFileSync(projectConfigPath(root), JSON.stringify({ embedder: 'hash', ...extra }));
    return loadConfig(root);
}
async function indexAndEmbed(root, cfg) {
    reindex(root, cfg, { onChangedFile: buildChunkWriter() });
    await embedPending(root, cfg);
}

// Тело-«донор»: длинное и одинаковое у разных имён → семантический дубль под разными именами.
const sharedBody = (name) =>
    `export function ${name}(schedule, now) {\n` +
    '  const slots = schedule.split(",").map((s) => s.trim()).filter(Boolean);\n' +
    '  const parsed = slots.map((slot) => { const [a, b] = slot.split("-"); return { from: Number(a), to: Number(b) }; });\n' +
    '  const active = parsed.filter((p) => now >= p.from && now <= p.to);\n' +
    '  const next = parsed.find((p) => p.from > now);\n' +
    '  return { active, next: next ? next.from : null, count: parsed.length };\n' +
    '}\n';

test('анти-чейнинг: A~B, B~C, A!~C → клики {A,B} и {B,C}, НЕ {A,B,C}', () => {
    const adj = new Map([
        [0, new Set([1])],
        [1, new Set([0, 2])],
        [2, new Set([1])],
    ]);
    const cliques = maximalCliques([0, 1, 2], adj).map((c) => c.sort((a, b) => a - b));
    assert.equal(cliques.length, 2, 'две клики-пары, а не один мега-кластер');
    assert.ok(!cliques.some((c) => c.length === 3), 'нет ложной клики {A,B,C}');
    const keys = cliques.map((c) => c.join(',')).sort();
    assert.deepEqual(keys, ['0,1', '1,2']);
});

test('negative cosine is preserved as the actual maximum of a duplicate family', async t => {
    const root = tmpProject({ 'a.mjs': sharedBody('first'), 'b.mjs': sharedBody('second') });
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const cfg = await initHashProject(root);
    await indexAndEmbed(root, cfg);
    const db = openIndexDb(root);
    try {
        const ids = db.prepare("SELECT chunk_id FROM chunks WHERE kind='function' ORDER BY chunk_id").all();
        assert.equal(ids.length, 2);
        for (const [i, row] of ids.entries()) {
            const vector = new Float32Array(cfg.embedDim);
            vector[0] = i ? -1 : 1;
            db.prepare('UPDATE vec_chunks SET embedding=? WHERE chunk_id=?').run(vector, BigInt(row.chunk_id));
        }
        const result = findDuplicates(root, cfg, { db, threshold: -1, minLen: 0, kinds: ['function'] });
        assert.equal(result.clusters.length, 1);
        assert.equal(result.clusters[0].maxSim, -1);
        assert.equal(result.clusters[0].avgSim, -1);
    } finally { db.close(); }
});

test('полная клика: 3 взаимно-смежных узла → один кластер размера 3', () => {
    const adj = new Map([
        [0, new Set([1, 2])],
        [1, new Set([0, 2])],
        [2, new Set([0, 1])],
    ]);
    const cliques = maximalCliques([0, 1, 2], adj);
    assert.equal(cliques.length, 1);
    assert.equal(cliques[0].length, 3);
});

test('duplicates: одинаковые тела под разными именами/файлами → кластер найден', async () => {
    const root = tmpProject({
        'parserA.mjs': sharedBody('computeNextTimesA'),
        'parserB.mjs': sharedBody('computeNextTimesB'),
        'unrelated.mjs': 'export function formatRate(v) { return (v * 1.05).toFixed(2) + " RUB"; }\n',
    });
    const cfg = await initHashProject(root);
    await indexAndEmbed(root, cfg);
    const res = findDuplicates(root, cfg, { threshold: 0.85, minLen: 20 });
    const dup = res.clusters.find((c) => c.members.some((m) => /computeNextTimesA/.test(m.symbol)));
    assert.ok(dup, 'кластер с парой computeNextTimes найден');
    assert.ok(dup.size >= 2 && dup.maxSim >= 0.85, 'оба-конца ≥ порога');
    const syms = dup.members.map((m) => m.symbol).sort();
    assert.deepEqual(syms, ['computeNextTimesA', 'computeNextTimesB']);
    // Несвязанная функция не подмешана в кластер дублей.
    assert.ok(!dup.members.some((m) => m.symbol === 'formatRate'));
    rmSync(root, { recursive: true, force: true });
});

test('duplicates: игнор-правило подавляет намеренную пару (SSoT edge/node)', async () => {
    const root = tmpProject({ 'edge.mjs': sharedBody('identityImpl'), 'node.mjs': sharedBody('identityImpl') });
    const cfg = await initHashProject(root, { dupIgnore: ['(edge|node)\\.mjs'] });
    await indexAndEmbed(root, cfg);
    const control = findDuplicates(root, { ...cfg, dupIgnore: [] }, { threshold: 0.85, minLen: 20 });
    assert.ok(control.clusters.some(({ members }) => ['edge.mjs:', 'node.mjs:'].every(prefix => members.some(m => m.loc.startsWith(prefix)))));
    const res = findDuplicates(root, cfg, { threshold: 0.85, minLen: 20 });
    assert.equal(res.pairsAboveThreshold, 0, 'пара edge/node подавлена правилом игнора');
    assert.equal(res.clusters.length, 0);
    writeFileSync(join(projectDir(root), 'dup-ignore.json'), JSON.stringify(cfg.dupIgnore));
    const fromFile = findDuplicates(root, { ...cfg, dupIgnore: [] }, { threshold: 0.85, minLen: 20 });
    assert.equal(fromFile.pairsAboveThreshold, 0, 'внешний dup-ignore.json подавляет ту же пару');
    assert.equal(fromFile.clusters.length, 0);
    rmSync(root, { recursive: true, force: true });
});

test('find-existing: похожее намерение находит существующую реализацию первой', async () => {
    const root = tmpProject({
        'route.mjs': 'export function computeRouteMinutes(distanceKm) { return Math.max(1, distanceKm * 6); }\n',
        'fmt.mjs': 'export function formatCurrencyRate(value) { return value.toFixed(2); }\n',
        'dirty.mjs': 'export function dirtyBanknoteTier(rate, amount) { return rate < 0.5 && amount < 1000; }\n',
    });
    const cfg = await initHashProject(root);
    await indexAndEmbed(root, cfg);
    const r = await findExisting(root, cfg, { intent: 'compute route minutes from distance km' });
    assert.equal(r.mode, 'semantic');
    assert.equal(r.matches[0].symbol, 'computeRouteMinutes', 'верх выдачи — релевантная существующая функция');
    assert.ok(r.topSim > 0 && r.topSim <= 1);
    assert.ok(['almost_certain', 'likely', 'review_candidates', 'none'].includes(r.verdict));
    rmSync(root, { recursive: true, force: true });
});

test('KNN-фильтры и выборочная загрузка не материализуют посторонние векторы', async () => {
    const root = tmpProject({
        'keep/route.mjs': 'export function computeRouteMinutes(distanceKm) { return Math.max(1, distanceKm * 6); }\n',
        'keep/rate.mjs': 'export function formatCurrencyRate(value) { return value.toFixed(2); }\n',
        'drop/route.mjs': 'export function computeRouteMiles(distanceMiles) { return Math.max(1, distanceMiles * 4); }\n',
    });
    const cfg = await initHashProject(root);
    await indexAndEmbed(root, cfg);
    const db = openIndexDb(root, { embedDim: cfg.embedDim });
    try {
        const [anchor] = loadChunkVectors(db, cfg.embedDim, { symbols: ['computeRouteMiles'], kinds: ['function', 'method'] });
        assert.ok(anchor, 'якорный вектор найден');

        const [globalHit] = knn(db, anchor.vec, 1, { kinds: ['function', 'method'] });
        const [globalItem] = loadChunkVectors(db, cfg.embedDim, { ids: [globalHit.chunk_id] });
        assert.ok(globalItem.file.startsWith('drop/'), 'без scope глобальный top-1 остаётся в drop');

        const hits = knn(db, anchor.vec, 1, { kinds: ['function', 'method'], dir: 'keep/' });
        assert.equal(hits.length, 1, 'KNN вернул top-1 из разрешённого каталога, несмотря на более близкий drop');
        const selected = loadChunkVectors(db, cfg.embedDim, { ids: hits.map((hit) => hit.chunk_id) });
        assert.equal(selected.length, hits.length, 'ids-фильтр загрузил только KNN-пул');
        assert.ok(selected.every((item) => item.file.startsWith('keep/')), 'dir-фильтр применён внутри KNN');

        const scoped = await findExisting(root, cfg, {
            intent: 'compute route miles from distance miles',
            code: 'export function computeRouteMiles(distanceMiles) { return distanceMiles * 4; }',
            dir: 'keep/',
            k: 5,
        });
        assert.ok(scoped.matches.length > 0 && scoped.matches.every((item) => item.file.startsWith('keep/')), 'intent+code и FTS не протекают за dir-scope');
    } finally {
        db.close();
        rmSync(root, { recursive: true, force: true });
    }
});

test('find-existing: деградация на BM25 при недоступном эмбеддере (verdict=unknown)', async () => {
    const root = tmpProject({ 'route.mjs': 'export function computeRouteMinutes(distanceKm) { return distanceKm * 6; }\n' });
    const cfg = await initHashProject(root);
    await indexAndEmbed(root, cfg);
    const r = await findExisting(root, { ...cfg, embedder: 'voyage' }, { intent: 'compute route minutes' });
    assert.equal(r.mode, 'bm25-fallback');
    assert.equal(r.verdict, 'unknown');
    assert.equal(r.topSim, null);
    rmSync(root, { recursive: true, force: true });
});

test('find-existing: без intent и code → BAD_ARGS', async () => {
    const root = tmpProject({ 'x.mjs': 'export function x() { return 1; }\n' });
    const cfg = await initHashProject(root);
    await indexAndEmbed(root, cfg);
    await assert.rejects(() => findExisting(root, cfg, {}), /intent|code|BAD_ARGS/);
    rmSync(root, { recursive: true, force: true });
});

test.after(() => rmSync(HOME, { recursive: true, force: true }));
