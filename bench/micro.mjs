// Микробенч KNN, FTS5, полного поиска и L0 check_status на подготовленном индексе.
import { loadConfig } from '../src/core/config.mjs';
import { openDb, openIndexDb } from '../src/core/db.mjs';
import { backup } from 'node:sqlite';
import { knn, vectorCount } from '../src/search/vector.mjs';
import { ftsSearch } from '../src/search/fts.mjs';
import { search } from '../src/search/hybrid.mjs';
import { getEmbedder } from '../src/embed/embedder.mjs';
import { putResult } from '../src/checks/cache.mjs';
import { checkStatusL0, runnerVersion } from '../src/checks/policy.mjs';
import { diag, Severity } from '../src/checks/normalize.mjs';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const root = resolve(process.argv[2] || process.cwd());
const out = resolve(process.argv[3] || resolve(root, 'debug_logs/codeintel-bench/micro-latency.json'));
const cfg = loadConfig(root);

function pct(a, p) {
    a = a.slice().sort((x, y) => x - y);
    return +a[Math.min(a.length - 1, Math.floor(a.length * p))].toFixed(2);
}

const db = openIndexDb(root, { embedDim: cfg.embedDim });
const chunks = db.prepare('SELECT COUNT(*) c FROM chunks').get().c;
const vectors = vectorCount(db);

const customQueries = process.argv.slice(4);
const queries = customQueries.length ? customQueries : [
    'read configuration for this project',
    'normalize line endings before hashing',
    'rank text search results',
    'create and validate the index',
    'find callers of a function',
    'update changed source files',
];

const embedder = await getEmbedder(cfg);
if (!embedder || vectors === 0) throw new Error('A populated vector index and an available embedding provider are required');
// предэмбеддинг запросов (для изоляции KNN-латентности от ollama round-trip)
const qvecs = [];
for (const q of queries) qvecs.push((await embedder.embed([q], 'query'))[0]);

const K = [],
    F = [],
    Q = [],
    S = [];
const WARM = 5,
    N = 40;
// прогрев
for (let i = 0; i < WARM; i++) {
    knn(db, qvecs[0], 50);
    ftsSearch(db, queries[0], 50);
}
for (let i = 0; i < N; i++) {
    for (let j = 0; j < queries.length; j++) {
        let s = performance.now();
        knn(db, qvecs[j], 50);
        K.push(performance.now() - s);
        s = performance.now();
        ftsSearch(db, queries[j], 50);
        F.push(performance.now() - s);
    }
}
// латентность эмбеддинга запроса (ollama, GPU) — отдельно
for (let i = 0; i < 12; i++) {
    const s = performance.now();
    await embedder.embed([queries[i % queries.length]], 'query');
    Q.push(performance.now() - s);
}
// полный warm search (тёплый db-хендл, как в демоне): query-embed + KNN + FTS + RRF
for (let i = 0; i < 18; i++) {
    const q = queries[i % queries.length];
    const s = performance.now();
    await search(root, cfg, { query: q, k: 10, db });
    S.push(performance.now() - s);
}

// L0 check_status: заполняем одну запись, замеряем PK-lookup
const L = [];
const scratch = mkdtempSync(join(tmpdir(), 'codeintel-micro-'));
let copy;
try {
    const copyPath = join(scratch, 'index.db');
    await backup(db, copyPath);
    copy = openDb(copyPath);
    const tgt = copy.prepare("SELECT path FROM files ORDER BY path LIMIT 1").get()?.path;
    if (!tgt) throw new Error('L0 benchmark needs an indexed target');
    putResult(copy, root, { target: tgt, checkType: 'eslint', runnerVersion: runnerVersion(root, 'eslint', tgt), diagnostics: [diag({ source: 'eslint', file: tgt, severity: Severity.Warning, message: 'x' })], ttlMs: cfg.checkTtlMs });
    for (let i = 0; i < 60; i++) {
        const s = performance.now();
        const status = checkStatusL0(root, cfg, tgt, copy);
        L.push(performance.now() - s);
        if (status.checks.eslint?.status !== 'warning') throw new Error('L0 benchmark missed the seeded result');
    }
} finally {
    copy?.close();
    db.close();
    rmSync(scratch, { recursive: true, force: true });
}

const result = {
    root,
    chunks,
    vectors,
    embedder: embedder.name,
    metrics: {
        knn_ms: { p50: pct(K, 0.5), p95: pct(K, 0.95), max: +Math.max(...K).toFixed(2), n: K.length },
        fts_ms: { p50: pct(F, 0.5), p95: pct(F, 0.95), max: +Math.max(...F).toFixed(2), n: F.length },
        query_embed_ms: { p50: pct(Q, 0.5), p95: pct(Q, 0.95), max: +Math.max(...Q).toFixed(2), n: Q.length },
        full_search_ms: { p50: pct(S, 0.5), p95: pct(S, 0.95), max: +Math.max(...S).toFixed(2), n: S.length },
        l0_check_status_ms: { p50: pct(L, 0.5), p95: pct(L, 0.95), max: +Math.max(...L).toFixed(2), n: L.length },
    },
    thresholds_18_7: {
        'KNN<100ms (p95)': pct(K, 0.95) < 100,
        'FTS<30ms (p95)': pct(F, 0.95) < 30,
        'search RRF<130ms index-side (KNN+FTS, p95)': pct(K, 0.95) + pct(F, 0.95) < 130,
        'L0 check_status<100ms (p95)': pct(L, 0.95) < 100,
    },
};
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, JSON.stringify(result, null, 2));
console.log(JSON.stringify(result, null, 2));
