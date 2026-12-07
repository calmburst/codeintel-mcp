import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const HOME = mkdtempSync(join(tmpdir(), 'ci-home-closure-retrieval-'));
process.env.CODEINTEL_HOME = HOME;

const { loadConfig } = await import('../src/core/config.mjs');
const { openIndexDb } = await import('../src/core/db.mjs');
const { expandForFts } = await import('../src/core/ftsText.mjs');
const { upsertVector } = await import('../src/search/vector.mjs');
const { ftsQueryTokens, ftsSearch } = await import('../src/search/fts.mjs');
const { effectiveVectorCoverage, search } = await import('../src/search/hybrid.mjs');
const { doctor } = await import('../src/agent/doctor.mjs');
const { reindex } = await import('../src/index/indexer.mjs');
const { buildChunkWriter, embedPending } = await import('../src/search/chunkPipeline.mjs');
const { findDuplicates } = await import('../src/search/duplicates.mjs');

function tempRoot() {
    const root = mkdtempSync(join(tmpdir(), 'ci-closure-retrieval-'));
    mkdirSync(join(root, '.codeintel'), { recursive: true });
    return root;
}

function hashConfig(root, embedDim = 32) {
    writeFileSync(join(root, '.codeintel', 'config.json'), JSON.stringify({ embedder: 'hash', embedDim }));
    return loadConfig(root);
}

function insertFile(db, path, lang) {
    return Number(db.prepare('INSERT INTO files(path,sha256,lang) VALUES(?,?,?)').run(path, `sha:${path}`, lang).lastInsertRowid);
}

let chunkSequence = 0;
function insertChunk(db, fileId, { kind, symbol, content, parent = null, version = null }) {
    return Number(
        db
            .prepare(
                `INSERT INTO chunks(file_id,kind,symbol_name,breadcrumb,start_line,end_line,content,chunk_hash,embedder_version,parent_chunk_id)
                 VALUES(?,?,?,?,?,?,?,?,?,?)`,
            )
            .run(fileId, kind, symbol, symbol, 1, 2, content, `${fileId}:${kind}:${symbol}:${chunkSequence++}`, version, parent).lastInsertRowid,
    );
}

test('FTS query uses stored camel/acronym/snake/$ alternatives and reports infrastructure errors', () => {
    assert.deepEqual(ftsQueryTokens('URLParser'), ['URLParser', 'URL', 'Parser']);
    assert.deepEqual(ftsQueryTokens('$cacheWarmup snake_case'), ['cacheWarmup', 'cache', 'Warmup', 'snake', 'case']);

    const diagnostics = {};
    const brokenDb = { prepare() { throw new Error('no such table: fts_chunks'); } };
    assert.deepEqual(ftsSearch(brokenDb, 'URLParser', 5, { diagnostics }), []);
    assert.equal(diagnostics.ok, false);
    assert.equal(diagnostics.error.code, 'fts-query-error');
    assert.throws(() => ftsSearch(brokenDb, 'URLParser', 5, { strict: true }), { code: 'CODEINTEL_FTS_QUERY_ERROR' });
});

test('hybrid-partial coverage follows effective parent scope and doctor separates missing/error FTS', async () => {
    const root = tempRoot();
    const cfg = hashConfig(root, 32);
    const sourcePath = join(root, 'src', 'a.mjs');
    mkdirSync(join(root, 'src'), { recursive: true });
    writeFileSync(sourcePath, 'export function URLParser(){ return cacheWarmup; }');
    const db = openIndexDb(root, { create: true, embedDim: cfg.embedDim });
    const active = `hash:${cfg.embedDim}`;
    const a = insertFile(db, 'src/a.mjs', 'mjs');
    const b = insertFile(db, 'other/b.py', 'py');
    const parent = insertChunk(db, a, { kind: 'function', symbol: 'URLParser', content: '$cacheWarmup snake_case', version: active });
    const window = insertChunk(db, a, { kind: 'window', symbol: 'URLParser#C0-100', content: '$cacheWarmup snake_case', parent });
    insertChunk(db, b, { kind: 'function', symbol: 'outsideScope', content: 'pending outside scope' });
    upsertVector(db, parent, new Float32Array(cfg.embedDim).fill(0.1));
    db.prepare('INSERT INTO fts_chunks(rowid,symbol_name,breadcrumb,content) VALUES(?,?,?,?)')
        .run(parent, expandForFts('URLParser'), expandForFts('URLParser'), expandForFts('$cacheWarmup snake_case'));

    const scoped = effectiveVectorCoverage(db, active, { kinds: ['function'], dir: 'src/', files: ['src/a.mjs'], lang: 'mjs' });
    assert.deepEqual(scoped, { eligible: 2, current: 1, pending: 1, ratio: 0.5, complete: false });
    const found = await search(root, cfg, { query: 'URLParser', kind: 'function', dir: 'src/', files: ['src/a.mjs'], lang: 'mjs', db });
    assert.equal(found.mode, 'hybrid-partial');
    assert.deepEqual(found.coverage, scoped, 'partial response always carries effective-scope coverage');
    for (const query of ['URLParser', 'cacheWarmup', 'snake_case']) {
        assert.equal(ftsSearch(db, query, 5, { files: ['src/a.mjs'] })[0].chunk_id, parent);
    }

    db.prepare('DELETE FROM fts_chunks WHERE rowid=?').run(parent);
    const missing = await doctor(root, cfg, { file: 'src/a.mjs', db });
    assert.equal(missing.file.ftsEligible, 1);
    assert.equal(missing.file.ftsTotal, 0);
    assert.equal(missing.file.missingFts, 1);
    assert.ok(missing.explanations.some((item) => item.code === 'missing-fts'));
    assert.ok(!missing.explanations.some((item) => item.code === 'fts-error'));

    db.exec('DROP TABLE fts_chunks');
    const broken = await doctor(root, cfg, { db });
    assert.ok(broken.explanations.some((item) => item.code === 'fts-error'));
    assert.equal(broken.index.ftsTotal, null);
    db.close();
    rmSync(root, { recursive: true, force: true });
});

test('duplicates fragments cannot form a family from windows of one persistent parent', async () => {
    const root = tempRoot();
    const cfg = hashConfig(root, 32);
    const payload = Array.from({ length: 800 }, (_, i) => `const value${i}=step(input,${i});`).join('');
    writeFileSync(join(root, 'only.mjs'), `export function onlyOne(input){${payload}return value799;}`);
    const seed = openIndexDb(root, { create: true, embedDim: cfg.embedDim });
    seed.close();
    reindex(root, cfg, { onChangedFile: buildChunkWriter(cfg) });
    await embedPending(root, cfg);

    const result = findDuplicates(root, cfg, { threshold: -1, minLen: 0, kinds: ['function', 'window'], candidateK: 64 });
    assert.equal(result.clusterCount, 0);
    assert.ok(result.rejectedPairs > 0, 'same-parent pairs were explicitly rejected');

    // Legacy compatibility: orphan character windows are still normalized by #Cstart-end.
    const db = openIndexDb(root, { embedDim: cfg.embedDim });
    db.prepare("UPDATE chunks SET parent_chunk_id=NULL WHERE kind='window'").run();
    db.close();
    const legacy = findDuplicates(root, cfg, { threshold: -1, minLen: 0, kinds: ['function', 'window'], candidateK: 64 });
    assert.equal(legacy.clusterCount, 0);
    rmSync(root, { recursive: true, force: true });
});

test.after(() => rmSync(HOME, { recursive: true, force: true }));
