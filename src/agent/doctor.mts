import type { CodeIntelConfig } from '../core/config.mjs';
// Диагностика промаха без мутаций индекса: объясняет eligibility, parser/chunker, symbol rows,
// pending embeddings и свежесть CRG. Никаких reindex/embed/build/test побочных эффектов.
import { statSync } from 'node:fs';
import { extname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import ignoreModule from 'ignore';
const ignore = ignoreModule.default;
import { openIndexDb, openDb } from '../core/db.mjs';
import { crgDbPath, readOrdinaryFile, resolveProjectPath } from '../core/paths.mjs';
import { makeIgnoredPredicate, langOf } from '../index/walker.mjs';
import { parse } from '../index/parser.mjs';
import { chunkFile } from '../index/chunker.mjs';
import { search } from '../search/hybrid.mjs';
import { vectorIdSet, vectorInventory } from '../search/vector.mjs';
import { qualifiedSymbol } from '../structural/structural.mjs';

function posix(path = '') {
    return String(path).replace(/\\/g, '/').replace(/^\.\//, '');
}

function matchingIgnoreRules(rel: string, rules = []) {
    const out = [];
    for (const rule of rules) {
        try {
            if (ignore().add(rule).ignores(rel)) out.push(rule);
        } catch {
            /* malformed pattern is reported by config validation elsewhere */
        }
    }
    return out;
}

function gitIgnoreReason(root: string, rel: string) {
    try {
        const result = spawnSync('git', ['-C', root, 'check-ignore', '-v', '--no-index', '--', rel], { encoding: 'utf8', timeout: 3000, windowsHide: true });
        const line = (result.stdout || '').trim().split('\n')[0];
        if (!line) return null;
        const descriptor = line.split('\t')[0];
        const match = descriptor.match(/^(.*?):(\d+):(.*)$/);
        return match ? { source: match[1], line: Number(match[2]), rule: match[3] } : { source: descriptor, rule: descriptor };
    } catch {
        return null;
    }
}

function graphHealth(root: string, newestSourceMtime) {
    const path = crgDbPath(root);
    if (!path) return { available: false, stale: null, note: '.code-review-graph/graph.db отсутствует' };
    let mtimeMs = null;
    let nodes = null;
    let edges = null;
    try {
        mtimeMs = statSync(path).mtimeMs;
        const graph = openDb(path, { readonly: true, vec: false });
        try {
            nodes = graph.prepare('SELECT COUNT(*) c FROM nodes').get().c as number;
            edges = graph.prepare('SELECT COUNT(*) c FROM edges').get().c as number;
        } finally {
            graph.close();
        }
    } catch (error) {
        return { available: true, readable: false, note: error.message };
    }
    const staleByMs = newestSourceMtime && mtimeMs ? Math.max(0, newestSourceMtime - mtimeMs) : null;
    return { available: true, readable: true, path, nodes, edges, mtimeMs, stale: staleByMs != null ? staleByMs > 0 : null, staleByMin: staleByMs == null ? null : Math.round(staleByMs / 60000) };
}

export async function doctor(root: string, cfg: CodeIntelConfig, { file, symbol, query, k = 5, db: extDb }: { file?: string; symbol?: any; query?: string; k?: number; db?: ReturnType<typeof openIndexDb> } = {}) {
    const target = file ? resolveProjectPath(root, file, { missing: true }) : null;
    const rel = target?.rel ?? null;
    const requestedSymbol = symbol ? qualifiedSymbol(typeof symbol === 'object' ? symbol : { name: symbol, file: rel }) : null;
    const db = extDb || openIndexDb(root, { embedDim: cfg.embedDim });
    try {
        const expectedEmbedderVersion = cfg.embedder === 'hash' ? `hash:${cfg.embedDim}` : cfg.embedderVersion;
        const inventory = vectorInventory(db, { embedderVersion: expectedEmbedderVersion });
        const vectorIds = vectorIdSet(db);
        let ftsIds = null;
        let ftsReadError = null;
        try {
            ftsIds = new Set(db.prepare('SELECT rowid FROM fts_chunks').all().map((row) => Number(row.rowid)));
        } catch (error) {
            ftsReadError = { code: 'fts-error', message: error?.message || String(error) };
        }
        const totals = db
            .prepare(`SELECT (SELECT COUNT(*) FROM files) files,
                             (SELECT COUNT(*) FROM chunks) chunks,
                             (SELECT COUNT(*) FROM symbols) symbols`)
            .get();
        totals.embeddings = inventory.embeddings;
        totals.currentEmbeddings = inventory.current;
        totals.pending = inventory.pending;
        totals.embeddingVersionMismatch = inventory.versionMismatch;
        const ftsEligibleIds = db
            .prepare("SELECT chunk_id FROM chunks WHERE kind <> 'window'")
            .all()
            .map((row) => Number(row.chunk_id));
        totals.ftsEligible = ftsEligibleIds.length;
        totals.ftsTotal = ftsIds ? ftsEligibleIds.filter((id) => ftsIds.has(id)).length : null;
        totals.missingFts = ftsIds ? totals.ftsEligible - totals.ftsTotal : null;
        totals.ftsError = ftsReadError;
        let lastIndexErrors = [];
        try {
            const raw = db.prepare("SELECT value FROM meta WHERE key='last_parse_errors'").get()?.value;
            if (raw) lastIndexErrors = JSON.parse(String(raw));
        } catch {
            lastIndexErrors = [];
        }
        const newestSourceMtime = Number(db.prepare('SELECT MAX(mtime_ms) value FROM files').get()?.value || 0) || null;
        const explanations = [];
        const result: Record<string, any> = {
            readOnly: true,
            requested: { file: rel, symbol: requestedSymbol, query: query || null },
            index: {
                ...totals,
                expectedEmbedderVersion,
                embeddingCoverage: totals.chunks ? +(Number(totals.currentEmbeddings) / Number(totals.chunks)).toFixed(4) : 1,
                mode: totals.currentEmbeddings === 0 ? 'bm25-only' : totals.pending ? 'hybrid-partial' : 'hybrid',
                lastErrors: lastIndexErrors,
            },
            graph: graphHealth(root, newestSourceMtime),
            explanations,
        };
        if (ftsReadError) explanations.push({ code: 'fts-error', message: 'FTS index недоступен для чтения', details: ftsReadError });

        if (rel) {
            const { abs, exists } = target;
            const logical = join(root, rel);
            const supported = Boolean(langOf(cfg, logical));
            const eligible = exists && supported ? !makeIgnoredPredicate(root, cfg)(logical, statSync(abs)) : false;
            const row = db.prepare('SELECT file_id,path,lang,size_bytes,mtime_ms,indexed_at FROM files WHERE path=?').get(rel) || null;
            const fileChunks = row
                ? db.prepare('SELECT chunk_id,kind,symbol_name,embedder_version FROM chunks WHERE file_id=?').all(row.file_id)
                : [];
            const counts: Record<string, number | null> = {
                chunks: fileChunks.length,
                symbolChunks: fileChunks.filter((chunk) => chunk.symbol_name != null && chunk.kind !== 'window').length,
                embeddings: fileChunks.filter((chunk) => vectorIds.has(Number(chunk.chunk_id))).length,
                pending: fileChunks.filter((chunk) => chunk.embedder_version !== expectedEmbedderVersion || !vectorIds.has(Number(chunk.chunk_id))).length,
                embeddingVersionMismatch: fileChunks.filter((chunk) => vectorIds.has(Number(chunk.chunk_id)) && chunk.embedder_version !== expectedEmbedderVersion).length,
                ftsEligible: fileChunks.filter((chunk) => chunk.kind !== 'window').length,
                ftsTotal: ftsIds ? fileChunks.filter((chunk) => chunk.kind !== 'window' && ftsIds.has(Number(chunk.chunk_id))).length : null,
            };
            counts.missingFts = ftsIds ? counts.ftsEligible - counts.ftsTotal : null;
            let live = null;
            if (exists && supported) {
                try {
                    const raw = readOrdinaryFile(abs, target);
                    const parsed = parse(logical, raw);
                    const chunks = chunkFile(rel, raw, parsed, { subChunk: cfg.subChunk });
                    live = { parse: 'ok', chunks: chunks.length, symbols: chunks.filter((chunk) => chunk.symbol_name && chunk.kind !== 'window').length };
                } catch (error) {
                    live = { parse: 'error', error: error.message };
                }
            }
            const blacklistRules = (cfg.blacklist || []).map((item) => `${item}/`);
            const exclusion = {
                blacklist: matchingIgnoreRules(rel, blacklistRules),
                configured: matchingIgnoreRules(rel, cfg.exclude || []),
                gitignore: gitIgnoreReason(root, rel),
                reincluded: matchingIgnoreRules(rel, cfg.include || []),
            };
            result.file = {
                path: rel,
                exists,
                extension: extname(rel),
                supported,
                eligible,
                indexed: Boolean(row),
                row,
                chunks: Number(counts.chunks || 0),
                symbolChunks: Number(counts.symbolChunks || 0),
                embeddings: Number(counts.embeddings || 0),
                pending: Number(counts.pending || 0),
                embeddingVersionMismatch: Number(counts.embeddingVersionMismatch || 0),
                ftsEligible: Number(counts.ftsEligible || 0),
                ftsTotal: counts.ftsTotal == null ? null : Number(counts.ftsTotal),
                missingFts: counts.missingFts == null ? null : Number(counts.missingFts),
                fts: {
                    eligible: Number(counts.ftsEligible || 0),
                    indexed: counts.ftsTotal == null ? null : Number(counts.ftsTotal),
                    missing: counts.missingFts == null ? null : Number(counts.missingFts),
                    error: ftsReadError,
                },
                live,
                exclusion,
                lastIndexErrors: lastIndexErrors.filter((item) => posix(item.file) === rel),
            };
            const excludedByRule = exclusion.blacklist.length > 0
                || exclusion.configured.length > 0
                || Boolean(exclusion.gitignore);
            if (!exists) explanations.push({ code: 'file-not-found', message: `${rel} отсутствует на диске` });
            else if (!supported) explanations.push({ code: 'unsupported-extension', message: `${extname(rel) || '(без расширения)'} отсутствует в cfg.languages` });
            if (excludedByRule || (exists && supported && !eligible)) explanations.push({ code: 'excluded', message: 'файл отфильтрован walker', details: exclusion });
            else if (exists && supported && eligible && !row) explanations.push({ code: 'not-indexed', message: 'файл eligible, но отсутствует в files: нужен reconcile/reindex' });
            else if (exists && supported && eligible && live?.parse === 'error') explanations.push({ code: 'parse-error', message: live.error });
            else if (exists && supported && eligible && result.file.lastIndexErrors.length) explanations.push({ code: 'last-index-error', message: 'последний reconcile зафиксировал ошибку этого файла', details: result.file.lastIndexErrors });
            else if (exists && supported && eligible && !counts.chunks) explanations.push({ code: 'zero-chunks', message: 'файл есть в files, но chunker не создал чанков' });
            else if (exists && supported && eligible && Number(counts.pending || 0) > 0) explanations.push({
                code: 'pending-embeddings',
                message: `${Number(counts.pending || 0)} чанков файла требуют embedding`,
                missing: Math.max(0, Number(counts.chunks || 0) - Number(counts.embeddings || 0)),
                versionMismatch: Number(counts.embeddingVersionMismatch || 0),
            });
            if (counts.missingFts > 0) explanations.push({
                code: 'missing-fts',
                message: `${Number(counts.missingFts)} чанков файла отсутствуют в FTS index`,
                eligible: Number(counts.ftsEligible),
                indexed: Number(counts.ftsTotal),
            });
        }

        if (requestedSymbol?.name) {
            const clauses = ['s.name=?'];
            const params = [requestedSymbol.name];
            if (requestedSymbol.file) {
                clauses.push('f.path=?');
                params.push(requestedSymbol.file);
            }
            if (requestedSymbol.kind) {
                clauses.push('lower(s.kind)=lower(?)');
                params.push(requestedSymbol.kind);
            }
            if (requestedSymbol.line) {
                clauses.push('s.start_line=?');
                params.push(requestedSymbol.line);
            }
            const definitions = db
                .prepare(`SELECT s.name,s.kind,s.start_line AS line,s.end_line AS endLine,f.path AS file FROM symbols s JOIN files f ON f.file_id=s.file_id WHERE ${clauses.join(' AND ')} ORDER BY f.path,s.start_line`)
                .all(...params)
                .map((def) => ({ ...(def as { file: string; kind: string; line: number; endLine: number; name: string }), identity: qualifiedSymbol(def) }));
            const chunkClauses = ['c.symbol_name=?', "c.kind<>'window'"];
            const chunkParams = [requestedSymbol.name];
            if (requestedSymbol.file) {
                chunkClauses.push('f.path=?');
                chunkParams.push(requestedSymbol.file);
            }
            if (requestedSymbol.kind) {
                chunkClauses.push('lower(c.kind)=lower(?)');
                chunkParams.push(requestedSymbol.kind);
            }
            let exactChunkRows = db
                .prepare(`SELECT c.chunk_id,c.kind,c.start_line AS line,c.end_line AS endLine,c.embedder_version,f.path AS file
                          FROM chunks c JOIN files f ON f.file_id=c.file_id
                          WHERE ${chunkClauses.join(' AND ')} ORDER BY f.path,c.start_line`)
                .all(...chunkParams);
            if (requestedSymbol.line) {
                // Decorators may make chunk.start_line precede symbols.start_line. Pair by the exact
                // symbol end/range instead of accepting an embedded same-name sibling.
                exactChunkRows = definitions.length
                    ? exactChunkRows.filter((row) => definitions.some((def) => row.file === def.file
                        && String(row.kind || '').toLowerCase() === String(def.kind || '').toLowerCase()
                        && Number(row.endLine) === Number(def.endLine)
                        && Number(row.line) <= Number(def.line)))
                    : [];
            }
            const chunkRows = exactChunkRows
                .map((row) => ({
                    kind: row.kind,
                    line: row.line,
                    endLine: row.endLine,
                    file: row.file,
                    embedded: row.embedder_version === expectedEmbedderVersion && vectorIds.has(Number(row.chunk_id)),
                }));
            result.symbol = { identity: requestedSymbol, found: definitions.length > 0, definitions, chunks: chunkRows };
            if (!definitions.length) explanations.push({ code: 'symbol-not-found', message: `символ ${requestedSymbol.name} отсутствует${requestedSymbol.file ? ` в ${requestedSymbol.file}` : ''}` });
            else if (!chunkRows.some((row) => row.embedded)) explanations.push({ code: 'symbol-without-embedding', message: 'определение найдено, но ни один его chunk не имеет embedding' });
        }

        if (query) {
            const found = await search(root, cfg, { query, k, db });
            result.query = found;
            const queryFtsError = found.diagnostics?.fts || null;
            if (queryFtsError && !ftsReadError) explanations.push({ code: 'fts-error', message: 'FTS query завершился инфраструктурной ошибкой', details: queryFtsError });
            if (!found.count && !queryFtsError) explanations.push({ code: 'query-no-results', message: 'FTS/vector retrieval не вернул результатов' });
            if (found.mode === 'bm25-only') explanations.push({ code: 'query-vector-unavailable', message: 'запрос выполнен без vector branch' });
            if (found.mode === 'hybrid-partial') explanations.push({ code: 'query-vector-partial', message: 'vector branch использовал только активную часть индекса; отрицательный результат неполон' });
        }
        if (lastIndexErrors.length && !rel) explanations.push({ code: 'last-index-errors', message: `последний reconcile зафиксировал ${lastIndexErrors.length} ошибок`, details: lastIndexErrors.slice(0, 20) });
        if (result.graph.available && result.graph.readable === false) {
            explanations.push({ code: 'graph-unreadable', message: result.graph.error || 'Не удалось прочитать CRG' });
        } else if (result.graph.available && (result.graph.nodes === 0 || result.graph.stale)) {
            explanations.push({ code: 'graph-stale', message: result.graph.nodes === 0 ? 'CRG существует, но не содержит nodes' : `CRG старее исходников на ${result.graph.staleByMin} мин` });
        }
        result.ok = explanations.length === 0;
        return result;
    } finally {
        if (!extDb) db.close();
    }
}

export const explainMiss = doctor;
