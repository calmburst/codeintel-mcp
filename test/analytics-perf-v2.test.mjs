// Analytics v2: sparse KNN-кандидаты, disjoint/scope выдача, batched churn cache и telemetry summary.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const HOME = mkdtempSync(join(tmpdir(), 'ci-home-analytics-v2-'));
process.env.CODEINTEL_HOME = HOME;

const { main } = await import('../src/cli.mjs');
const { loadConfig } = await import('../src/core/config.mjs');
const { openIndexDb } = await import('../src/core/db.mjs');
const { projectConfigPath, projectDir } = await import('../src/core/paths.mjs');
const { reindex } = await import('../src/index/indexer.mjs');
const { buildChunkWriter, embedPending } = await import('../src/search/chunkPipeline.mjs');
const { buildKnnCandidateGraph, findDuplicates } = await import('../src/search/duplicates.mjs');
const { upsertVector } = await import('../src/search/vector.mjs');
const { findInconsistencies } = await import('../src/search/inconsistencies.mjs');
const { cloneFamily } = await import('../src/search/cloneFamily.mjs');
const { churnHotspots } = await import('../src/structural/churn.mjs');
const { createProfileSpan, profilePath, profileSummary, recordProfile } = await import('../src/core/profile.mjs');

function project(files) {
    const root = mkdtempSync(join(tmpdir(), 'ci-analytics-v2-'));
    for (const [relative, content] of Object.entries(files)) {
        const absolute = join(root, relative);
        mkdirSync(join(absolute, '..'), { recursive: true });
        writeFileSync(absolute, content);
    }
    return root;
}

async function indexed(root) {
    await main(['init', '--root', root]);
    writeFileSync(projectConfigPath(root), JSON.stringify({ embedder: 'hash' }));
    const cfg = loadConfig(root);
    reindex(root, cfg, { onChangedFile: buildChunkWriter(cfg) });
    await embedPending(root, cfg);
    return cfg;
}

function duplicate(name) {
    return `export function ${name}(schedule, now) {
  const slots = schedule.split(',').map((value) => value.trim()).filter(Boolean);
  const ranges = slots.map((slot) => { const [from, to] = slot.split('-'); return { from: Number(from), to: Number(to) }; });
  const active = ranges.filter((range) => now >= range.from && now <= range.to);
  const next = ranges.find((range) => range.from > now);
  return { active, next: next?.from ?? null, count: ranges.length };
}
`;
}

test('duplicates: rejected LSH pairs do not consume local top-K slots', () => {
    const items = [0, 1, 2, 3].map((id) => ({ id, vec: Float32Array.of(1, 0) }));
    const calls = [];
    const graph = buildKnnCandidateGraph(null, items, {
        threshold: 1,
        candidateK: 1,
        acceptPair(a, b) {
            calls.push(`${Math.min(a.id, b.id)},${Math.max(a.id, b.id)}`);
            return a.id !== 0 && b.id !== 0;
        },
    });
    assert.deepEqual(graph.simOf, new Map([['1,2', 1], ['1,3', 1]]));
    assert.deepEqual(calls.sort(), ['0,1', '0,2', '0,3', '1,2', '1,3']);
    assert.equal(graph.candidateComparisons, 5);
    assert.equal(graph.thresholdMatches, 5);
    assert.equal(graph.rejectedPairs, 3);
    assert.equal(graph.distanceEvaluations, 6);
});

test('duplicates: top-K graph sparse, families disjoint, production/test scope exact', async () => {
    const files = {
        'src/a.mjs': duplicate('parseScheduleA'),
        'src/b.mjs': duplicate('parseScheduleB'),
        'src/c.mjs': duplicate('parseScheduleC'),
        'test/a.test.mjs': duplicate('fixtureScheduleA'),
        'test/b.test.mjs': duplicate('fixtureScheduleB'),
    };
    for (let i = 0; i < 14; i++) {
        files[`src/unique-${i}.mjs`] = `export function unique${i}(value) { const marker = 'domain-${i}-token-${i * 17}'; return marker + ':' + Math.pow(value + ${i}, 2) + ':' + JSON.stringify({ value, marker }); }\n`;
    }
    const root = project(files);
    const cfg = await indexed(root);
    const all = findDuplicates(root, cfg, { threshold: 0.82, minLen: 20, candidateK: 4, scope: 'all' });
    assert.ok(all.candidateComparisons < all.possiblePairs, 'JS сравнивает sparse top-K pool, не полный n²');
    const members = all.clusters.flatMap((cluster) => cluster.members.map((member) => member.loc));
    assert.equal(new Set(members).size, members.length, 'схлопнутые семейства не пересекаются');

    const production = findDuplicates(root, cfg, { threshold: 0.82, minLen: 20, candidateK: 4, scope: 'production' });
    const hasPair = (result, a, b) => result.clusters.some(({ members }) =>
        [a, b].every(file => members.some(member => member.loc.startsWith(file + ':'))));
    assert.ok(hasPair(production, 'src/a.mjs', 'src/b.mjs'));
    assert.ok(production.clusters.flatMap((x) => x.members).every((member) => !/test\//.test(member.loc)), 'production исключает тесты и фикстуры');
    const tests = findDuplicates(root, cfg, { threshold: 0.82, minLen: 20, candidateK: 4, scope: 'test' });
    assert.ok(hasPair(tests, 'test/a.test.mjs', 'test/b.test.mjs'));
    assert.ok(tests.scannedChunks >= 2 && tests.clusters.flatMap((x) => x.members).every((member) => /test\//.test(member.loc)), 'test scope изолирован');
    rmSync(root, { recursive: true, force: true });
});

test('whole-project behavior scan finds short alternative implementations and filters conflicting returns', async (t) => {
    const root = project({
        'src/stats.ts': 'export const arithmeticMean = (xs: number[]) => xs.reduce((a, x) => a + x, 0) / (xs.length || 1);\n',
        'src/calculations.ts': 'export function sum(xs: number[]) { return xs.reduce((total, x) => total + x, 0); }\n',
        'test/reference.mjs': 'export function average(values) { let sum = 0; for (const x of values) sum += x; return sum / (values.length || 1); }\n',
        'src/predicate.ts': 'export class Rules { has(xs: string[], item: string) { return xs.includes(item); } }\n',
        'src/negated.ts': 'export function missing(values: string[], sought: string) { return !values.includes(sought); }\n',
        'src/test_stats.py': 'def mean_reference(values):\n    return sum(values) / len(values) if values else 0\n',
        'src/parent.mjs': 'export function outer(x) {\n  function inner(y) { return y + 1; }\n  return [inner(x), inner(x + 1)];\n}\n',
    });
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const cfg = await indexed(root);
    const vectors = {
        arithmeticMean: [1, 0, 0],
        sum: [1, 0, 0],
        average: [0.87, Math.sqrt(1 - 0.87 ** 2), 0],
        mean_reference: [1, 0, 0],
        has: [0, 0, 1],
        missing: [0, 0, 1],
        outer: [0, 1, 1],
        inner: [0, 1, 1],
    };
    const db = openIndexDb(root, { embedDim: cfg.embedDim });
    try {
        const chunks = db.prepare("SELECT chunk_id, symbol_name FROM chunks WHERE kind IN ('function', 'method')").all();
        assert.equal(chunks.length, 8);
        for (const chunk of chunks) {
            const vector = new Float32Array(cfg.embedDim);
            vector.set(vectors[chunk.symbol_name]);
            upsertVector(db, chunk.chunk_id, vector);
        }
    } finally {
        db.close();
    }
    const whole = findDuplicates(root, cfg, { behavior: true });
    const hasPair = (a, b) => whole.pairs.some(({ members }) => members.some((m) => m.symbol === a) && members.some((m) => m.symbol === b));
    assert.equal(whole.scannedChunks, 8);
    assert.equal(whole.coverage.complete, true);
    assert.equal(whole.candidateEngine, 'exact-cosine');
    assert.equal(whole.candidateComparisons, whole.possiblePairs);
    assert.ok(hasPair('arithmeticMean', 'average'));
    assert.ok(hasPair('arithmeticMean', 'mean_reference'));
    assert.ok(!hasPair('arithmeticMean', 'sum') && !hasPair('has', 'missing'));
    assert.ok(!hasPair('outer', 'inner'), 'the outer body already contains the nested function');
    assert.ok(whole.rejectedByReturnOperation >= 2);
    assert.ok(whole.pairs.every(({ members }) => members.every(({ file, line }) => typeof file === 'string' && line === 1)));

    const production = findDuplicates(root, cfg, { behavior: true, scope: 'production', maxClusters: 0 });
    assert.equal(production.scannedChunks, 6);
    assert.deepEqual(production.pairs, []);
});

test('inconsistencies: semantic similarity alone is rejected without role/structure corroboration', async () => {
    const root = project({
        'a.mjs': `export function getStatus(input) { if (!input) throw new Error('missing'); const row = store.prepare('select state').get(input.id); return row?.state ?? 'unknown'; }\n`,
        'b.mjs': `export function statusSummary(input) { if (!input) throw new Error('missing'); const rows = store.prepare('select state').all(input.id); return rows.map((row) => row.state).join(','); }\n`,
        'c.mjs': `export function checkStatusL0(input) { const values = registry.read(input.id).filter(Boolean); return values.reduce((state, value) => state || value, 'unknown'); }\n`,
    });
    const cfg = await indexed(root);
    const result = findInconsistencies(root, cfg, { threshold: 0, minGroup: 3, candidateK: 4 });
    assert.ok(result.rejectedByCorroboration > 0, 'похожие кандидаты явно отвергнуты структурной проверкой');
    assert.equal(result.found, 0, 'несвязанные status-роли не образуют ложный odd-one-out');
    rmSync(root, { recursive: true, force: true });
});

test('cloneFamily: materializes bounded scoped KNN pool instead of every vector', async () => {
    const files = {
        'src/anchor.mjs': duplicate('parseAnchor'),
        'src/clone.mjs': duplicate('parseClone'),
        'test/fixture.test.mjs': duplicate('parseFixtureClone'),
    };
    for (let i = 0; i < 30; i++) files[`src/other-${i}.mjs`] = `export function other${i}(x) { return 'other-${i}-vocabulary-' + Math.sin(x + ${i}) + JSON.stringify({ x }); }\n`;
    const root = project(files);
    const cfg = await indexed(root);
    const result = await cloneFamily(root, cfg, { symbol: 'parseAnchor', file: 'src/anchor.mjs', threshold: 0.82, k: 2, scope: 'production' });
    assert.ok(result.family.some((item) => item.symbol === 'parseClone'), 'настоящий clone остаётся в bounded pool');
    assert.ok(result.family.every((item) => !/test\//.test(item.loc)), 'test clone не съедает production KNN pool');
    assert.ok(result.candidatePool < Object.keys(files).length, 'полный векторный индекс не материализован');
    rmSync(root, { recursive: true, force: true });
});

test('churnHotspots: one git process per file batch, HEAD cache hit and honest single-commit status', async () => {
    const body = Array.from({ length: 12 }, (_, i) => `export function symbol${i}(value) { const factor = ${i + 1}; return value * factor + ${i}; }`).join('\n\n');
    const root = project({ 'src/many.mjs': `${body}\n` });
    assert.equal(spawnSync('git', ['init'], { cwd: root, windowsHide: true }).status, 0);
    assert.equal(spawnSync('git', ['add', '.'], { cwd: root, windowsHide: true }).status, 0);
    assert.equal(
        spawnSync('git', ['-c', 'user.name=CodeIntel Test', '-c', 'user.email=codeintel@example.invalid', 'commit', '-m', 'single fixture'], {
            cwd: root,
            windowsHide: true,
        }).status,
        0,
    );
    const cfg = await indexed(root);
    const first = churnHotspots(root, cfg, { top: 20 });
    assert.equal(first.history.status, 'single-commit');
    assert.equal(first.history.gitProcesses, 1, 'все символы файла обработаны одним git history process');
    assert.equal(first.cache.misses, first.scanned);
    assert.ok(first.hotspots.every((item) => item.churn === 1 && item.churnStatus === 'tracked'));

    const second = churnHotspots(root, cfg, { top: 20 });
    assert.ok(statSync(join(projectDir(root), 'churn-cache-v2.json')).isFile());
    assert.equal(second.history.gitProcesses, 0, 'повтор полностью обслужен HEAD-keyed cache');
    assert.equal(second.cache.hits, second.scanned);
    const summary = profileSummary(root, { tool: 'churn_hotspots.core' });
    assert.equal(summary.events, 2);
    assert.ok(summary.tools[0].latencyMs.p95 >= 0 && summary.tools[0].outputBytes.avg > 0);
    assert.ok(summary.tools[0].cache.hits >= second.scanned, 'profile агрегирует cache hits');
    rmSync(root, { recursive: true, force: true });
});

test('profile span records phase breakdown, degradation and output size', () => {
    const root = project({});
    const span = createProfileSpan(root, 'unit_profile', { mode: 'test' });
    const value = span.time('compute', () => ({ ok: true, values: [1, 2, 3] }));
    span.finish(value, { cache: { hits: 2, misses: 1 }, degradation: ['bm25-only'] });
    const summary = profileSummary(root, { tool: 'unit_profile' });
    assert.equal(summary.events, 1);
    assert.ok(summary.tools[0].breakdown.compute.p95 >= 0);
    assert.ok(summary.tools[0].outputBytes.avg > 0);
    assert.equal(summary.tools[0].cache.hitRate, 0.6667);
    assert.equal(summary.tools[0].degradation['bm25-only'], 1);

    const boundedRoot = project({});
    mkdirSync(join(boundedRoot, '.codeintel'), { recursive: true });
    const oversizedEvent = JSON.stringify({ v: 1, ts: Date.now(), tool: 'old', ok: true, latencyMs: 1, breakdown: {}, outputBytes: 1, cache: {}, degradation: [], meta: { pad: 'x'.repeat(900) } });
    writeFileSync(profilePath(boundedRoot), `${oversizedEvent}\n`.repeat(3000));
    recordProfile(boundedRoot, { tool: 'trim_trigger', latencyMs: 1, outputBytes: 1 });
    assert.ok(statSync(profilePath(boundedRoot)).size < 2 * 1024 * 1024, 'persistent telemetry жёстко ограничена по байтам, а не только числу событий');
    rmSync(boundedRoot, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
});

test.after(() => rmSync(HOME, { recursive: true, force: true }));
