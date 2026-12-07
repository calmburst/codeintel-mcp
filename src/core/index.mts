// Публичная поверхность ядра-библиотеки codeintel (артефакт 1).
// Импортируется командной строкой, MCP-сервером и шлюзом-демоном.
export type { CodeIntelConfig } from './config.mjs';
export { loadConfig, DEFAULTS } from './config.mjs';
export { hashFile, hashContent, hashParts, normalizeEol, sha256 } from './hash.mjs';
export {
    findProjectRoot,
    indexDbPath,
    projectDir,
    catalogDbPath,
    globalDir,
    crgDbPath,
    projectConfigPath,
} from './paths.mjs';
export { openIndexDb, openCatalogDb, openDb, getMeta, setMeta, projectInitialized, ensureProjectDir, applyIndexSchema } from './db.mjs';
export { log, CodeIntelError, ErrorCode } from './log.mjs';
export { SCHEMA_VERSION } from './schema.mjs';

import { getMeta, openIndexDb, projectInitialized } from './db.mjs';
import { loadConfig } from './config.mjs';
import { findProjectRoot } from './paths.mjs';
import { reindex } from '../index/indexer.mjs';
import { buildChunkWriter } from '../search/chunkPipeline.mjs';
import { vectorInventory } from '../search/vector.mjs';
import { CHUNKER_VERSION } from '../index/chunker.mjs';
import { currentCacheVersionGlob } from '../checks/cache.mjs';

// Сводный статус индекса проекта (основа index_status и хука свежести).
export async function indexStatus(root = findProjectRoot(), { refresh = true }: { refresh?: boolean } = {}) {
    const cfg = loadConfig(root);
    const configuredEmbedderVersion = cfg.embedder === 'hash' ? `hash:${cfg.embedDim}` : cfg.embedderVersion;
    if (!projectInitialized(root)) {
        return { root, initialized: false };
    }
    const refreshStats = refresh ? reindex(root, cfg, { onChangedFile: buildChunkWriter(cfg) }) : null;
    const db = openIndexDb(root, { embedDim: cfg.embedDim });
    try {
        const files = db.prepare('SELECT COUNT(*) c FROM files').get().c as number;
        const chunks = db.prepare('SELECT COUNT(*) c FROM chunks').get().c as number;
        const symbols = db.prepare('SELECT COUNT(*) c FROM symbols').get().c as number;
        const semanticSymbols = db
            .prepare("SELECT COUNT(*) c FROM symbols WHERE kind IN ('function','method','class','interface','type')")
            .get().c as number;
        // Within each (file, kind, name, end) group a symbol can consume only a chunk
        // starting at or before it. The largest prefix deficit counts unmatched symbols,
        // including duplicates, without materializing a symbol × chunk join.
        const chunkedSemanticSymbols = Number(db.prepare(`
            WITH events AS (
                SELECT file_id,kind,name,end_line,start_line,1 AS demand,0 AS supply FROM symbols
                WHERE kind IN ('function','method','class','interface','type') AND end_line IS NOT NULL AND start_line IS NOT NULL
                UNION ALL
                SELECT file_id,kind,symbol_name,end_line,start_line,0,1 FROM chunks
                WHERE kind IN ('function','method','class','interface','type') AND end_line IS NOT NULL AND start_line IS NOT NULL
            ), coordinates AS (
                SELECT file_id,kind,name,end_line,start_line,SUM(demand) AS demand,SUM(supply) AS supply
                FROM events GROUP BY file_id,kind,name,end_line,start_line
            ), balances AS (
                SELECT *, SUM(demand-supply) OVER (PARTITION BY file_id,kind,name,end_line ORDER BY start_line) AS deficit
                FROM coordinates
            ), matched AS (
                SELECT SUM(demand)-MAX(0,MAX(deficit)) AS n FROM balances GROUP BY file_id,kind,name,end_line
            ) SELECT COALESCE(SUM(n),0) AS c FROM matched
        `).get().c);
        const missingSymbolChunks = Math.max(0, semanticSymbols - chunkedSemanticSymbols);
        const vectors = vectorInventory(db, { embedderVersion: configuredEmbedderVersion });
        const embeddings = vectors.embeddings;
        const fts = db.prepare('SELECT COUNT(*) c FROM fts_chunks').get().c as number;
        const windowChunks = db.prepare("SELECT COUNT(*) c FROM chunks WHERE kind='window'").get().c as number;
        const searchableChunks = chunks - windowChunks;
        const pendingEmbeddings = vectors.pending;
        const currentEmbeddings = vectors.current;
        const orphanEmbeddings = vectors.orphan;
        const orphanFts = db
            .prepare('SELECT COUNT(*) c FROM fts_chunks x LEFT JOIN chunks c ON c.chunk_id=x.rowid WHERE c.chunk_id IS NULL')
            .get().c as number;
        const missingFts = db
            .prepare("SELECT COUNT(*) c FROM chunks c LEFT JOIN fts_chunks x ON x.rowid=c.chunk_id WHERE c.kind<>'window' AND x.rowid IS NULL")
            .get().c as number;
        const zeroChunkFiles = db
            .prepare('SELECT COUNT(*) c FROM files f LEFT JOIN chunks c ON c.file_id=f.file_id WHERE c.chunk_id IS NULL')
            .get().c as number;
        const chunkColumns = new Set(db.prepare('PRAGMA table_info(chunks)').all().map((row) => row.name));
        const parentedWindows = chunkColumns.has('parent_chunk_id')
            ? db.prepare("SELECT COUNT(*) c FROM chunks WHERE kind='window' AND parent_chunk_id IS NOT NULL").get().c as number
            : 0;
        const lastIndexed = db.prepare('SELECT MAX(indexed_at) m FROM files').get().m;
        const lastReconcile = Number(db.prepare("SELECT value v FROM meta WHERE key='last_reconcile_at'").get()?.v || 0) || null;
        const embedderVersion = db.prepare("SELECT value v FROM meta WHERE key='embedder_version'").get()?.v || '';
        const currentCheckVersion = currentCacheVersionGlob();
        const checks = db
            .prepare('SELECT COUNT(*) c FROM (SELECT 1 FROM check_cache WHERE tool_version GLOB ? GROUP BY target,check_type)')
            .get(currentCheckVersion).c as number;
        const checkCacheEntries = db.prepare('SELECT COUNT(*) c FROM check_cache WHERE tool_version GLOB ?').get(currentCheckVersion).c as number;
        const totalCheckCacheEntries = db.prepare('SELECT COUNT(*) c FROM check_cache').get().c as number;
        const obsoleteCheckCacheEntries = Math.max(0, totalCheckCacheEntries - checkCacheEntries);
        let lastReindexStats = null;
        let parseErrors = [];
        try {
            const raw = db.prepare("SELECT value v FROM meta WHERE key='last_reindex_stats'").get()?.v;
            if (raw) lastReindexStats = JSON.parse(String(raw));
        } catch {
            lastReindexStats = null;
        }
        try {
            const raw = db.prepare("SELECT value v FROM meta WHERE key='last_parse_errors'").get()?.v;
            if (raw) parseErrors = JSON.parse(String(raw));
        } catch {
            parseErrors = [];
        }
        const embeddingCoverage = chunks ? Number(((currentEmbeddings / chunks) * 100).toFixed(2)) : 100;
        const ftsCoverage = searchableChunks ? Number(((fts / searchableChunks) * 100).toFixed(2)) : 100;
        const symbolChunkCoverage = semanticSymbols ? Number(((chunkedSemanticSymbols / semanticSymbols) * 100).toFixed(2)) : 100;
        const indexedChunkerVersion = Number(getMeta(db, 'chunker_version') || 0) || null;
        const chunkerCurrent = indexedChunkerVersion === CHUNKER_VERSION;
        const mode = currentEmbeddings === 0 ? 'bm25-only' : pendingEmbeddings > 0 ? 'hybrid-partial' : 'hybrid';
        const issues = [];
        if (!chunkerCurrent) issues.push({ code: 'chunker_version_mismatch', expected: CHUNKER_VERSION, actual: indexedChunkerVersion });
        if (pendingEmbeddings > 0) issues.push({ code: 'pending_embeddings', count: pendingEmbeddings });
        if (orphanEmbeddings > 0) issues.push({ code: 'orphan_embeddings', count: orphanEmbeddings });
        if (orphanFts > 0) issues.push({ code: 'orphan_fts', count: orphanFts });
        if (missingFts > 0) issues.push({ code: 'missing_fts', count: missingFts });
        if (missingSymbolChunks > 0) issues.push({ code: 'missing_symbol_chunks', count: missingSymbolChunks });
        if (fts !== searchableChunks) issues.push({ code: 'fts_mismatch', expected: searchableChunks, actual: fts });
        if (zeroChunkFiles > 0) issues.push({ code: 'zero_chunk_files', count: zeroChunkFiles });
        if (parseErrors.length > 0) issues.push({ code: 'index_errors', count: parseErrors.length });
        if (windowChunks > 0 && parentedWindows < windowChunks) {
            issues.push({ code: 'unparented_windows', count: windowChunks - parentedWindows });
        }
        return {
            root,
            initialized: true,
            files,
            chunks,
            symbols,
            semanticSymbols,
            chunkedSemanticSymbols,
            missingSymbolChunks,
            symbolChunkCoverage,
            embeddings,
            currentEmbeddings,
            pendingEmbeddings,
            embeddingCoverage,
            fts,
            ftsCoverage,
            windowChunks,
            parentedWindows,
            searchableChunks,
            orphanEmbeddings,
            orphanFts,
            missingFts,
            zeroChunkFiles,
            checks,
            checkCacheEntries,
            obsoleteCheckCacheEntries,
            embedderVersion,
            configuredEmbedderVersion,
            indexedChunkerVersion,
            expectedChunkerVersion: CHUNKER_VERSION,
            chunkerCurrent,
            mode,
            coverageOk: issues.length === 0,
            issues,
            parseErrors,
            lastReindexStats,
            lastIndexedMs: lastIndexed || null,
            lastReconcileMs: lastReconcile,
            ageMin: lastReconcile ? Math.round((Date.now() - lastReconcile) / 60000) : null,
            refresh: refreshStats
                ? {
                      scanned: refreshStats.scanned,
                      added: refreshStats.added,
                      updated: refreshStats.updated,
                      removed: refreshStats.removed,
                      unchanged: refreshStats.unchanged,
                      skipped: refreshStats.skipped,
                      readErrors: refreshStats.readErrors || 0,
                      parseErrors: refreshStats.parseErrors || 0,
                      forcedFull: !!refreshStats.forcedFull,
                      chunkerVersion: refreshStats.chunkerVersion,
                      eligible: refreshStats.scanned,
                  }
                : null,
        };
    } finally {
        db.close();
    }
}
