import { checkedDimension, vectorSchemaSql } from '../core/schema.mjs';
import type { CodeIntelConfig } from '../core/config.mjs';
// Конвейер чанков (M2): синхронная запись чанков в reindex-транзакцию + асинхронный эмбеддинг.
// Двухуровневый skip §9.1: неизменный chunk_hash → чанк (и его вектор) переиспользуется без re-embed.
import { getMeta, openIndexDb, setMeta } from '../core/db.mjs';
import { chunkFile, chunkFileIter, embedText } from '../index/chunker.mjs';
import { activeEmbedderVersion, getEmbedder } from '../embed/embedder.mjs';
import { upsertVector, deleteVector, vectorIdSet } from './vector.mjs';
import { expandForFts } from '../core/ftsText.mjs';
import { CodeIntelError, ErrorCode, log } from '../core/log.mjs';
import { rootWriteResource, withResources } from '../coordinator/resourceLease.mjs';
import { hashParts } from '../core/hash.mjs';

// Синхронный хук reindex: reconcile чанков файла по chunk_hash. Эмбеддинг здесь НЕ делается (async позже).
// cfg.subChunk (если задан) включает суб-чанковые окна для крупных тел.
export function buildChunkWriter(cfg: CodeIntelConfig) {
    return ({ db, fileId, rel, raw, parsed }) => {
        // Parse failure is a destructive freshness event: stale code must not remain searchable.
        // indexer передаёт parsed:null после очистки symbols/deps — здесь purge проходит тем же reconcile.
        const generic = parsed?.family === 'generic';
        // Generic chunks are already bounded and have no parent windows, so keep them lazy:
        // a multi-GB text/data file must not materialize a second full-file chunks array.
        const newChunks = parsed
            ? generic
                ? chunkFileIter(rel, raw, parsed, { subChunk: cfg?.subChunk })
                : chunkFile(rel, raw, parsed, { subChunk: cfg?.subChunk })
            : [];
        const existing = db
            .prepare(
                generic
                    ? 'SELECT chunk_id,chunk_hash,kind FROM chunks WHERE file_id=?'
                    : 'SELECT chunk_id,chunk_hash,kind,symbol_name,breadcrumb,start_line,end_line,content FROM chunks WHERE file_id=?',
            )
            .all(fileId);
        const oldByHash = new Map();
        const legacyWindowsByMetadata = new Map();
        const windowMetadataKey = (c) => hashParts([
            'window-metadata',
            c.symbol_name || '',
            c.breadcrumb || '',
            c.start_line ?? '',
            c.end_line ?? '',
            c.content || '',
        ]);
        for (const r of existing) {
            if (!oldByHash.has(r.chunk_hash)) oldByHash.set(r.chunk_hash, []);
            oldByHash.get(r.chunk_hash).push(r.chunk_id);
            if (!generic && r.kind === 'window') {
                const key = windowMetadataKey(r);
                if (!legacyWindowsByMetadata.has(key)) legacyWindowsByMetadata.set(key, []);
                legacyWindowsByMetadata.get(key).push(r);
            }
        }
        const insChunk = db.prepare(
            `INSERT INTO chunks(
               file_id,kind,symbol_name,breadcrumb,start_line,end_line,content,chunk_hash,embedder_version,parent_chunk_id
             ) VALUES(?,?,?,?,?,?,?,?,NULL,?)`,
        );
        const insFts = db.prepare('INSERT INTO fts_chunks(rowid,symbol_name,breadcrumb,content) VALUES(?,?,?,?)');
        const hasFts = db.prepare('SELECT 1 FROM fts_chunks WHERE rowid=?');
        const updReuse = db.prepare('UPDATE chunks SET start_line=?, end_line=?, parent_chunk_id=? WHERE chunk_id=?');
        const updWindowRekey = db.prepare(
            'UPDATE chunks SET symbol_name=?,breadcrumb=?,start_line=?,end_line=?,content=?,chunk_hash=?,parent_chunk_id=? WHERE chunk_id=?',
        );
        const delChunk = db.prepare('DELETE FROM chunks WHERE chunk_id=?');
        const delFts = db.prepare('DELETE FROM fts_chunks WHERE rowid=?');

        const parentIds = new Map();
        const reusedIds = new Set();
        // Both exact-hash reuse and the one-time legacy metadata fallback draw from
        // overlapping views of the same old rows. Claim through one gate so a row
        // consumed by one branch can never be assigned to another occurrence later.
        const claimNext = (candidates, idOf = (value) => value) => {
            while (candidates?.length) {
                const value = candidates.shift();
                const id = Number(idOf(value));
                if (reusedIds.has(id)) continue;
                reusedIds.add(id);
                return { id, value };
            }
            return null;
        };
        const persist = (c, parentId = null) => {
            const reuse = claimNext(oldByHash.get(c.chunk_hash));
            let id;
            if (reuse) {
                id = reuse.id;
                // Строки и parent могли сдвинуться при неизменном теле — вектор переиспользуем.
                updReuse.run(c.start_line, c.end_line, parentId, id);
                if (c.kind === 'window') delFts.run(id);
                else if (!hasFts.get(id)) insFts.run(id, expandForFts(c.symbol_name || ''), expandForFts(c.breadcrumb || ''), expandForFts(c.content));
            } else if (c.kind === 'window') {
                // One-time hash-format migration: old windows did not include semantic breadcrumb
                // in chunk_hash. If the full embedding payload is byte-identical, re-key in place
                // and keep its vector; changed trails intentionally miss this key and re-embed.
                const candidates = legacyWindowsByMetadata.get(windowMetadataKey(c)) || [];
                const legacy = claimNext(candidates, (candidate) => candidate.chunk_id);
                if (legacy) {
                    id = legacy.id;
                    updWindowRekey.run(c.symbol_name, c.breadcrumb, c.start_line, c.end_line, c.content, c.chunk_hash, parentId, id);
                    delFts.run(id);
                }
            }
            if (id == null) {
                const r = insChunk.run(
                    fileId,
                    c.kind,
                    c.symbol_name,
                    c.breadcrumb,
                    c.start_line,
                    c.end_line,
                    c.content,
                    c.chunk_hash,
                    parentId,
                );
                id = Number(r.lastInsertRowid);
                // Окна — только в vec: FTS ранжирует и показывает родительский чанк.
                if (c.kind !== 'window') {
                    insFts.run(id, expandForFts(c.symbol_name || ''), expandForFts(c.breadcrumb || ''), expandForFts(c.content));
                }
            }
            return id;
        };

        if (generic) {
            for (const c of newChunks) persist(c);
        } else {
            // Родители должны получить id раньше окон; порядок chunkFile остаётся публично совместимым.
            let parentOrdinal = 0;
            for (const c of newChunks) {
                if (c.kind === 'window') continue;
                const id = persist(c);
                parentIds.set(parentOrdinal++, id);
            }
            for (const c of newChunks) {
                if (c.kind !== 'window') continue;
                const parentId = parentIds.get(c.parent_ordinal);
                if (parentId == null) throw new Error(`window без parent occurrence: ${rel}:${c.symbol_name || c.start_line}`);
                persist(c, parentId);
            }
        }
        // Осиротевшие старые чанки (хеш исчез) → удалить чанк/fts/вектор.
        for (const ids of oldByHash.values()) {
            for (const id of ids) {
                if (reusedIds.has(Number(id))) continue;
                delFts.run(id);
                deleteVector(db, id);
                delChunk.run(id);
            }
        }
    };
}

// Очистка осиротевших vec/fts строк после CASCADE-удаления файлов (vec/fts не связаны FK).
export function sweepOrphans(db) {
    const delFts = db.prepare('DELETE FROM fts_chunks WHERE rowid=?');
    const liveChunkIds = new Set(db.prepare('SELECT chunk_id FROM chunks').all().map((row) => Number(row.chunk_id)));
    const vecOrphans = [...vectorIdSet(db)].filter((id) => !liveChunkIds.has(id));
    const ftsOrphans = db
        .prepare('SELECT x.rowid AS chunk_id FROM fts_chunks x LEFT JOIN chunks c ON c.chunk_id=x.rowid WHERE c.chunk_id IS NULL')
        .all();
    const ownsTransaction = !db.isTransaction;
    if (ownsTransaction) db.exec('BEGIN');
    try {
        for (const id of vecOrphans) deleteVector(db, id);
        for (const row of ftsOrphans) delFts.run(row.chunk_id);
        if (ownsTransaction) db.exec('COMMIT');
    } catch (e) {
        if (ownsTransaction) db.exec('ROLLBACK');
        throw e;
    }
    return vecOrphans.length + ftsOrphans.length;
}

function embeddingState(db, active) {
    const vectors = vectorIdSet(db);
    let current = 0;
    let pending = 0;
    for (const row of db.prepare('SELECT chunk_id, embedder_version FROM chunks').iterate()) {
        if (row.embedder_version === active && vectors.has(Number(row.chunk_id))) current++;
        else pending++;
    }
    return { current, pending, vectors };
}

function loadPendingChunkIds(db, active, limit: number) {
    // The version tag is written only after vec insertion, so all stale-tag rows are
    // pending without touching vec0.  A second cheap id snapshot catches exceptional
    // corruption where a current tag survived but the vector row did not.
    const bounded = Number.isInteger(limit) && limit > 0;
    const cursor = Number(getMeta(db, 'embed_pending_cursor'));
    if (Number.isSafeInteger(cursor) && cursor > 0) {
        const ids = [], vectors = vectorIdSet(db);
        for (const comparison of ['>', '<=']) {
            const rows = db.prepare(`SELECT chunk_id, embedder_version FROM chunks WHERE chunk_id ${comparison} ? ORDER BY chunk_id`);
            for (const row of rows.iterate(cursor)) {
                if (row.embedder_version === active && vectors.has(Number(row.chunk_id))) continue;
                ids.push(Number(row.chunk_id));
                if (bounded && ids.length === limit) return ids;
            }
        }
        return ids;
    }
    const ids = bounded
        ? db
            .prepare(
                `SELECT chunk_id
                 FROM chunks WHERE embedder_version IS NULL OR embedder_version<>?
                 ORDER BY chunk_id LIMIT ?`,
            )
            .all(active, limit)
            .map((row) => Number(row.chunk_id))
        : db
            .prepare(
                `SELECT chunk_id
                 FROM chunks WHERE embedder_version IS NULL OR embedder_version<>?
                 ORDER BY chunk_id`,
            )
            .all(active)
            .map((row) => Number(row.chunk_id));
    const remaining = bounded ? limit - ids.length : Number.POSITIVE_INFINITY;
    if (remaining <= 0) return ids;

    const vectors = vectorIdSet(db);
    const missingCurrent = [];
    for (const row of db.prepare('SELECT chunk_id FROM chunks WHERE embedder_version=? ORDER BY chunk_id').iterate(active)) {
        const id = Number(row.chunk_id);
        if (vectors.has(id)) continue;
        // This branch only scans active-version rows; `ids` above contains stale-version rows,
        // so the sets are disjoint without an O(n) membership check per id.
        missingCurrent.push(id);
        if (missingCurrent.length >= remaining) break;
    }
    ids.push(...missingCurrent);
    return ids;
}

function loadChunkBatch(db, ids) {
    if (!ids.length) return [];
    const rows = db
        .prepare(
            `SELECT chunk_id, chunk_hash, symbol_name, breadcrumb, content
             FROM chunks WHERE chunk_id IN (${ids.map(() => '?').join(',')})`,
        )
        .all(...ids);
    const byId = new Map(rows.map((row) => [Number(row.chunk_id), row]));
    return ids.map((id) => byId.get(Number(id))).filter(Boolean);
}

// Асинхронный эмбеддинг pending-чанков (embedder_version NULL или != активной — ленивый re-embed §10.3).
export async function embedPending(root: string, cfg: CodeIntelConfig, options: Record<string, any> = {}) {
    const budget = embeddingSignal(cfg, options);
    checkEmbeddingDeadline(budget);
    const run = () => embedPendingUnlocked(root, cfg, options, budget);
    if (options.lease === false) return run();
    return withResources(['ollama-background', rootWriteResource(root)], run, { signal: budget });
}

const EMBED_BATCH = 48;
const deadlines = new WeakMap();

function embeddingSignal(cfg: CodeIntelConfig, { signal, deadline }: { signal?: AbortSignal; deadline?: number } = {}) {
    const budget = cfg.embeddingBudgetMs ?? 30 * 60 * 1000;
    if (!Number.isSafeInteger(budget) || budget <= 0 || budget > 2_147_483_647) {
        throw new CodeIntelError(ErrorCode.BAD_ARGS, 'embeddingBudgetMs должен быть положительным целым числом миллисекунд');
    }
    const time = Math.min(budget, deadline == null ? budget : deadline - Date.now());
    const deadlineSignal = time <= 0 ? AbortSignal.abort(new Error('embedding deadline')) : AbortSignal.timeout(time);
    const combined = signal ? AbortSignal.any([signal, deadlineSignal]) : deadlineSignal;
    deadlines.set(combined, performance.now() + time);
    return combined;
}

const timeExpired = signal => signal.aborted || performance.now() >= deadlines.get(signal);

function checkEmbeddingDeadline(signal) {
    signal.throwIfAborted();
    if (timeExpired(signal)) throw new CodeIntelError(ErrorCode.EMBEDDER_UNAVAILABLE, 'бюджет времени эмбеддинга истёк');
}

async function documentVectors(embedder, texts, signal) {
    checkEmbeddingDeadline(signal);
    const vectors = await embedder.embed(texts, 'document', { signal });
    checkEmbeddingDeadline(signal);
    if (!Array.isArray(vectors) || vectors.length !== texts.length
        || !vectors.every(vec => vec instanceof Float32Array && vec.length === embedder.dim && vec.every(Number.isFinite))) {
        throw new CodeIntelError(ErrorCode.EMBEDDER_UNAVAILABLE, 'эмбеддер вернул неполный или некорректный батч');
    }
    return vectors;
}

async function pendingVectors(embedder, texts, signal, isolation) {
    try {
        return await documentVectors(embedder, texts, signal);
    } catch (error) {
        if (error.code !== ErrorCode.EMBED_INPUT) throw error;
    }
    const vectors = Array(texts.length).fill(null);
    for (let i = 0; i < texts.length && isolation.remaining > 0; i++) {
        isolation.remaining--;
        try {
            [vectors[i]] = await documentVectors(embedder, [texts[i].slice(0, 3000)], signal);
        } catch (error) {
            if (error.code !== ErrorCode.EMBED_INPUT) throw error;
        }
    }
    return vectors;
}

async function embedPendingUnlocked(root: string, cfg: CodeIntelConfig, { limit, db: extDb, onProgress }: { limit?: number; db?: ReturnType<typeof openIndexDb>; onProgress?: (data: any) => void }, budget) {
    checkEmbeddingDeadline(budget);
    const db = extDb || openIndexDb(root, { embedDim: cfg.embedDim });
    try {
        db.exec('SAVEPOINT pending_orphans');
        let orphans;
        try {
            checkEmbeddingDeadline(budget);
            orphans = sweepOrphans(db);
            checkEmbeddingDeadline(budget);
            db.exec('RELEASE pending_orphans');
        } catch (error) {
            db.exec('ROLLBACK TO pending_orphans; RELEASE pending_orphans');
            throw error;
        }
        let embedder;
        try {
            embedder = await getEmbedder(cfg, { signal: budget });
        } catch (error) {
            if (!timeExpired(budget)) throw error;
        }
        if (!embedder) {
            const { current, pending } = embeddingState(db, activeEmbedderVersion(cfg));
            return { mode: 'bm25-only', embedder: null, embedded: 0, attempted: 0, failed: 0, unattempted: pending,
                current, pending, orphans, stopped: timeExpired(budget) ? 'deadline-or-cancelled' : 'embedder-unavailable' };
        }
        const active = embedder.version;
        const pendingIds = loadPendingChunkIds(db, active, limit);
        onProgress?.({ completed: 0, total: pendingIds.length, activeVersion: active });
        const isolation = { remaining: EMBED_BATCH };
        const prep = (c) => embedText(c).slice(0, cfg.embedCharCap || 6000);
        const setVer = db.prepare('UPDATE chunks SET embedder_version=? WHERE chunk_id=? AND chunk_hash=?');
        let done = 0;
        let attempted = 0;
        let deferred = false;
        let stopped;
        for (let i = 0; i < pendingIds.length; i += EMBED_BATCH) {
            if (timeExpired(budget)) { stopped = 'deadline-or-cancelled'; break; }
            const batch = loadChunkBatch(db, pendingIds.slice(i, i + EMBED_BATCH));
            if (!batch.length) continue;
            let vectors;
            attempted += batch.length;
            try {
                vectors = await pendingVectors(embedder, batch.map(prep), budget, isolation);
            } catch (e) {
                stopped = timeExpired(budget) ? 'deadline-or-cancelled' : 'embedder-failed';
                log.warn('фоновый проход эмбеддинга остановлен', stopped);
                break;
            }
            db.exec('BEGIN');
            let written = 0;
            try {
                for (let j = 0; j < batch.length; j++) {
                    const vec = vectors[j];
                    if (!vec || vec.length !== cfg.embedDim) continue;
                    if (!setVer.run(active, batch[j].chunk_id, batch[j].chunk_hash).changes) continue;
                    upsertVector(db, batch[j].chunk_id, vec);
                    written++;
                }
                // Rotate the next pass past the first partly rejected batch, including for limit: 1.
                if (!deferred && written < batch.length) {
                    setMeta(db, 'embed_pending_cursor', String(batch.at(-1).chunk_id));
                    deferred = true;
                }
                checkEmbeddingDeadline(budget);
                db.exec('COMMIT');
                done += written;
            } catch (e) {
                db.exec('ROLLBACK');
                if (timeExpired(budget)) { stopped = 'deadline-or-cancelled'; break; }
                throw e;
            }
            onProgress?.({ completed: attempted, total: pendingIds.length, embedded: done, activeVersion: active });
        }
        const { pending, current } = embeddingState(db, active);
        if (timeExpired(budget)) stopped = 'deadline-or-cancelled';
        else if (pending === 0) {
            setMeta(db, 'embedder_version', active);
            if (getMeta(db, 'embed_pending_cursor')) db.prepare('DELETE FROM meta WHERE key=?').run('embed_pending_cursor');
        }
        return {
            mode: current === 0 ? 'bm25-only' : pending ? 'hybrid-partial' : 'hybrid',
            embedder: embedder.name,
            embedded: done,
            attempted,
            failed: attempted - done,
            unattempted: pendingIds.length - attempted,
            ...(stopped ? { stopped } : {}),
            pending,
            current,
            orphans,
        };
    } finally {
        if (!extDb) db.close();
    }
}

// embed_rebuild: пересоздать vec_chunks под текущую размерность и пере-эмбеддить всё (§10.3, смена модели).
export async function embedRebuild(root: string, cfg: CodeIntelConfig, options: Record<string, any> = {}) {
    checkedDimension(cfg.embedDim);
    const signal = embeddingSignal(cfg, options);
    checkEmbeddingDeadline(signal);
    const run = () => embedRebuildUnlocked(root, cfg, options, signal);
    if (options.lease === false) return run();
    return withResources(['ollama-background', rootWriteResource(root)], run, { signal });
}

async function embedRebuildUnlocked(root: string, cfg: CodeIntelConfig, options, signal) {
    checkEmbeddingDeadline(signal);
    const provider = await getEmbedder(cfg, { signal });
    if (!provider) throw new CodeIntelError(ErrorCode.EMBEDDER_UNAVAILABLE, 'эмбеддер недоступен для пересборки векторов');
    if (!Number.isSafeInteger(cfg.embedDim) || cfg.embedDim <= 0 || provider.dim !== cfg.embedDim) {
        throw new CodeIntelError(ErrorCode.BAD_ARGS, 'некорректная размерность векторного индекса');
    }
    const db = openIndexDb(root, { embedDim: cfg.embedDim });
    try {
        const ids = db.prepare('SELECT chunk_id FROM chunks ORDER BY chunk_id').all().map(row => row.chunk_id);
        db.exec('CREATE TEMP TABLE staged_embeddings(chunk_id INTEGER PRIMARY KEY, chunk_hash TEXT NOT NULL, embedding BLOB NOT NULL)');
        const stage = db.prepare('INSERT INTO staged_embeddings(chunk_id,chunk_hash,embedding) VALUES(?,?,?)');
        if (!ids.length) await documentVectors(provider, ['CodeIntel embedding space check'], signal);
        for (let i = 0; i < ids.length; i += EMBED_BATCH) {
            const keys = ids.slice(i, i + EMBED_BATCH);
            const batch = loadChunkBatch(db, keys);
            if (batch.length !== keys.length) throw new CodeIntelError(ErrorCode.DB, 'чанки изменились во время пересборки векторов');
            const vectors = await documentVectors(provider, batch.map(c => embedText(c).slice(0, cfg.embedCharCap || 6000)), signal);
            for (let j = 0; j < batch.length; j++) {
                const { buffer, byteOffset, byteLength } = vectors[j];
                stage.run(batch[j].chunk_id, batch[j].chunk_hash, new Uint8Array(buffer, byteOffset, byteLength));
            }
            options.onProgress?.({ completed: i + batch.length, total: ids.length, embedded: i + batch.length, activeVersion: provider.version });
        }
        checkEmbeddingDeadline(signal);
        let orphans;
        db.exec('BEGIN IMMEDIATE');
        try {
            const count = db.prepare('SELECT COUNT(*) AS n FROM chunks').get().n;
            const matched = db.prepare('SELECT COUNT(*) AS n FROM staged_embeddings s JOIN chunks c USING(chunk_id, chunk_hash)').get().n;
            if (matched !== ids.length || count !== ids.length) {
                throw new CodeIntelError(ErrorCode.DB, 'чанки изменились во время пересборки векторов');
            }
            orphans = sweepOrphans(db);
            db.exec('DROP TABLE IF EXISTS vec_chunks');
            db.exec(vectorSchemaSql(cfg.embedDim));
            db.exec('INSERT INTO vec_chunks(chunk_id,embedding) SELECT chunk_id,embedding FROM staged_embeddings');
            if (db.prepare('SELECT COUNT(*) AS n FROM vec_chunks').get().n !== count) {
                throw new CodeIntelError(ErrorCode.DB, 'неполное поколение векторов');
            }
            db.prepare('UPDATE chunks SET embedder_version=?').run(provider.version);
            setMeta(db, 'embed_dim', cfg.embedDim);
            setMeta(db, 'embedder_version', provider.version);
            checkEmbeddingDeadline(signal);
            db.exec('COMMIT');
        } catch (error) {
            db.exec('ROLLBACK');
            throw error;
        }
        return { ok: true, mode: ids.length ? 'hybrid' : 'bm25-only', embedder: provider.name,
            embedded: ids.length, attempted: ids.length, pending: 0, current: ids.length, failed: 0, orphans };
    } finally {
        db.close();
    }
}
