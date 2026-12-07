// Векторная сторона гибрида: KNN через sqlite-vec (brute-force, cosine, §10.4).
// Эмбеддинг хранится как BLOB float32 little-endian (нативный формат vec0).

export function toVecBlob(f32) {
    return Buffer.from(f32.buffer, f32.byteOffset, f32.byteLength);
}

// KNN: вернуть [{chunk_id, distance}] топ-k ближайших векторов.
// Предикат chunk_id IN передаётся внутрь vec0: так фильтры применяются ДО top-k, а вызывающему коду
// не приходится выгружать и сравнивать весь индекс в JavaScript.
export function knn(db, queryF32, k: number, { kinds, minLen = 0, dir, files, lang, effectiveParents = false, embedderVersion }: {
    kinds?: string[];
    minLen?: number;
    dir?: string;
    files?: string[];
    lang?: string;
    effectiveParents?: boolean;
    embedderVersion?: string;
} = {}) {
    if (!Number.isFinite(Number(k)) || Number(k) <= 0) return [];
    if ((kinds !== undefined && kinds.length === 0) || (files !== undefined && files.length === 0)) return [];
    const blob = toVecBlob(queryF32);
    const filters = [];
    const params: import("node:sqlite").SQLInputValue[] = [blob, BigInt(Math.trunc(Number(k)))];
    const kindExpr = effectiveParents ? 'COALESCE(p.kind, c.kind)' : 'c.kind';
    if (effectiveParents) filters.push("(c.kind <> 'window' OR c.parent_chunk_id IS NOT NULL)");
    if (embedderVersion) {
        filters.push('c.embedder_version = ?');
        params.push(embedderVersion);
    }
    if (kinds?.length) {
        filters.push(`${kindExpr} IN (${kinds.map(() => '?').join(',')})`);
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

    const scope = filters.length
        ? ` AND chunk_id IN (
              SELECT c.chunk_id FROM chunks c
              LEFT JOIN chunks p ON p.chunk_id=c.parent_chunk_id
              JOIN files f ON f.file_id=COALESCE(p.file_id, c.file_id)
              WHERE ${filters.join(' AND ')}
          )`
        : '';
    return db
        .prepare(`SELECT chunk_id, distance FROM vec_chunks WHERE embedding MATCH ? AND k = ?${scope} ORDER BY distance`)
        .all(...params)
        .map((r) => ({ chunk_id: Number(r.chunk_id), distance: r.distance }));
}

// Вставка/удаление вектора с BigInt-PK (требование vec0).
export function upsertVector(db, chunkId: number, f32) {
    db.prepare('DELETE FROM vec_chunks WHERE chunk_id=?').run(BigInt(chunkId));
    db.prepare('INSERT INTO vec_chunks(chunk_id, embedding) VALUES(?, ?)').run(BigInt(chunkId), toVecBlob(f32));
}

export function deleteVector(db, chunkId: number) {
    db.prepare('DELETE FROM vec_chunks WHERE chunk_id=?').run(BigInt(chunkId));
}

// sqlite-vec is excellent at KNN, but joins/aggregates against vec0 can be orders of
// magnitude slower than reading its integer primary keys.  Keep integrity checks exact
// by comparing two small ordinary snapshots in JS instead of joining the virtual table.
export function vectorIdSet(db) {
    return new Set<number>(db.prepare('SELECT chunk_id FROM vec_chunks').all().map((row) => Number(row.chunk_id)));
}

export function vectorInventory(db, { embedderVersion }: { embedderVersion?: string } = {}) {
    const vectors = vectorIdSet(db);
    const chunks = db.prepare('SELECT chunk_id, embedder_version FROM chunks').all();
    const chunkIds = new Set();
    let current = 0;
    let pending = 0;
    let missing = 0;
    let versionMismatch = 0;
    for (const row of chunks) {
        const id = Number(row.chunk_id);
        chunkIds.add(id);
        const hasVector = vectors.has(id);
        const versionCurrent = !embedderVersion || row.embedder_version === embedderVersion;
        if (hasVector && versionCurrent) current++;
        else if (embedderVersion) pending++;
        if (!hasVector) missing++;
        else if (embedderVersion && !versionCurrent) versionMismatch++;
    }
    let orphan = 0;
    for (const id of vectors) if (!chunkIds.has(id)) orphan++;
    return {
        chunks: chunks.length,
        embeddings: vectors.size,
        current: embedderVersion ? current : vectors.size - orphan,
        pending: embedderVersion ? pending : missing,
        missing,
        versionMismatch,
        orphan,
    };
}

export function vectorCount(db, { embedderVersion }: { embedderVersion?: string } = {}) {
    if (!embedderVersion) return db.prepare('SELECT COUNT(*) c FROM vec_chunks').get().c;
    return vectorInventory(db, { embedderVersion }).current;
}

// Покрытие активной версией в пределах того же scope, который использует semantic consumer.
// Нужна не только для статуса: negative verdict при pending vectors обязан быть inconclusive.
export function countCurrentVectors(db, rows, version: string, scoped: boolean) {
    const ids = scoped ? null : vectorIdSet(db);
    const lookup = scoped ? db.prepare('SELECT 1 FROM vec_chunks WHERE chunk_id=?') : null;
    let current = 0;
    for (const row of rows) {
        if (row.embedder_version !== version) continue;
        if (lookup ? lookup.get(BigInt(row.chunk_id)) : ids.has(Number(row.chunk_id))) current++;
    }
    return current;
}

export function vectorCoverage(db, { embedderVersion, kinds, minLen = 0, dir, files, symbols, lang }: {
    embedderVersion?: string;
    kinds?: string[];
    minLen?: number;
    dir?: string;
    files?: string[];
    symbols?: string[];
    lang?: string;
} = {}) {
    if (!embedderVersion) return { eligible: 0, current: 0, pending: 0, ratio: 0, complete: false };
    if ([files, kinds, symbols].some(filter => Array.isArray(filter) && filter.length === 0)) return { eligible: 0, current: 0, pending: 0, ratio: 1, complete: true };
    const filters = [];
    const params = [];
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
    if (symbols?.length) {
        filters.push(`c.symbol_name IN (${symbols.map(() => '?').join(',')})`);
        params.push(...symbols);
    }
    const where = filters.length ? ` WHERE ${filters.join(' AND ')}` : '';
    const rows = db
        .prepare(`SELECT c.chunk_id, c.embedder_version FROM chunks c JOIN files f ON f.file_id=c.file_id${where}`)
        .all(...params);
    const eligible = rows.length;
    const current = countCurrentVectors(db, rows, embedderVersion, filters.length > 0);
    const pending = Math.max(0, eligible - current);
    return { eligible, current, pending, ratio: eligible ? +(current / eligible).toFixed(4) : 1, complete: pending === 0 };
}
