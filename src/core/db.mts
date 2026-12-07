// Открытие SQLite через node:sqlite, загрузка sqlite-vec, применение схемы.
import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import * as sqliteVec from 'sqlite-vec';
import { catalogSchemaSql, indexSchemaSql, vectorSchemaSql, SCHEMA_VERSION } from './schema.mjs';
import { expandForFts } from './ftsText.mjs';
import { catalogDbPath, indexDbPath, indexLocation, projectDir, withProjectState } from './paths.mjs';
import { CodeIntelError, ErrorCode, log } from './log.mjs';

let vecPathCache = null;

function ensureDir(file) {
    const d = dirname(file);
    if (!existsSync(d)) mkdirSync(d, { recursive: true });
}

// Открыть БД с загруженным расширением vec0. readonly — для CRG/кросс-ATTACH read-only.
export function openDb(path: string, { create = false, readonly = false, vec = true, validate, journal = true }: { create?: boolean; readonly?: boolean; vec?: boolean; validate?: (db: DatabaseSync) => void; journal?: boolean } = {}) {
    if (!readonly && create) ensureDir(path);
    if (readonly && !existsSync(path)) throw new CodeIntelError(ErrorCode.DB, `БД не найдена: ${path}`);
    let db: DatabaseSync;
    try {
        db = new DatabaseSync(path, { allowExtension: vec, readOnly: readonly, open: true });
    } catch (e) {
        throw new CodeIntelError(ErrorCode.DB, `не удалось открыть ${path}: ${e.message}`);
    }
    try {
        db.exec('PRAGMA busy_timeout = 5000');
        if (vec) {
            db.enableLoadExtension(true);
            vecPathCache ??= sqliteVec.getLoadablePath();
            db.loadExtension(vecPathCache);
            db.enableLoadExtension(false);
        }
        validate?.(db);
        if (!readonly) {
            // journal_mode меняет persistent-флаг файла и требует exclusive lock. Не выполнять
            // write-PRAGMA на каждом новом connection, если БД уже в WAL.
            if (journal) {
                const mode = String(db.prepare('PRAGMA journal_mode').get()?.journal_mode || '').toLowerCase();
                if (mode !== 'wal') db.exec('PRAGMA journal_mode = WAL');
            }
            db.exec('PRAGMA foreign_keys = ON');
            db.exec('PRAGMA synchronous = NORMAL');
        }
    } catch (e) {
        try { db.close(); } catch { /* best effort */ }
        if (e instanceof CodeIntelError) throw e;
        const code = vec && /extension|sqlite-vec|vec0/i.test(e.message) ? ErrorCode.VEC_UNAVAILABLE : ErrorCode.DB;
        throw new CodeIntelError(code, `не удалось настроить ${path}: ${e.message}`);
    }
    return db;
}

export function getMeta(db: DatabaseSync, key: string): string | null {
    const r = db.prepare('SELECT value FROM meta WHERE key = ?').get(key);
    return r?.value == null ? null : String(r.value);
}

export function setMeta(db: DatabaseSync, key: string, value: unknown) {
    db.prepare('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, String(value));
}

const REQUIRED_INDEX_COLUMNS = {
    meta: ['key', 'value'],
    files: ['file_id', 'path', 'sha256', 'lang', 'size_bytes', 'mtime_ms', 'indexed_at'],
    chunks: ['chunk_id', 'file_id', 'kind', 'symbol_name', 'breadcrumb', 'start_line', 'end_line', 'content', 'chunk_hash', 'embedder_version', 'parent_chunk_id'],
    symbols: ['symbol_id', 'file_id', 'name', 'kind', 'start_line', 'end_line'],
    vec_chunks: ['chunk_id', 'embedding'],
    fts_chunks: ['symbol_name', 'breadcrumb', 'content'],
    file_deps: ['src_file_id', 'dst_file_id'],
    check_cache: ['cache_key', 'check_type', 'target', 'status', 'diagnostics', 'computed_at', 'ttl_ms', 'tool_version'],
};

const MIGRATED_COLUMNS = { chunks: 'parent_chunk_id', symbols: 'end_line' };
const INDEX_VIRTUAL_MODULES = { vec_chunks: /\bUSING\s+vec0\s*\(/i, fts_chunks: /\bUSING\s+fts5\s*\(/i };
const INDEX_PRIMARY_KEYS = {
    meta: ['key'],
    files: ['file_id'],
    chunks: ['chunk_id'],
    symbols: ['symbol_id'],
    file_deps: ['src_file_id', 'dst_file_id'],
    check_cache: ['cache_key'],
};
const INDEX_ROWID_TABLES = new Set(['files', 'chunks', 'symbols']);

function indexSchemaVersion(db, fallback = 0) {
    const tables = new Map(db.prepare("SELECT name,sql FROM sqlite_schema WHERE type='table' AND name NOT GLOB 'sqlite_*'").all().map(row => [row.name, row.sql]));
    const raw = tables.has('meta') ? getMeta(db, 'schema_version') : null;
    const version = raw === null ? Number(fallback) : Number(raw);
    if (!Number.isSafeInteger(version) || version < 0 || (raw !== null && !/^\d+$/.test(String(raw)))) {
        throw new CodeIntelError(ErrorCode.DB, 'некорректное значение schema_version индекса');
    }
    if (version > SCHEMA_VERSION) {
        throw new CodeIntelError(ErrorCode.DB, `schema_version ${version} новее поддерживаемой ${SCHEMA_VERSION}`);
    }
    if (version === 0 && !db.prepare("SELECT 1 FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' LIMIT 1").get()) return 0;
    const current = version === SCHEMA_VERSION;
    const types = new Map(db.prepare("SELECT name,type FROM pragma_table_list WHERE schema='main'").all().map(row => [row.name, row.type]));
    const valid = Object.entries(REQUIRED_INDEX_COLUMNS).every(([table, required]) => {
        const type = types.get(table);
        if (!type) return !current && table !== 'files' && table !== 'chunks';
        const module = INDEX_VIRTUAL_MODULES[table];
        if (type !== (module ? 'virtual' : 'table') || (module && !module.test(tables.get(table)))) return false;
        const info = db.prepare(`PRAGMA table_info(${table})`).all();
        const keys = INDEX_PRIMARY_KEYS[table];
        if (keys && (info.filter(column => column.pk).length !== keys.length
            || !keys.every((name, i) => info.some(column => column.name === name && column.pk === i + 1)))) return false;
        if (INDEX_ROWID_TABLES.has(table) && (!info.some(column => column.pk === 1 && column.type.toUpperCase() === 'INTEGER')
            || db.prepare("SELECT 1 FROM pragma_index_list(?) WHERE origin='pk'").get(table))) return false;
        const columns = new Set(info.map(row => row.name));
        return required.every(name => columns.has(name) || (!current && MIGRATED_COLUMNS[table] === name));
    });
    if (!valid) throw new CodeIntelError(ErrorCode.DB, 'структура индекса не соответствует schema_version');
    const fileUniqueKeys = db.prepare(`
        SELECT candidate.partial, entry.name, entry.coll FROM pragma_index_list('files') AS candidate
        JOIN pragma_index_xinfo(candidate.name) AS entry
        WHERE candidate."unique" AND entry."key"
    `).all();
    if (fileUniqueKeys.length !== 1 || fileUniqueKeys[0].partial || fileUniqueKeys[0].name !== 'path' || fileUniqueKeys[0].coll !== 'BINARY') {
        throw new CodeIntelError(ErrorCode.DB, 'структура индекса не соответствует schema_version');
    }
    return version;
}

// Создать/открыть per-project index.db с применённой схемой §8.2.
export function openIndexDb(root: string, { create = false, embedDim = 768, embedder }: { create?: boolean; embedDim?: number; embedder?: string } = {}) {
    return withProjectState(() => openProjectIndexDb(root, create, embedDim, embedder));
}

function openProjectIndexDb(root: string, create, embedDim: number, embedder) {
    const { path, rootKey } = indexLocation(root);
    const checkState = (sidecars?: (string | null)[]) => {
        const current = indexLocation(root);
        if (current.path !== path || sidecars?.some((file, i) => file !== null && file !== current.sidecars[i])) {
            throw new CodeIntelError(ErrorCode.IO, 'хранилище изменилось при открытии');
        }
        return current.sidecars;
    };
    const checkOwner = (connection) => {
        if (!connection.prepare("SELECT 1 FROM sqlite_schema WHERE name='meta' AND type='table'").get()) return;
        const owner = getMeta(connection, 'source_root');
        if (owner !== null && owner !== rootKey) throw new CodeIntelError(ErrorCode.IO, 'индекс принадлежит другому проекту');
    };
    const present = existsSync(path);
    if (!present && !create) throw new CodeIntelError(ErrorCode.NO_INDEX, `индекс не инициализирован: ${path} (выполните codeintel init)`);
    let version;
    const db = openDb(path, { create, journal: false, validate: connection => {
        connection.exec('BEGIN');
        try {
            checkState();
            version = indexSchemaVersion(connection);
            checkOwner(connection);
            connection.exec('COMMIT');
        } catch (error) {
            if (connection.isTransaction) connection.exec('ROLLBACK');
            throw error;
        }
    } });
    try {
        if (create || version < SCHEMA_VERSION) {
            db.exec('BEGIN IMMEDIATE');
            const activeSidecars = checkState();
            checkOwner(db);
            applyIndexSchema(db, embedDim, { fromVersion: version });
            if (!present && version === 0 && getMeta(db, 'initial_embedder') === null) {
                setMeta(db, 'initial_embedder', embedder ?? (embedDim === 768 ? 'local' : 'nomic'));
            }
            if (create && getMeta(db, 'source_root') === null) setMeta(db, 'source_root', rootKey);
            checkState(activeSidecars);
            db.exec('COMMIT');
        }
        if (!present && version === 0) {
            checkState();
            db.exec('PRAGMA journal_mode = WAL');
        }
    } catch (error) {
        if (db.isTransaction) {
            try { db.exec('ROLLBACK'); } catch { /* preserve original migration error */ }
        }
        try { db.close(); } catch { /* best effort */ }
        throw error;
    }
    return db;
}

export function applyIndexSchema(db: DatabaseSync, embedDim = 768, { fromVersion = 0 }: { fromVersion?: number } = {}) {
    // Schema discovery in openIndexDb is deliberately lock-free on the hot path. Once a
    // migration is needed, serialize the whole DDL/data rewrite and re-read the version
    // after acquiring the writer lock: another process may have completed it meanwhile.
    const ownsTransaction = !db.isTransaction;
    if (ownsTransaction) db.exec('BEGIN IMMEDIATE');
    try {
        fromVersion = indexSchemaVersion(db, fromVersion);

        db.exec(indexSchemaSql(embedDim));
        if (fromVersion < 10) {
            const ddl = String(db.prepare("SELECT sql FROM sqlite_schema WHERE name='vec_chunks'").get().sql);
            if (!/distance_metric\s*=\s*cosine/i.test(ddl)) {
                const dim = Number(/embedding\s+float\s*\[\s*(\d+)\s*\]/i.exec(ddl)?.[1]);
                const replacement = vectorSchemaSql(dim);
                db.exec('CREATE TEMP TABLE ci_vec_backup AS SELECT chunk_id, embedding FROM vec_chunks');
                db.exec('DROP TABLE vec_chunks');
                db.exec(replacement);
                db.exec('INSERT INTO vec_chunks(chunk_id,embedding) SELECT chunk_id,embedding FROM temp.ci_vec_backup');
                db.exec('DROP TABLE temp.ci_vec_backup');
            }
        }
        const columns = new Set(db.prepare('PRAGMA table_info(chunks)').all().map((row) => row.name));
        if (!columns.has('parent_chunk_id')) {
            db.exec('ALTER TABLE chunks ADD COLUMN parent_chunk_id INTEGER REFERENCES chunks(chunk_id) ON DELETE CASCADE');
        }
        db.exec('CREATE INDEX IF NOT EXISTS idx_chunks_parent ON chunks(parent_chunk_id)');
        const symbolColumns = new Set(db.prepare('PRAGMA table_info(symbols)').all().map((row) => row.name));
        if (!symbolColumns.has('end_line')) db.exec('ALTER TABLE symbols ADD COLUMN end_line INTEGER');
        db.exec('CREATE INDEX IF NOT EXISTS idx_symbols_location ON symbols(file_id,name,kind,start_line,end_line)');

    // v9 validates legacy window parents. Identical same-line declarations may have the same
    // breadcrumb/range, so choosing MIN(chunk_id) silently assigns every occurrence to one parent.
    // On upgrade, ambiguous/invalid links are cleared; only unique evidence is backfilled.
    if (fromVersion < 9) {
        db.exec(`
          UPDATE chunks AS child
          SET parent_chunk_id=NULL
          WHERE child.kind='window' AND (
            (SELECT COUNT(*) FROM chunks parent
             WHERE parent.file_id=child.file_id AND parent.kind<>'window'
               AND instr(child.breadcrumb, parent.breadcrumb || char(10) || '// window:')=1) <> 1
            OR NOT EXISTS (
              SELECT 1 FROM chunks parent
              WHERE parent.chunk_id=child.parent_chunk_id AND parent.file_id=child.file_id
                AND parent.kind<>'window'
                AND instr(child.breadcrumb, parent.breadcrumb || char(10) || '// window:')=1
            )
          )
        `);
    }
    db.exec(`
      UPDATE chunks AS child
      SET parent_chunk_id = (
        SELECT MIN(parent.chunk_id) FROM chunks parent
        WHERE parent.file_id=child.file_id AND parent.kind<>'window'
          AND instr(child.breadcrumb, parent.breadcrumb || char(10) || '// window:')=1
      )
      WHERE child.kind='window' AND child.parent_chunk_id IS NULL
        AND (SELECT COUNT(*) FROM chunks parent
             WHERE parent.file_id=child.file_id AND parent.kind<>'window'
               AND instr(child.breadcrumb, parent.breadcrumb || char(10) || '// window:')=1)=1
    `);
    // Very old windows may not carry the breadcrumb prefix. Containment is accepted only when
    // there is exactly one candidate; nested/duplicate ambiguity remains visible in index_status.
    db.exec(`
      UPDATE chunks AS child
      SET parent_chunk_id = (
        SELECT MIN(parent.chunk_id) FROM chunks parent
        WHERE parent.file_id=child.file_id AND parent.kind<>'window'
          AND parent.start_line<=child.start_line AND parent.end_line>=child.end_line
      )
      WHERE child.kind='window' AND child.parent_chunk_id IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM chunks parent
          WHERE parent.file_id=child.file_id AND parent.kind<>'window'
            AND instr(child.breadcrumb, parent.breadcrumb || char(10) || '// window:')=1
        )
        AND (SELECT COUNT(*) FROM chunks parent
             WHERE parent.file_id=child.file_id AND parent.kind<>'window'
               AND parent.start_line<=child.start_line AND parent.end_line>=child.end_line)=1
    `);
    // До v5 некоторые legacy writers клали window rows в FTS. В v8 изменился identifier
    // expansion (без удвоения всего документа), поэтому FTS также пересобирается для v5-v7.
    // Производная таблица всегда восстанавливается из source-of-truth chunks; windows vector-only.
    if (fromVersion < 8) {
        db.exec('DROP TABLE IF EXISTS fts_chunks');
        db.exec("CREATE VIRTUAL TABLE fts_chunks USING fts5(symbol_name, breadcrumb, content, tokenize='unicode61')");
        const insert = db.prepare('INSERT INTO fts_chunks(rowid,symbol_name,breadcrumb,content) VALUES(?,?,?,?)');
        for (const row of db.prepare("SELECT chunk_id,symbol_name,breadcrumb,content FROM chunks WHERE kind<>'window'").iterate()) {
            insert.run(row.chunk_id, expandForFts(row.symbol_name || ''), expandForFts(row.breadcrumb || ''), expandForFts(row.content));
        }
    }
    // v7 repairs the overly permissive v6 containment backfill. A single legacy outer chunk
    // must never make several nested same-name symbols look covered. Pair old symbols/chunks
    // one-to-one: exact starts first, then decorator-prefixed declarations with a known end.
    // Anything ambiguous remains NULL so index_status asks for a full reconcile instead of lying.
    if (fromVersion < 7) {
        const significant = "('function','method','class','interface','type')";
        const symbols = db
            .prepare(`SELECT symbol_id,file_id,name,kind,start_line,end_line FROM symbols WHERE kind IN ${significant} ORDER BY symbol_id`)
            .all();
        const chunks = db
            .prepare(`SELECT chunk_id,file_id,symbol_name AS name,kind,start_line,end_line FROM chunks WHERE kind IN ${significant} ORDER BY chunk_id`)
            .all();
        const key = (row, ...coordinates: string[]) => JSON.stringify([row.file_id, row.kind, row.name, ...coordinates.map(coord => row[coord])]);
        type Candidate = (typeof chunks)[number];
        const byStart = new Map<string, Candidate[]>(), byRange = new Map<string, Candidate[]>();
        const add = (map: Map<string, Candidate[]>, k: string, c: Candidate) => {
            if (!map.has(k)) map.set(k, []);
            map.get(k).push(c);
        };
        // Queues share references; every chunk appears once per coordinate index, never once per symbol.
        chunks.sort((a,b) => Number(b.end_line)-Number(a.end_line) || Number(b.chunk_id)-Number(a.chunk_id));
        for (const c of chunks) {
            add(byStart, key(c, 'start_line'), c);
            add(byRange, key(c, 'start_line','end_line'), c);
        }
        const used = new Set(), assigned = new Map();
        const assign = (s, c) => { used.add(c.chunk_id); assigned.set(s.symbol_id, c); };
        const claim = (s, queue: Candidate[] | undefined) => {
            while (queue?.length && used.has(queue.at(-1).chunk_id)) queue.pop();
            if (queue?.length) assign(s, queue.pop());
        };
        // Claim constrained ranges before flexible legacy symbols sharing the same start.
        for (const s of symbols) if (s.end_line != null) claim(s, byRange.get(key(s, 'start_line','end_line')));
        for (const s of symbols) if (s.end_line == null) claim(s, byStart.get(key(s, 'start_line')));
        const byEnd = new Map<string, Candidate[]>(), available = new Map<string, Candidate[]>();
        chunks.sort((a,b) => Number(b.start_line)-Number(a.start_line) || Number(a.chunk_id)-Number(b.chunk_id));
        for (const c of chunks) if (!used.has(c.chunk_id)) add(byEnd, key(c,'end_line'), c);
        for (const s of symbols.sort((a,b) => Number(a.start_line)-Number(b.start_line))) {
            if (assigned.has(s.symbol_id) || s.end_line == null) continue;
            const k = key(s, 'end_line'), queue = byEnd.get(k);
            while (queue?.length && Number(queue.at(-1).start_line) < Number(s.start_line)) add(available, k, queue.pop());
            const choices = available.get(k);
            if (choices?.length) assign(s, choices.pop());
        }

        db.exec(`UPDATE symbols SET end_line=NULL WHERE kind IN ${significant}`);
        const updateEnd = db.prepare('UPDATE symbols SET end_line=? WHERE symbol_id=?');
        for (const [symbolId, chunk] of assigned) updateEnd.run(chunk.end_line, symbolId);
    }
        setMeta(db, 'schema_version', SCHEMA_VERSION);
        if (!getMeta(db, 'embedder_version')) setMeta(db, 'embedder_version', '');
        if (!getMeta(db, 'embed_dim')) setMeta(db, 'embed_dim', embedDim);
        if (ownsTransaction) db.exec('COMMIT');
        log.debug('схема index.db применена, embedDim=', embedDim);
    } catch (error) {
        if (ownsTransaction && db.isTransaction) {
            try { db.exec('ROLLBACK'); } catch { /* preserve original migration error */ }
        }
        throw error;
    }
}

// Создать/открыть глобальный catalog.db (§8.3). Векторы не нужны → vec=false.
export function openCatalogDb({ create = true }: { create?: boolean } = {}) {
    const path = catalogDbPath();
    const db = openDb(path, { create, vec: false });
    db.exec(catalogSchemaSql);
    return db;
}

export function projectInitialized(root: string) {
    return existsSync(indexDbPath(root));
}

export function ensureProjectDir(root: string) {
    const d = projectDir(root);
    if (!existsSync(d)) mkdirSync(d, { recursive: true });
    return d;
}
