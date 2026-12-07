// Косинусная сторона векторного слоя: декодирование vec0-блобов, нормализация, загрузка чанков.
// Общий код для семантических дубликатов (duplicates.mjs) и pre-write проверки (findExisting.mjs):
// оба считают ТОЧНЫЙ косинус по сохранённым эмбеддингам, не полагаясь на метрику расстояния vec0
// (она задействована лишь для ранга в гибридном RRF).

export function decodeEmbedding(blob, dim: number) {
    // node:sqlite отдаёт BLOB как Uint8Array; вектор vec0 — dim float32 little-endian.
    const u8 = blob instanceof Uint8Array ? blob : new Uint8Array(blob);
    if (u8.byteLength < dim * 4) return null;
    return new Float32Array(u8.buffer, u8.byteOffset, dim);
}

export function normalize(v) {
    let n = 0;
    for (let i = 0; i < v.length; i++) n += v[i] * v[i];
    n = Math.sqrt(n) || 1;
    const out = new Float32Array(v.length);
    for (let i = 0; i < v.length; i++) out[i] = v[i] / n;
    return out;
}

export function dot(a, b) {
    let s = 0;
    for (let i = 0; i < a.length; i++) s += a[i] * b[i];
    return s;
}

// Токенизация для лексической корроборации: дробим camelCase/snake_case, оставляем буквы/цифры ЛЮБОГО
// алфавита (\p{L} — кириллица тоже, в отличие от FTS-билдера), нижний регистр, токены длиной >1.
export function tokenize(s) {
    return new Set<string>(
        (s || '')
            .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
            .toLowerCase()
            .split(/[^\p{L}\p{N}_]+/u)
            .filter((t) => t.length > 1),
    );
}

// Коэффициент покрытия: какая доля токенов запроса присутствует у кандидата (|A∩B| / |A|).
export function overlapCoef(queryTokens, candTokens) {
    if (!queryTokens.size) return 0;
    let hit = 0;
    for (const t of queryTokens) if (candTokens.has(t)) hit++;
    return hit / queryTokens.size;
}

// Загрузить нормализованные векторы чанков с метаданными. Фильтры: kinds (виды чанков),
// minLen (мин. длина тела), dir (префикс пути). includeContent — добавить полное тело (для diff/анализа токенов).
// ids/symbols позволяют материализовать только уже отобранный KNN/FTS-пул вместо всего индекса.
// Возвращает [{id,symbol,kind,breadcrumb,file,line,endLine,len,snippet,vec,(content)}].
export function loadChunkVectors(db, dim: number, { ids, symbols, kinds, minLen = 0, dir, files, lang, includeContent = false, embedderVersion }: {
    ids?: number[];
    symbols?: string[];
    kinds?: string[];
    minLen?: number;
    dir?: string;
    files?: string[];
    lang?: string;
    includeContent?: boolean;
    embedderVersion?: string;
} = {}) {
    // Derived candidate scopes use [] to mean an empty set, never “filter omitted”. Without this
    // guard an empty KNN result silently materializes the entire vector index.
    if ((ids !== undefined && ids.length === 0) || (files !== undefined && files.length === 0) || (symbols !== undefined && symbols.length === 0) || (kinds !== undefined && kinds.length === 0)) return [];
    const filters = [];
    const params = [];
    if (ids?.length) {
        filters.push(`c.chunk_id IN (${ids.map(() => '?').join(',')})`);
        params.push(...ids.map((id) => BigInt(id)));
    }
    if (symbols?.length) {
        filters.push(`c.symbol_name IN (${symbols.map(() => '?').join(',')})`);
        params.push(...symbols);
    }
    if (kinds?.length) {
        filters.push(`c.kind IN (${kinds.map(() => '?').join(',')})`);
        params.push(...kinds);
    }
    if (minLen > 0) {
        filters.push('length(c.content) >= ?');
        params.push(minLen);
    }
    if (dir) {
        filters.push('instr(f.path, ?) = 1');
        params.push(dir);
    }
    if (lang) {
        filters.push('f.lang = ?');
        params.push(lang);
    }
    if (files?.length) {
        filters.push(`f.path IN (${files.map(() => '?').join(',')})`);
        params.push(...files);
    }
    if (embedderVersion) {
        filters.push('c.embedder_version = ?');
        params.push(embedderVersion);
    }
    const where = filters.length ? ` WHERE ${filters.join(' AND ')}` : '';
    const rows = db
        .prepare(
            `SELECT c.chunk_id, c.symbol_name, c.kind, c.breadcrumb, c.start_line, c.end_line, c.content, f.path, v.embedding
             FROM vec_chunks v JOIN chunks c ON c.chunk_id=v.chunk_id JOIN files f ON f.file_id=c.file_id${where}`,
        )
        .all(...params);
    const items = [];
    for (const r of rows) {
        const emb = decodeEmbedding(r.embedding, dim);
        if (!emb) continue;
        items.push({
            id: r.chunk_id,
            symbol: r.symbol_name,
            kind: r.kind,
            breadcrumb: r.breadcrumb,
            file: r.path,
            line: r.start_line,
            endLine: r.end_line,
            len: (r.content || '').length,
            snippet: (r.content || '').slice(0, 240),
            // Текст для лексической корроборации (имя + breadcrumb + начало тела); токенизируется по запросу лениво.
            text: `${r.symbol_name || ''} ${r.breadcrumb || ''} ${(r.content || '').slice(0, 800)}`,
            ...(includeContent ? { content: r.content || '' } : {}),
            vec: normalize(emb),
        });
    }
    return items;
}
