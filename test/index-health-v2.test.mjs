import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const HOME = mkdtempSync(join(tmpdir(), 'ci-home-health-v2-'));
process.env.CODEINTEL_HOME = HOME;

const { main } = await import('../src/cli.mjs');
const { loadConfig } = await import('../src/core/config.mjs');
const { projectConfigPath } = await import('../src/core/paths.mjs');
const { indexStatus } = await import('../src/core/index.mjs');
const { openIndexDb } = await import('../src/core/db.mjs');
const { reindex } = await import('../src/index/indexer.mjs');
const { buildChunkWriter, embedPending } = await import('../src/search/chunkPipeline.mjs');

function project() {
    const root = mkdtempSync(join(tmpdir(), 'ci-health-v2-'));
    writeFileSync(join(root, 'sample.mjs'), 'export function firstValue(v) { return v + 1; }\n');
    writeFileSync(join(root, 'stable.mjs'), 'export function stableValue(v) { return v; }\n');
    return root;
}

test('index_status различает полный и частичный hybrid и раскрывает покрытие', async () => {
    const root = project();
    await main(['init', '--root', root]);
    writeFileSync(projectConfigPath(root), JSON.stringify({ embedder: 'hash' }));
    const cfg = loadConfig(root);

    reindex(root, cfg, { onChangedFile: buildChunkWriter(cfg) });
    await embedPending(root, cfg);
    const complete = await indexStatus(root, { refresh: false });
    assert.equal(complete.mode, 'hybrid');
    assert.equal(complete.pendingEmbeddings, 0);
    assert.equal(complete.embeddingCoverage, 100);
    assert.equal(complete.coverageOk, true);
    assert.equal(complete.currentEmbeddings, complete.chunks);
    assert.equal(complete.missingSymbolChunks, 0);
    assert.equal(complete.symbolChunkCoverage, 100);
    assert.ok(complete.ftsCoverage >= 100);

    writeFileSync(join(root, 'sample.mjs'), 'export function secondValue(v) { return v + 2; }\n');
    reindex(root, cfg, { onChangedFile: buildChunkWriter(cfg) });
    const partial = await indexStatus(root, { refresh: false });
    assert.equal(partial.mode, 'hybrid-partial');
    assert.ok(partial.pendingEmbeddings > 0);
    assert.ok(partial.embeddingCoverage < 100);
    assert.equal(partial.coverageOk, false);
    assert.ok(partial.issues.some((issue) => issue.code === 'pending_embeddings'));

    rmSync(root, { recursive: true, force: true });
});

test('один chunk не маскирует два одинаковых symbol occurrence', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ci-health-occurrence-'));
    writeFileSync(join(root, 'same.mjs'), 'function same(){return 1}function same(){return 1}\n');
    await main(['init', '--root', root]);
    writeFileSync(projectConfigPath(root), JSON.stringify({ embedder: 'hash' }));
    const cfg = loadConfig(root);
    reindex(root, cfg, { onChangedFile: buildChunkWriter(cfg) });
    const db = openIndexDb(root, { embedDim: cfg.embedDim });
    const rows = db.prepare("SELECT chunk_id FROM chunks WHERE kind='function' AND symbol_name='same' ORDER BY chunk_id").all();
    assert.equal(rows.length, 2);
    db.prepare('DELETE FROM fts_chunks WHERE rowid=?').run(rows[1].chunk_id);
    db.prepare('DELETE FROM chunks WHERE chunk_id=?').run(rows[1].chunk_id);
    db.close();
    const status = await indexStatus(root, { refresh: false });
    assert.equal(status.semanticSymbols, 2);
    assert.equal(status.chunkedSemanticSymbols, 1);
    assert.equal(status.missingSymbolChunks, 1);
    rmSync(root, { recursive: true, force: true });
});

test.after(() => rmSync(HOME, { recursive: true, force: true }));
