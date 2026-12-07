// BM25-сторона гибрида через FTS5 (§10.4). rowid = chunk_id.
// Запрос пользователя превращаем в OR-набор закавыченных токенов — это и устойчиво к синтаксису FTS5,
// и даёт лучшую полноту, чем неявный AND.
import { log } from '../core/log.mjs';

export { expandForFts } from '../core/ftsText.mjs';

// Produce the same lexical alternatives that expandForFts stores: the token emitted by
// unicode61 for the original identifier plus camel/acronym/snake/$ components.
export function ftsQueryTokens(query: string) {
    const tokens = [];
    const seen = new Set();
    const add = (token) => {
        const clean = String(token || '').trim();
        if (clean.length <= 1) return;
        const key = clean.toLocaleLowerCase();
        if (seen.has(key)) return;
        seen.add(key);
        tokens.push(clean);
    };
    for (const match of String(query || '').matchAll(/[\p{L}\p{N}_$]+/gu)) {
        const raw = match[0];
        // unicode61 treats '_' and '$' as separators, so these are the original-field tokens.
        for (const token of raw.split(/[_$]+/)) add(token);
        if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(raw)) continue;
        const expanded = raw
            .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
            .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
            .replace(/[_$]+/g, ' ');
        for (const token of expanded.split(/\s+/)) add(token);
    }
    return tokens;
}

export function toFtsQuery(query: string) {
    const toks = ftsQueryTokens(query);
    if (!toks.length) return null;
    return toks.map((t) => `"${t.replace(/"/g, '')}"`).join(' OR ');
}

// FTS5-поиск: вернуть [{chunk_id, rank}] топ-k (rank: меньше = релевантнее, bm25).
// Scope входит в SQL до LIMIT, поэтому узкий поиск не теряет кандидатов из-за глобального top-k.
export function ftsSearch(db, query: string, k: number, { kinds, dir, files, lang, diagnostics, strict = false }: { kinds?: string[]; dir?: string; files?: string[]; lang?: string; diagnostics?: any; strict?: boolean } = {}) {
    const q = toFtsQuery(query);
    if (!q) {
        if (diagnostics) Object.assign(diagnostics, { ok: true, skipped: 'empty-query', query: null, error: null });
        return [];
    }
    if ((kinds !== undefined && kinds.length === 0) || (files !== undefined && files.length === 0)) {
        if (diagnostics) Object.assign(diagnostics, { ok: true, skipped: 'empty-scope', query: q, error: null });
        return [];
    }
    const filters = [];
    const params = [q];
    if (kinds?.length) {
        filters.push(`c.kind IN (${kinds.map(() => '?').join(',')})`);
        params.push(...kinds);
    }
    if (dir) {
        filters.push('instr(f.path, ?) = 1');
        params.push(dir);
    }
    if (files?.length) {
        filters.push(`f.path IN (${files.map(() => '?').join(',')})`);
        params.push(...files);
    }
    if (lang) {
        filters.push('f.lang = ?');
        params.push(lang);
    }
    const scope = filters.length ? ` AND ${filters.join(' AND ')}` : '';
    try {
        const rows = db
            .prepare(
                `SELECT fts_chunks.rowid AS chunk_id, bm25(fts_chunks, 8.0, 3.0, 1.0) AS rank
                 FROM fts_chunks
                 JOIN chunks c ON c.chunk_id=fts_chunks.rowid
                 JOIN files f ON f.file_id=c.file_id
                 WHERE fts_chunks MATCH ?${scope}
                 ORDER BY rank LIMIT ?`,
            )
            .all(...params, k);
        if (diagnostics) Object.assign(diagnostics, { ok: true, query: q, error: null });
        return rows;
    } catch (error) {
        const detail = { code: 'fts-query-error', name: error?.name || 'Error', message: error?.message || String(error) };
        if (diagnostics) Object.assign(diagnostics, { ok: false, query: q, error: detail });
        log.warn('FTS query failed', detail);
        if (strict) {
            const wrapped = new Error(`FTS query failed: ${detail.message}`, { cause: error });
            Object.assign(wrapped, { code: 'CODEINTEL_FTS_QUERY_ERROR' });
            throw wrapped;
        }
        return [];
    }
}

export function ftsCount(db) {
    return db.prepare('SELECT COUNT(*) c FROM fts_chunks').get().c;
}
