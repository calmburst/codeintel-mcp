import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const HOME = mkdtempSync(join(tmpdir(), 'ci-home-retrieval-v2-'));
process.env.CODEINTEL_HOME = HOME;

const { main } = await import('../src/cli.mjs');
const { loadConfig } = await import('../src/core/config.mjs');
const { projectConfigPath } = await import('../src/core/paths.mjs');
const { getMeta, openDb, openIndexDb, setMeta } = await import('../src/core/db.mjs');
const { reindex } = await import('../src/index/indexer.mjs');
const { buildChunkWriter, embedPending, embedRebuild } = await import('../src/search/chunkPipeline.mjs');
const { search, exactCandidateIds } = await import('../src/search/hybrid.mjs');
const { getEmbedder } = await import('../src/embed/embedder.mjs');
const { runJobWork } = await import('../src/checks/l2runners.mjs');
const { findExisting } = await import('../src/search/findExisting.mjs');
const { cloneFamily } = await import('../src/search/cloneFamily.mjs');
const { findDuplicates } = await import('../src/search/duplicates.mjs');
const { loadChunkVectors } = await import('../src/search/cosine.mjs');
const { knn } = await import('../src/search/vector.mjs');

function tmpProject(files = {}) {
    const root = mkdtempSync(join(tmpdir(), 'ci-retrieval-v2-'));
    for (const [rel, content] of Object.entries(files)) {
        const abs = join(root, rel);
        mkdirSync(join(abs, '..'), { recursive: true });
        writeFileSync(abs, content);
    }
    return root;
}

async function initHashProject(root) {
    await main(['init', '--root', root]);
    writeFileSync(projectConfigPath(root), JSON.stringify({ embedder: 'hash' }));
    return loadConfig(root);
}

function largeFunction(name, needle, needleLine = 110) {
    const lines = [];
    for (let i = 0; i < 170; i++) {
        if (i === needleLine) {
            lines.push(`  const hit${i} = "${Array.from({ length: 24 }, () => needle).join(' ')}";`);
        } else {
            lines.push(`  const filler${i} = normalizeStageValue(input + ${i}, "ordinary-filler-${i}");`);
        }
    }
    return `export function ${name}(input) {\n${lines.join('\n')}\n  return filler169;\n}\n`;
}

test('v1 index.db автоматически и идемпотентно получает parent_chunk_id с backfill', () => {
    const root = tmpProject();
    const indexDir = join(root, '.codeintel');
    const dbPath = join(indexDir, 'index.db');
    mkdirSync(indexDir, { recursive: true });
    const old = openDb(dbPath, { create: true });
    old.exec(`
      CREATE TABLE files (
        file_id INTEGER PRIMARY KEY, path TEXT NOT NULL UNIQUE, sha256 TEXT NOT NULL,
        lang TEXT, size_bytes INTEGER, mtime_ms INTEGER, indexed_at INTEGER
      );
      CREATE TABLE chunks (
        chunk_id INTEGER PRIMARY KEY, file_id INTEGER NOT NULL REFERENCES files(file_id) ON DELETE CASCADE,
        kind TEXT NOT NULL, symbol_name TEXT, breadcrumb TEXT, start_line INTEGER, end_line INTEGER,
        content TEXT NOT NULL, chunk_hash TEXT NOT NULL, embedder_version TEXT
      );
      CREATE VIRTUAL TABLE vec_chunks USING vec0(chunk_id INTEGER PRIMARY KEY, embedding FLOAT[32]);
      CREATE VIRTUAL TABLE fts_chunks USING fts5(symbol_name, breadcrumb, content, tokenize='unicode61');
      CREATE TABLE symbols (
        symbol_id INTEGER PRIMARY KEY, file_id INTEGER NOT NULL REFERENCES files(file_id) ON DELETE CASCADE,
        name TEXT NOT NULL, kind TEXT, start_line INTEGER
      );
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
      INSERT INTO meta(key,value) VALUES('schema_version','1');
      INSERT INTO files(file_id,path,sha256,lang) VALUES(1,'legacy.mjs','old','mjs');
      INSERT INTO chunks(chunk_id,file_id,kind,symbol_name,breadcrumb,start_line,end_line,content,chunk_hash)
        VALUES(10,1,'function','legacyFn','legacy',1,100,'parent','parent-hash');
      INSERT INTO symbols(symbol_id,file_id,name,kind,start_line) VALUES(1,1,'legacyFn','function',1);
      INSERT INTO symbols(symbol_id,file_id,name,kind,start_line) VALUES(2,1,'legacyFn','function',10);
      INSERT INTO chunks(chunk_id,file_id,kind,symbol_name,breadcrumb,start_line,end_line,content,chunk_hash)
        VALUES(11,1,'window','legacyFn#L10','legacy window',10,20,'child','child-hash');
      INSERT INTO chunks(chunk_id,file_id,kind,symbol_name,breadcrumb,start_line,end_line,content,chunk_hash)
        VALUES(12,1,'file',NULL,'// file: legacy.mjs > module_preamble',1,1,'wrong parent','wrong-parent-hash');
      INSERT INTO chunks(chunk_id,file_id,kind,symbol_name,breadcrumb,start_line,end_line,content,chunk_hash)
        VALUES(13,1,'file',NULL,'// file: legacy.mjs > moduleXpreamble',1,1,'right parent','right-parent-hash');
      INSERT INTO chunks(chunk_id,file_id,kind,symbol_name,breadcrumb,start_line,end_line,content,chunk_hash)
        VALUES(14,1,'window','block#L1','// file: legacy.mjs > moduleXpreamble\n// window: L1-24',1,24,'preamble child','preamble-child-hash');
      INSERT INTO chunks(chunk_id,file_id,kind,symbol_name,breadcrumb,start_line,end_line,content,chunk_hash)
        VALUES(15,1,'function','duplicate','same breadcrumb',30,60,'same parent','duplicate-parent-a');
      INSERT INTO chunks(chunk_id,file_id,kind,symbol_name,breadcrumb,start_line,end_line,content,chunk_hash)
        VALUES(16,1,'function','duplicate','same breadcrumb',30,60,'same parent','duplicate-parent-b');
      INSERT INTO chunks(chunk_id,file_id,kind,symbol_name,breadcrumb,start_line,end_line,content,chunk_hash)
        VALUES(17,1,'window','duplicate#L30','same breadcrumb\n// window: L30-40',30,40,'same child','duplicate-child');
      INSERT INTO fts_chunks(rowid,symbol_name,breadcrumb,content) VALUES(10,'legacyFn','legacy','parent');
      INSERT INTO fts_chunks(rowid,symbol_name,breadcrumb,content) VALUES(11,'legacyFn#L10','legacy window','child');
    `);
    old.close();

    let migrated = openIndexDb(root, { embedDim: 32 });
    assert.ok(migrated.prepare('PRAGMA table_info(chunks)').all().some((column) => column.name === 'parent_chunk_id'));
    assert.equal(Number(migrated.prepare("SELECT value FROM meta WHERE key='schema_version'").get().value), 10);
    assert.ok(migrated.prepare('PRAGMA table_info(symbols)').all().some((row) => row.name === 'end_line'));
    assert.equal(Number(migrated.prepare('SELECT parent_chunk_id FROM chunks WHERE chunk_id=11').get().parent_chunk_id), 10);
    assert.equal(Number(migrated.prepare('SELECT parent_chunk_id FROM chunks WHERE chunk_id=14').get().parent_chunk_id), 13);
    assert.equal(migrated.prepare('SELECT parent_chunk_id FROM chunks WHERE chunk_id=17').get().parent_chunk_id, null, 'ambiguous legacy window остаётся unparented до full reconcile');
    assert.equal(Number(migrated.prepare('SELECT end_line FROM symbols WHERE symbol_id=1').get().end_line), 100);
    assert.equal(migrated.prepare('SELECT end_line FROM symbols WHERE symbol_id=2').get().end_line, null, 'nested legacy symbol не присваивает себе outer chunk');
    assert.ok(migrated.prepare('SELECT 1 FROM fts_chunks WHERE rowid=10').get());
    assert.equal(migrated.prepare('SELECT 1 FROM fts_chunks WHERE rowid=11').get(), undefined, 'legacy window FTS row удалён rebuild-миграцией');
    migrated.close();

    migrated = openIndexDb(root, { embedDim: 32 });
    assert.equal(Number(migrated.prepare('SELECT parent_chunk_id FROM chunks WHERE chunk_id=11').get().parent_chunk_id), 10);
    migrated.close();
    rmSync(root, { recursive: true, force: true });
});

test('L2 full reindex сохраняет window-чанки и их parent links', async () => {
    const root = tmpProject({ 'large.mjs': largeFunction('rebuiltWorker', 'fullReindexNeedle') });
    const cfg = await initHashProject(root);
    const result = await runJobWork(root, cfg, 'reindex', { full: true, noEmbed: true, noChecks: true });
    assert.equal(result.type, 'reindex');
    const db = openIndexDb(root, { embedDim: cfg.embedDim });
    const row = db.prepare("SELECT COUNT(*) total, SUM(parent_chunk_id IS NOT NULL) parented FROM chunks WHERE kind='window'").get();
    assert.ok(Number(row.total) > 0);
    assert.equal(Number(row.parented), Number(row.total));
    db.close();
    rmSync(root, { recursive: true, force: true });
});

test('legacy window hash re-key сохраняет byte-identical embedding вместо массового rebuild', async () => {
    const root = tmpProject({ 'large.mjs': largeFunction('legacyHashWorker', 'legacyHashNeedle') });
    const cfg = await initHashProject(root);
    reindex(root, cfg, { onChangedFile: buildChunkWriter(cfg) });
    await embedPending(root, cfg);
    let db = openIndexDb(root, { embedDim: cfg.embedDim });
    const before = db.prepare("SELECT chunk_id,chunk_hash FROM chunks WHERE kind='window' ORDER BY chunk_id LIMIT 1").get();
    assert.ok(before);
    const vectorBytes = db => Buffer.from(db.prepare('SELECT embedding FROM vec_chunks WHERE chunk_id=?').get(BigInt(before.chunk_id)).embedding);
    const saved = vectorBytes(db);
    db.prepare('UPDATE chunks SET chunk_hash=? WHERE chunk_id=?').run(`legacy-${before.chunk_id}`, before.chunk_id);
    db.close();

    reindex(root, cfg, { onChangedFile: buildChunkWriter(cfg), full: true });
    db = openIndexDb(root, { embedDim: cfg.embedDim });
    const after = db.prepare('SELECT chunk_id,chunk_hash,embedder_version FROM chunks WHERE chunk_id=?').get(before.chunk_id);
    assert.deepEqual(vectorBytes(db), saved);
    assert.equal(Number(after.chunk_id), Number(before.chunk_id));
    assert.notEqual(after.chunk_hash, `legacy-${before.chunk_id}`);
    assert.equal(after.embedder_version, `hash:${cfg.embedDim}`);
    db.close();
    const embed = await embedPending(root, cfg);
    assert.equal(embed.embedded, 0);
    assert.equal(embed.pending, 0);
    rmSync(root, { recursive: true, force: true });
});

test('exact branch пропускает NL, использует NOCASE index и сравнивает path буквально', async () => {
    const root = tmpProject({
        'nested/foo_bar.mjs': "export function underscoredHelper() { return 'literal'; }\n",
        'nested/fooXbar.mjs': "export function wildcardTrap() { return 'trap'; }\n",
    });
    const cfg = await initHashProject(root);
    reindex(root, cfg, { onChangedFile: buildChunkWriter(cfg) });
    const db = openIndexDb(root, { embedDim: cfg.embedDim });
    assert.deepEqual(exactCandidateIds(db, 'find a cache warmup implementation', {}, 10), []);
    const ids = exactCandidateIds(db, 'foo_bar.mjs', {}, 10);
    const paths = db
        .prepare(`SELECT DISTINCT f.path FROM chunks c JOIN files f ON f.file_id=c.file_id WHERE c.chunk_id IN (${ids.map(() => '?').join(',')})`)
        .all(...ids)
        .map((row) => row.path);
    assert.deepEqual(paths, ['nested/foo_bar.mjs']);
    const plans = [];
    const capture = { prepare(sql) {
        const statement = db.prepare(sql);
        return { all(...params) {
            plans.push(...db.prepare('EXPLAIN QUERY PLAN ' + sql).all(...params));
            return statement.all(...params);
        } };
    } };
    assert.ok(exactCandidateIds(capture, 'underscoredHelper', {}, 10).length);
    const steps = plans.map(row => row.detail);
    assert.ok(steps.some(step => /\bSEARCH\b.*\bidx_chunks_symbol_nocase\b.*\bsymbol_name\s*=\s*\?/i.test(step)), steps.join('\n'));
    const lexical = await search(root, cfg, { query: 'underscored helper', k: 3, explain: true });
    const helper = lexical.results.find((item) => item.symbol === 'underscoredHelper');
    assert.ok(helper);
    assert.ok(helper.explain.boost.symbol_tokens > 0, 'camelCase tokens дают объяснимый lexical boost');
    assert.equal(helper.explain.boost.declaration, 0.003, 'named declaration получает малый actionable prior против file preamble');
    db.close();
    rmSync(root, { recursive: true, force: true });
});

test('delete reconcile без embed удаляет vec/FTS ghosts и BM25 не теряет живой результат', async () => {
    const stale = Array.from({ length: 70 }, (_, i) => `export function stale${i}() { return 'sharedGhostNeedle'; }`).join('\n');
    const root = tmpProject({
        'removed.mjs': stale,
        'live.mjs': "export function liveResult() { return 'sharedGhostNeedle'; }\n",
    });
    const cfg = await initHashProject(root);
    reindex(root, cfg, { onChangedFile: buildChunkWriter(cfg) });
    await embedPending(root, cfg);
    rmSync(join(root, 'removed.mjs'));
    reindex(root, cfg, { onChangedFile: buildChunkWriter(cfg) });

    const db = openIndexDb(root, { embedDim: cfg.embedDim });
    assert.equal(Number(db.prepare('SELECT COUNT(*) c FROM vec_chunks v LEFT JOIN chunks c ON c.chunk_id=v.chunk_id WHERE c.chunk_id IS NULL').get().c), 0);
    assert.equal(Number(db.prepare('SELECT COUNT(*) c FROM fts_chunks x LEFT JOIN chunks c ON c.chunk_id=x.rowid WHERE c.chunk_id IS NULL').get().c), 0);
    db.close();
    const found = await search(root, cfg, { query: 'sharedGhostNeedle', k: 5 });
    assert.ok(found.results.some((item) => item.file === 'live.mjs'));
    assert.ok(found.results.every((item) => item.file !== 'removed.mjs'));
    rmSync(root, { recursive: true, force: true });
});

test('смена embedding version той же размерности не смешивает старые vectors', async () => {
    const root = tmpProject({ 'old.mjs': "export function oldVectorWorker() { return 'versionNeedle'; }\n" });
    const cfg = await initHashProject(root);
    reindex(root, cfg, { onChangedFile: buildChunkWriter(cfg) });
    await embedPending(root, cfg);
    const db = openIndexDb(root, { embedDim: cfg.embedDim });
    db.prepare("UPDATE chunks SET embedder_version='obsolete-same-dim:32'").run();
    db.close();

    const found = await search(root, cfg, { query: 'oldVectorWorker', k: 3, explain: true });
    assert.equal(found.mode, 'bm25-only');
    assert.ok(found.results.every((item) => item.explain.rrf.vector === 0));
    const existing = await findExisting(root, cfg, { intent: 'versionNeedle worker', k: 3 });
    assert.equal(existing.mode, 'bm25-fallback');
    assert.equal(existing.verdict, 'unknown');
    rmSync(root, { recursive: true, force: true });
});

test('partial vector coverage делает negative semantic verdict честно inconclusive', async () => {
    const root = tmpProject({
        'pending.mjs': "export function pendingRelevantHelper() { return 'ultraSpecificPendingNeedle'; }\n",
        'ready.mjs': "export function readyUnrelatedHelper() { return 'ordinary'; }\n",
    });
    const cfg = await initHashProject(root);
    reindex(root, cfg, { onChangedFile: buildChunkWriter(cfg) });
    await embedPending(root, cfg);
    const db = openIndexDb(root, { embedDim: cfg.embedDim });
    db.prepare("UPDATE chunks SET embedder_version=NULL WHERE symbol_name='pendingRelevantHelper'").run();
    const emptyIds = loadChunkVectors(db, cfg.embedDim, { ids: [] });
    assert.deepEqual(emptyIds, []);
    const [ready] = loadChunkVectors(db, cfg.embedDim, { symbols: ['readyUnrelatedHelper'] });
    assert.deepEqual(knn(db, ready.vec, 5, { files: [] }), []);
    db.close();

    const existing = await findExisting(root, cfg, { intent: 'ultraSpecificPendingNeedle', k: 3 });
    assert.equal(existing.mode, 'semantic-partial');
    assert.equal(existing.verdict, 'unknown');
    assert.ok(existing.coverage.pending > 0);
    const family = await cloneFamily(root, cfg, { symbol: 'pendingRelevantHelper' });
    assert.equal(family.mode, 'semantic-partial');
    assert.equal(family.anchor.pending, true);
    const duplicates = findDuplicates(root, cfg, { minLen: 0 });
    assert.equal(duplicates.mode, 'semantic-partial');
    assert.ok(duplicates.coverage.pending > 0);
    rmSync(root, { recursive: true, force: true });
});

test('search использует window recall, схлопывает в parent, scope до top-k и объясняет score', async () => {
    const needle = 'deepNeedleAlphaToken';
    const root = tmpProject({
        'src/target.mjs': largeFunction('deepWorker', needle),
        'other/noise.mjs': largeFunction('noiseWorker', needle, 20),
    });
    const cfg = await initHashProject(root);
    reindex(root, cfg, { onChangedFile: buildChunkWriter(cfg) });
    await embedPending(root, cfg);

    const db = openIndexDb(root, { embedDim: cfg.embedDim });
    const windows = db
        .prepare("SELECT chunk_id,parent_chunk_id FROM chunks WHERE kind='window' AND file_id=(SELECT file_id FROM files WHERE path='src/target.mjs')")
        .all();
    assert.ok(windows.length > 0);
    assert.ok(windows.every((row) => row.parent_chunk_id != null), 'каждое окно связано с parent');
    db.close();

    const scoped = await search(root, cfg, { query: needle, k: 5, dir: 'src/', lang: 'mjs', explain: true });
    assert.equal(scoped.mode, 'hybrid');
    assert.ok(scoped.results.length > 0);
    assert.ok(scoped.results.every((result) => result.file.startsWith('src/')));
    assert.ok(scoped.results.every((result) => result.kind !== 'window'));
    assert.equal(scoped.results[0].symbol, 'deepWorker');
    assert.ok(scoped.results[0].explain.matched_window_ids.length > 0, 'релевантное окно подняло parent-функцию');
    assert.ok(scoped.results[0].explain.rrf.vector > 0);

    const bySymbol = await search(root, cfg, { query: 'deepWorker', k: 1, explain: true });
    assert.equal(bySymbol.results[0].symbol, 'deepWorker');
    assert.equal(bySymbol.results[0].explain.boost.exact_symbol, 0.08);

    const byPath = await search(root, cfg, { query: 'src/target.mjs', k: 1, explain: true });
    assert.equal(byPath.results[0].file, 'src/target.mjs');
    assert.equal(byPath.results[0].explain.boost.exact_path, 0.03);
    rmSync(root, { recursive: true, force: true });
});

test('vector retrieval увеличивает overfetch, когда окна одного parent съедают raw top-k', async () => {
    const lines = Array.from({ length: 280 }, (_, i) => `  const row${i} = 'windowHeavyNeedle ${i}';`).join('\n');
    const root = tmpProject({
        'heavy.mjs': `export function windowHeavyParent() {\n${lines}\n  return row279;\n}\n`,
        'other.mjs': "export function anotherParent() { return 'windowHeavyNeedle'; }\n",
    });
    const cfg = await initHashProject(root);
    cfg.subChunk = { minChars: 1, windowLines: 6, strideLines: 1 };
    reindex(root, cfg, { onChangedFile: buildChunkWriter(cfg) });
    await embedPending(root, cfg);
    const found = await search(root, cfg, { query: 'windowHeavyNeedle', k: 5, explain: true });
    assert.ok(found.retrieval.vectorRawHits > 200);
    assert.ok(found.retrieval.vectorOverfetchK > 200);
    assert.ok(found.retrieval.vectorUniqueParents >= 2);
    assert.ok(found.results.some((item) => item.symbol === 'anotherParent' && item.explain.rrf.vector > 0));
    rmSync(root, { recursive: true, force: true });
});

test('buildChunkWriter purge удаляет stale chunks/FTS/vectors при parsed:null', async () => {
    const root = tmpProject({ 'broken.mjs': largeFunction('willBreak', 'staleNeedle') });
    const cfg = await initHashProject(root);
    const writer = buildChunkWriter(cfg);
    reindex(root, cfg, { onChangedFile: writer });
    await embedPending(root, cfg);
    const db = openIndexDb(root, { embedDim: cfg.embedDim });
    const fileId = Number(db.prepare("SELECT file_id FROM files WHERE path='broken.mjs'").get().file_id);
    const oldIds = db.prepare('SELECT chunk_id FROM chunks WHERE file_id=?').all(fileId).map((row) => Number(row.chunk_id));
    assert.ok(oldIds.length > 1);
    writer({ db, fileId, rel: 'broken.mjs', raw: 'export function {', parsed: null, parseError: new Error('synthetic') });
    assert.equal(db.prepare('SELECT COUNT(*) c FROM chunks WHERE file_id=?').get(fileId).c, 0);
    for (const id of oldIds) {
        assert.equal(db.prepare('SELECT 1 FROM fts_chunks WHERE rowid=?').get(id), undefined);
        assert.equal(db.prepare('SELECT 1 FROM vec_chunks WHERE chunk_id=?').get(BigInt(id)), undefined);
    }
    db.close();
    rmSync(root, { recursive: true, force: true });
});

test('embedPending и full reindex самовосстанавливают missing vector и missing FTS', async () => {
    const root = tmpProject({ 'repair.mjs': "export function repairableHelper() { return 'repair'; }\n" });
    const cfg = await initHashProject(root);
    reindex(root, cfg, { onChangedFile: buildChunkWriter(cfg) });
    await embedPending(root, cfg);
    let db = openIndexDb(root, { embedDim: cfg.embedDim });
    const id = Number(db.prepare("SELECT chunk_id FROM chunks WHERE symbol_name='repairableHelper'").get().chunk_id);
    db.prepare('DELETE FROM vec_chunks WHERE chunk_id=?').run(BigInt(id));
    db.prepare('DELETE FROM fts_chunks WHERE rowid=?').run(id);
    db.close();

    const repairedVector = await embedPending(root, cfg);
    assert.equal(repairedVector.embedded, 1);
    assert.equal(repairedVector.pending, 0);
    reindex(root, cfg, { onChangedFile: buildChunkWriter(cfg), full: true });
    db = openIndexDb(root, { embedDim: cfg.embedDim });
    assert.ok(db.prepare('SELECT 1 FROM vec_chunks WHERE chunk_id=?').get(BigInt(id)));
    assert.ok(db.prepare('SELECT 1 FROM fts_chunks WHERE rowid=?').get(id));
    db.close();
    rmSync(root, { recursive: true, force: true });
});

test('bounded embedPending advances beyond a rejected input on the next pass', async t => {
    const root = tmpProject({ 'items.mjs': 'export function first() { return 1; }\nexport function second() { return 2; }\n' });
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const base = await initHashProject(root);
    const cfg = { ...base, embedder: 'nomic', ollamaUrl: 'http://cursor-test.invalid', embedderVersion: 'cursor-test' };
    const originalFetch = globalThis.fetch;
    t.after(() => { globalThis.fetch = originalFetch; });
    let firstInput;
    globalThis.fetch = async (url, opts) => {
        if (String(url).endsWith('/api/show')) return Response.json({ version: 'test' });
        const { input } = JSON.parse(opts.body);
        firstInput ??= input[0];
        if (input.includes(firstInput)) return new Response('input length exceeds maximum context length', { status: 400 });
        return Response.json({ embeddings: input.map(() => [1, ...Array(cfg.embedDim - 1).fill(0)]) });
    };
    reindex(root, cfg, { onChangedFile: buildChunkWriter(cfg) });
    const first = await embedPending(root, cfg, { limit: 1 });
    assert.equal(first.embedded, 0);
    assert.equal(first.failed, 1);
    const next = await embedPending(root, cfg, { limit: 1 });
    assert.equal(next.embedded, 1);
    await assert.rejects(embedPending(root, cfg, { signal: AbortSignal.abort() }), { name: 'AbortError' });
});

test('embedPending retains completed vectors and stops after one system failure', async () => {
    const root = tmpProject({ 'ready.mjs': "export function readyVector() { return 'ready'; }\n" });
    const base = await initHashProject(root);
    const cfg = { ...base, embedder: 'nomic', ollamaUrl: 'http://partial-embed.invalid', ollamaModel: 'mock-partial', embedderVersion: `mock-partial:${base.embedDim}` };
    const originalFetch = globalThis.fetch;
    let failEmbed = false;
    let failedRequests = 0;
    globalThis.fetch = async (url, options = {}) => {
        if (String(url).endsWith('/api/show')) return new Response(JSON.stringify({ version: 'test' }), { status: 200 });
        if (String(url).endsWith('/api/embed')) {
            if (failEmbed) {
                failedRequests++;
                assert.ok(options.signal instanceof AbortSignal);
                return new Response('synthetic failure', { status: 500 });
            }
            const body = JSON.parse(options.body);
            return new Response(JSON.stringify({ embeddings: body.input.map(() => [1, ...Array(cfg.embedDim - 1).fill(0)]) }), { status: 200 });
        }
        return new Response('', { status: 404 });
    };
    try {
        reindex(root, cfg, { onChangedFile: buildChunkWriter(cfg) });
        const first = await embedPending(root, cfg);
        assert.equal(first.mode, 'hybrid');
        writeFileSync(join(root, 'pending.mjs'), "export function pendingVector() { return 'pending'; }\n");
        reindex(root, cfg, { onChangedFile: buildChunkWriter(cfg) });
        failEmbed = true;
        const partial = await embedPending(root, cfg);
        assert.equal(partial.mode, 'hybrid-partial');
        assert.ok(partial.failed > 0);
        assert.ok(partial.pending > 0);
        assert.ok(partial.current > 0);
        assert.equal(partial.stopped, 'embedder-failed');
        assert.equal(failedRequests, 1);
        failEmbed = false;
        const marker = openIndexDb(root, { embedDim: cfg.embedDim });
        setMeta(marker, 'embedder_version', 'previously-published');
        marker.close();
        const abort = new AbortController();
        const cancelled = await embedPending(root, cfg, { signal: abort.signal, onProgress(progress) {
            if (progress.completed > 0) abort.abort();
        } });
        assert.equal(cancelled.stopped, 'deadline-or-cancelled');
        const after = openIndexDb(root, { embedDim: cfg.embedDim });
        try { assert.equal(getMeta(after, 'embedder_version'), 'previously-published'); }
        finally { after.close(); }
    } finally {
        globalThis.fetch = originalFetch;
        rmSync(root, { recursive: true, force: true });
    }
});

test('embedRebuild publishes a complete generation only after all batches succeed', async (t) => {
    const code = Array.from({ length: 60 }, (_, i) => `export function example${i}() { return ${i}; }`).join('\n');
    const root = tmpProject({ 'many.mjs': code });
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const old = await initHashProject(root);
    reindex(root, old, { onChangedFile: buildChunkWriter(old) });
    await embedPending(root, old);
    function snapshot() {
        const db = openIndexDb(root, { embedDim: old.embedDim });
        try {
            return {
                metadata: db.prepare("SELECT key,value FROM meta WHERE key LIKE 'embed_%' ORDER BY key").all(),
                tags: db.prepare('SELECT chunk_id,embedder_version FROM chunks ORDER BY chunk_id').all(),
                vectors: db.prepare('SELECT chunk_id,embedding FROM vec_chunks ORDER BY chunk_id').all(),
            };
        } finally { db.close(); }
    }
    const before = snapshot();
    const cfg = { ...old, embedder: 'nomic', ollamaUrl: 'http://rebuild.invalid',
        ollamaModel: 'test-rebuild', embedderVersion: 'next-space', embedDim: old.embedDim + 8 };
    const savedFetch = globalThis.fetch;
    let calls = 0;
    let fail = true;
    let malformed = false;
    globalThis.fetch = async (url, opts) => {
        if (String(url).endsWith('/api/show')) return new Response('{}');
        calls++;
        if (calls === 2) {
            assert.deepEqual(snapshot(), before);
            if (fail) return new Response('backend unavailable', { status: 503 });
        }
        const input = JSON.parse(opts.body).input;
        return Response.json({ embeddings: input.map(() => [malformed ? null : 1, ...Array(cfg.embedDim - 1).fill(0)]) });
    };
    try {
        await assert.rejects(() => embedRebuild(root, cfg), { code: 'EMBEDDER_UNAVAILABLE' });
        assert.equal(calls, 2);
        assert.deepEqual(snapshot(), before);
        calls = 0;
        fail = false;
        malformed = true;
        await assert.rejects(() => embedRebuild(root, cfg), { code: 'EMBEDDER_UNAVAILABLE' });
        assert.deepEqual(snapshot(), before);
        malformed = false;
        calls = 0;
        const fixture = openIndexDb(root, { embedDim: old.embedDim });
        fixture.exec("CREATE TRIGGER reject_publish BEFORE UPDATE OF embedder_version ON chunks BEGIN SELECT RAISE(ABORT,'test publishing failure'); END");
        fixture.close();
        await assert.rejects(() => embedRebuild(root, cfg), /test publishing failure/);
        assert.deepEqual(snapshot(), before);
        const recover = openIndexDb(root, { embedDim: old.embedDim });
        recover.exec('DROP TRIGGER reject_publish');
        recover.close();
        calls = 0;
        const result = await embedRebuild(root, cfg);
        assert.equal(result.current, before.tags.length);
        const after = snapshot();
        assert.ok(after.tags.every(row => row.embedder_version === cfg.embedderVersion));
        assert.equal(after.vectors.length, before.tags.length);
        assert.ok(after.vectors.every(row => row.embedding.byteLength === cfg.embedDim * 4));
    } finally { globalThis.fetch = savedFetch; }
});

test('query embeddings имеют LRU cache и single-flight', async () => {
    const originalFetch = globalThis.fetch;
    let showCalls = 0;
    let embedCalls = 0;
    globalThis.fetch = async (url, options = {}) => {
        if (String(url).endsWith('/api/show')) {
            showCalls++;
            return new Response(JSON.stringify({ version: 'test' }), { status: 200 });
        }
        if (String(url).endsWith('/api/embed')) {
            embedCalls++;
            await new Promise((resolve) => setTimeout(resolve, 20));
            const body = JSON.parse(options.body);
            return new Response(JSON.stringify({ embeddings: body.input.map(() => [1, 0, 0, 0]) }), { status: 200 });
        }
        return new Response('', { status: 404 });
    };
    try {
        const cfg = {
            embedder: 'nomic',
            ollamaUrl: 'http://retrieval-v2-cache.invalid',
            ollamaModel: 'mock-model',
            embedderVersion: 'mock-model:4',
            embedDim: 4,
        };
        const [first, second] = await Promise.all([getEmbedder(cfg), getEmbedder(cfg)]);
        const [a, b] = await Promise.all([first.embed(['same query'], 'query'), second.embed(['same query'], 'query')]);
        const c = await first.embed(['same query'], 'query');
        assert.deepEqual([...a[0]], [1, 0, 0, 0]);
        assert.deepEqual([...b[0]], [1, 0, 0, 0]);
        assert.deepEqual([...c[0]], [1, 0, 0, 0]);
        assert.equal(embedCalls, 1, 'параллельный дубль и cache hit не вызывают Ollama повторно');
        assert.equal(showCalls, 1, 'availability probe объединён single-flight и кеширован коротким TTL');
    } finally {
        globalThis.fetch = originalFetch;
    }
});

test.after(() => rmSync(HOME, { recursive: true, force: true }));
