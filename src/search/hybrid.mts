import type { CodeIntelConfig } from '../core/config.mjs';
// Hybrid retrieval v2: scoped vector+BM25, parent/window collapse and explainable RRF.
import { openIndexDb } from '../core/db.mjs';
import { knn, vectorCount, vectorIdSet } from './vector.mjs';
import { ftsSearch } from './fts.mjs';
import { getEmbedder } from '../embed/embedder.mjs';

const RRF_K = 60;
const BRANCH_K = 50;
const WINDOW_OVERFETCH = 4;
const MAX_VECTOR_OVERFETCH = 4096;
const DEFAULT_N = 10;
const EXACT_SYMBOL_BOOST = 0.08;
const SYMBOL_TOKEN_BOOST = 0.012;
const MAX_SYMBOL_TOKEN_BOOST = 0.06;
const EXACT_PATH_BOOST = 0.03;
const PARTIAL_PATH_BOOST = 0.012;
const VECTOR_QUALITY_WEIGHT = 0.12;
const TEST_PATH_PENALTY = 0.012;
// For agent work a named declaration is a more actionable landing point than a
// module-preamble/file chunk from the same source. Keep the prior deliberately
// small so strong semantic/lexical evidence can still rank a file chunk first.
const DECLARATION_PRIOR = 0.003;

function placeholders(values) {
    return values.map(() => '?').join(',');
}

function scopeSql({ kinds, dir, files, lang }: { kinds?: string[]; dir?: string; files?: string[]; lang?: string } = {}, { alias = 'c' }: { alias?: string } = {}) {
    const filters = [];
    const params = [];
    if (kinds?.length) {
        filters.push(`${alias}.kind IN (${placeholders(kinds)})`);
        params.push(...kinds);
    }
    if (dir) {
        filters.push('instr(f.path, ?) = 1');
        params.push(dir);
    }
    if (files?.length) {
        filters.push(`f.path IN (${placeholders(files)})`);
        params.push(...files);
    }
    if (lang) {
        filters.push('f.lang = ?');
        params.push(lang);
    }
    return { sql: filters.length ? ` AND ${filters.join(' AND ')}` : '', params };
}

// Coverage must use the exact same logical scope as scoped KNN. A window belongs to
// its persistent parent, so kind/file/lang filters are evaluated on the effective
// parent while the vector eligibility still counts every searchable source chunk.
export function effectiveVectorCoverage(db, embedderVersion: string, { kinds, dir, files, lang }: { kinds?: string[]; dir?: string; files?: string[]; lang?: string } = {}) {
    if (!embedderVersion) return { eligible: 0, current: 0, pending: 0, ratio: 0, complete: false };
    if ((kinds !== undefined && kinds.length === 0) || (files !== undefined && files.length === 0)) {
        return { eligible: 0, current: 0, pending: 0, ratio: 1, complete: true };
    }
    const filters = ["(c.kind <> 'window' OR c.parent_chunk_id IS NOT NULL)"];
    const params = [];
    if (kinds?.length) {
        filters.push(`COALESCE(p.kind, c.kind) IN (${placeholders(kinds)})`);
        params.push(...kinds);
    }
    if (dir) {
        filters.push('instr(f.path, ?) = 1');
        params.push(dir);
    }
    if (files?.length) {
        filters.push(`f.path IN (${placeholders(files)})`);
        params.push(...files);
    }
    if (lang) {
        filters.push('f.lang = ?');
        params.push(lang);
    }
    const rows = db
        .prepare(
            `SELECT c.chunk_id, c.embedder_version
             FROM chunks c
             LEFT JOIN chunks p ON p.chunk_id=c.parent_chunk_id
             JOIN files f ON f.file_id=COALESCE(p.file_id, c.file_id)
             WHERE ${filters.join(' AND ')}`,
        )
        .all(...params);
    const vectorIds = vectorIdSet(db);
    let current = 0;
    for (const row of rows) {
        if (row.embedder_version === embedderVersion && vectorIds.has(Number(row.chunk_id))) current++;
    }
    const eligible = rows.length;
    const pending = eligible - current;
    return { eligible, current, pending, ratio: eligible ? +(current / eligible).toFixed(4) : 1, complete: pending === 0 };
}

export function exactCandidateIds(db, query: string, scope, limit: number) {
    const trimmed = String(query || '').trim().replace(/\\/g, '/');
    if (!trimmed) return [];
    const identifierLike = /^[\p{L}_$][\p{L}\p{N}_$]*$/u.test(trimmed);
    const pathLike = trimmed.includes('/') || /\.[a-z0-9]{1,12}$/i.test(trimmed);
    // Обычная NL-фраза не имеет exact-ветви: это сохраняет поиск O(top-k), а не O(all chunks).
    if (!identifierLike && !pathLike) return [];
    const scoped = scopeSql(scope);
    const ids = [];
    if (identifierLike) {
        ids.push(
            ...db
                .prepare(
                    `SELECT c.chunk_id
                     FROM chunks c JOIN files f ON f.file_id=c.file_id
                     WHERE c.kind <> 'window' AND c.symbol_name=? COLLATE NOCASE${scoped.sql}
                     ORDER BY c.chunk_id LIMIT ?`,
                )
                .all(trimmed, ...scoped.params, limit)
                .map((row) => Number(row.chunk_id)),
        );
    }
    if (pathLike && ids.length < limit) {
        const remaining = limit - ids.length;
        const suffix = `/${trimmed}`;
        ids.push(
            ...db
                .prepare(
                    `SELECT c.chunk_id
                     FROM files f JOIN chunks c ON c.file_id=f.file_id
                     WHERE c.kind <> 'window'
                       AND (f.path=? COLLATE NOCASE OR substr(f.path, -length(?))=? COLLATE NOCASE)${scoped.sql}
                     ORDER BY c.chunk_id LIMIT ?`,
                )
                .all(trimmed, suffix, suffix, ...scoped.params, remaining)
                .map((row) => Number(row.chunk_id)),
        );
    }
    return [...new Set(ids)].slice(0, limit);
}

// One metadata read for all branch candidates. For a window source, display fields come from its parent.
function loadCandidateRows(db, ids) {
    if (!ids.length) return new Map();
    const rows = db
        .prepare(
            `SELECT c.chunk_id AS source_chunk_id,
                    COALESCE(p.chunk_id, c.chunk_id) AS chunk_id,
                    COALESCE(p.kind, c.kind) AS kind,
                    COALESCE(p.symbol_name, c.symbol_name) AS symbol_name,
                    COALESCE(p.breadcrumb, c.breadcrumb) AS breadcrumb,
                    COALESCE(p.start_line, c.start_line) AS start_line,
                    COALESCE(p.content, c.content) AS content,
                    c.kind AS source_kind,
                    c.start_line AS source_line,
                    c.content AS source_content,
                    f.path, f.lang
             FROM chunks c
             LEFT JOIN chunks p ON p.chunk_id=c.parent_chunk_id
             JOIN files f ON f.file_id=COALESCE(p.file_id, c.file_id)
             WHERE c.chunk_id IN (${placeholders(ids)})`,
        )
        .all(...ids);
    return new Map(rows.map((row) => [Number(row.source_chunk_id), { ...row, chunk_id: Number(row.chunk_id) }]));
}

function uniqueEffectiveParents(db, ids) {
    if (!ids.length) return 0;
    const unique = new Set();
    const batchSize = 500;
    for (let offset = 0; offset < ids.length; offset += batchSize) {
        const batch = ids.slice(offset, offset + batchSize);
        const rows = db
            .prepare(
                `SELECT c.kind, c.parent_chunk_id, c.chunk_id
                 FROM chunks c WHERE c.chunk_id IN (${placeholders(batch)})`,
            )
            .all(...batch);
        for (const row of rows) {
            if (row.kind === 'window' && row.parent_chunk_id == null) continue;
            unique.add(Number(row.parent_chunk_id ?? row.chunk_id));
        }
    }
    return unique.size;
}

function collapseVectorHits(hits, rows, limit: number) {
    const collapsed = new Map();
    for (let i = 0; i < hits.length; i++) {
        const hit = hits[i];
        const row = rows.get(Number(hit.chunk_id));
        if (!row || row.kind === 'window') continue; // only possible for an unmigrated orphan window
        const id = row.chunk_id;
        const previous = collapsed.get(id);
        if (previous) {
            previous.source_chunk_ids.push(Number(hit.chunk_id));
            continue;
        }
        collapsed.set(id, {
            chunk_id: id,
            distance: Number(hit.distance),
            raw_rank: i + 1,
            source_chunk_id: Number(hit.chunk_id),
            source_chunk_ids: [Number(hit.chunk_id)],
        });
        if (collapsed.size >= limit) break;
    }
    return [...collapsed.values()];
}

function identifierTokens(query: string) {
    return new Set(
        String(query || '')
            .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
            .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
            .split(/[^\p{L}\p{N}]+/u)
            .map((token) => token.toLowerCase())
            .filter((token) => token.length >= 2),
    );
}

function boosts(query: string, row) {
    const q = String(query || '').trim().toLowerCase();
    const symbol = String(row.symbol_name || '').toLowerCase();
    const tokens = identifierTokens(query);
    const exactSymbol = symbol && q === symbol ? EXACT_SYMBOL_BOOST : 0;
    const symbolTokens = identifierTokens(row.symbol_name || '');
    const sharedSymbolTokens = exactSymbol ? 0 : [...symbolTokens].filter((token) => tokens.has(token)).length;
    const symbolToken = Math.min(MAX_SYMBOL_TOKEN_BOOST, sharedSymbolTokens * SYMBOL_TOKEN_BOOST);

    const queryPath = q.replace(/\\/g, '/');
    const path = String(row.path || '').toLowerCase().replace(/\\/g, '/');
    const basename = path.slice(path.lastIndexOf('/') + 1);
    const pathLike = queryPath.includes('/') || /\.[a-z0-9]{1,8}$/i.test(queryPath);
    let exactPath = 0;
    if (pathLike && (path === queryPath || path.endsWith(`/${queryPath}`) || basename === queryPath)) exactPath = EXACT_PATH_BOOST;
    else if (pathLike && queryPath.length > 2 && path.includes(queryPath)) exactPath = PARTIAL_PATH_BOOST;
    const asksForTests = [...tokens].some((token) => /^(?:tests?|specs?|fixture|mock)/.test(token) || /^(?:тест|провер)/u.test(token));
    const testPath = /(^|\/)(?:__tests__|tests?)(?:\/|\.|$)|\.(?:test|spec)\.[^/]+$/i.test(path);
    const pathPrior = testPath && !asksForTests ? -TEST_PATH_PENALTY : 0;
    const declarationPrior = row.symbol_name && row.kind !== 'file' ? DECLARATION_PRIOR : 0;
    return { exactSymbol, symbolToken, exactPath, pathPrior, declarationPrior };
}

function mergeBranches(query: string, vectorHits, ftsHits, exactIds, rows) {
    const merged = new Map();
    const ensure = (id) => {
        if (!merged.has(id)) {
            merged.set(id, {
                chunk_id: id,
                vectorRrf: 0,
                ftsRrf: 0,
                vectorRank: null,
                ftsRank: null,
                vectorDistance: null,
                sourceChunkId: null,
                sourceChunkIds: [],
            });
        }
        return merged.get(id);
    };
    vectorHits.forEach((hit, index) => {
        const item = ensure(hit.chunk_id);
        item.vectorRrf = 1 / (RRF_K + index + 1);
        item.vectorRank = index + 1;
        item.vectorDistance = hit.distance;
        item.sourceChunkId = hit.source_chunk_id;
        item.sourceChunkIds = hit.source_chunk_ids;
    });
    ftsHits.forEach((hit, index) => {
        const id = Number(hit.chunk_id);
        const item = ensure(id);
        item.ftsRrf = 1 / (RRF_K + index + 1);
        item.ftsRank = index + 1;
        item.bm25 = Number(hit.rank);
    });
    for (const id of exactIds) ensure(id);

    for (const item of merged.values()) {
        const row = rows.get(item.chunk_id);
        if (!row) {
            item.score = -Infinity;
            continue;
        }
        const boost = boosts(query, row);
        item.exactSymbol = boost.exactSymbol;
        item.symbolToken = boost.symbolToken;
        item.exactPath = boost.exactPath;
        item.pathPrior = boost.pathPrior;
        item.declarationPrior = boost.declarationPrior;
        item.vectorQuality = item.vectorDistance == null ? 0 : Math.max(0, 1 - item.vectorDistance) * VECTOR_QUALITY_WEIGHT;
        item.score = item.vectorRrf + item.ftsRrf + item.vectorQuality + item.exactSymbol + item.symbolToken + item.exactPath + item.pathPrior + item.declarationPrior;
    }
    return [...merged.values()].filter((item) => Number.isFinite(item.score)).sort((a, b) => b.score - a.score || a.chunk_id - b.chunk_id);
}

// Возвращает прежний result shape; explain добавляет только opt-in диагностическое поле.
export async function search(
    root: string,
    cfg: CodeIntelConfig,
    { query, k = DEFAULT_N, lang, dir, kind, kinds, files, explain = false, db: extDb }: {
    query?: string;
    k?: number;
    lang?: string;
    dir?: string;
    kind?: string;
    kinds?: string[];
    files?: string[];
    explain?: boolean;
    db?: ReturnType<typeof openIndexDb>;
} = {},
) {
    const db = extDb || openIndexDb(root, { embedDim: cfg.embedDim });
    try {
        if ((files !== undefined && files.length === 0) || (kinds !== undefined && kinds.length === 0)) {
            return { mode: 'bm25-only', count: 0, results: [] };
        }
        const requested = Math.max(1, Math.trunc(Number(k) || DEFAULT_N));
        const branchK = Math.min(500, Math.max(BRANCH_K, requested * 4));
        const kindScope = kinds?.length ? kinds : kind ? [kind] : undefined;
        const scope = { kinds: kindScope, lang, dir, files };
        const totalVectors = vectorCount(db);
        let rawVectorHits = [];
        let vectorOverfetchK = 0;
        let mode = 'bm25-only';
        let coverage = null;
        if (totalVectors > 0) {
            const embedder = await getEmbedder(cfg);
            coverage = embedder ? effectiveVectorCoverage(db, embedder.version, scope) : null;
            const currentVectors = coverage?.current || 0;
            if (embedder && currentVectors > 0) {
                try {
                    const [qvec] = await embedder.embed([query], 'query');
                    if (qvec && qvec.length === cfg.embedDim) {
                        let rawK = Math.min(MAX_VECTOR_OVERFETCH, branchK * WINDOW_OVERFETCH);
                        do {
                            rawVectorHits = knn(db, qvec, rawK, {
                                ...scope,
                                effectiveParents: true,
                                embedderVersion: embedder.version,
                            });
                            vectorOverfetchK = rawK;
                            if (uniqueEffectiveParents(db, rawVectorHits.map((hit) => hit.chunk_id)) >= branchK || rawVectorHits.length < rawK || rawK >= MAX_VECTOR_OVERFETCH) break;
                            rawK = Math.min(MAX_VECTOR_OVERFETCH, rawK * 2);
                        } while (true);
                        mode = coverage.pending > 0 ? 'hybrid-partial' : 'hybrid';
                    }
                } catch {
                    // Query embedding failure is an expected BM25 degradation path.
                }
            }
        }
        const ftsDiagnostics: { ok?: boolean; error?: string } = {};
        const ftsHits = ftsSearch(db, query, branchK, { ...scope, diagnostics: ftsDiagnostics });
        const exactIds = exactCandidateIds(db, query, scope, Math.max(requested, 20));
        const sourceIds = [...new Set([...rawVectorHits.map((hit) => Number(hit.chunk_id)), ...ftsHits.map((hit) => Number(hit.chunk_id)), ...exactIds])];
        const sourceRows = loadCandidateRows(db, sourceIds);
        const vectorHits = collapseVectorHits(rawVectorHits, sourceRows, branchK);

        // Parent rows can be absent from sourceRows when only a child window matched. Alias them
        // to the already loaded effective metadata so fusion and output stay batch-only.
        const rows = new Map(sourceRows);
        for (const row of sourceRows.values()) if (!rows.has(row.chunk_id)) rows.set(row.chunk_id, row);
        const merged = mergeBranches(query, vectorHits, ftsHits, exactIds, rows);
        const results = merged.slice(0, requested).map((item) => {
            const row = rows.get(item.chunk_id);
            const source = item.sourceChunkId ? sourceRows.get(item.sourceChunkId) : null;
            const result: { chunk_id: number; symbol: string | null; kind: string; breadcrumb: string; file: string; line: number; score: number; snippet: string; explain?: Record<string, unknown> } = {
                chunk_id: item.chunk_id,
                symbol: row.symbol_name,
                kind: row.kind,
                breadcrumb: row.breadcrumb,
                file: row.path,
                line: row.start_line,
                score: Number(item.score.toFixed(6)),
                snippet: (source?.source_kind === 'window' ? source.source_content : row.content).slice(0, 240),
            };
            if (explain) {
                result.explain = {
                    rrf: {
                        vector: Number(item.vectorRrf.toFixed(6)),
                        bm25: Number(item.ftsRrf.toFixed(6)),
                    },
                    boost: {
                        exact_symbol: item.exactSymbol,
                        symbol_tokens: item.symbolToken,
                        exact_path: item.exactPath,
                        vector_quality: Number(item.vectorQuality.toFixed(6)),
                        test_path: item.pathPrior,
                        declaration: item.declarationPrior,
                    },
                    rank: { vector: item.vectorRank, bm25: item.ftsRank },
                    vector_distance: item.vectorDistance,
                    matched_chunk_id: item.sourceChunkId,
                    matched_window_ids: item.sourceChunkIds.filter((id) => sourceRows.get(id)?.source_kind === 'window'),
                };
            }
            return result;
        });
        const response: { mode: string; count: number; results: typeof results; coverage?: typeof coverage; diagnostics?: { fts: string }; retrieval?: Record<string, unknown> } = { mode, count: results.length, results };
        if (mode === 'hybrid-partial') response.coverage = coverage;
        if (ftsDiagnostics.ok === false) response.diagnostics = { fts: ftsDiagnostics.error };
        if (explain) {
            response.retrieval = {
                branchK,
                vectorOverfetchK,
                vectorRawHits: rawVectorHits.length,
                vectorUniqueParents: uniqueEffectiveParents(db, rawVectorHits.map((hit) => hit.chunk_id)),
                ftsHits: ftsHits.length,
                coverage,
                fts: ftsDiagnostics,
            };
        }
        return response;
    } finally {
        if (!extDb) db.close();
    }
}
