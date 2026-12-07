import type { CodeIntelConfig } from '../core/config.mjs';
// Инкрементальный индексатор: дельта строго по SHA-256 нормализованного содержимого (§9.1).
// Наполняет files/symbols/file_deps. Чанки/вектора добавляет M2 через хук onChangedFile.
// Один прогон = один снимок content-hash (reconcile-семантика §9.4): читаем все файлы под фильтром,
// двухуровневый skip (файл по sha; чанк по chunk_hash в M2) гасит лишнюю работу.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { getMeta, openIndexDb, setMeta } from '../core/db.mjs';
import { hashContent } from '../core/hash.mjs';
import { walk } from './walker.mjs';
import { langFamily, parse, collectSymbols, collectImportSpecifiers } from './parser.mjs';
import { CHUNKER_VERSION } from './chunker.mjs';
import { resolveImport } from './deps.mjs';
import { log } from '../core/log.mjs';
import { rootWriteResource, withResourcesSync } from '../coordinator/resourceLease.mjs';

// Полный reconcile индекса. onChangedFile — синхронный хук для M2 (чанкинг внутри транзакции).
// full=true — принудительно переобрабатывает ВСЕ файлы (внедрение чанкинга в уже-индексированный
// проект, embed_rebuild): symbols/file_deps/чанки пересобираются даже при неизменном sha.
export function reindex(root: string, cfg: CodeIntelConfig, options: Record<string, any> = {}) {
    const run = () => reindexUnlocked(root, cfg, options);
    // Даже прямые CLI/library-вызовы проходят через общий writer lane. extDb означает, что
    // вызывающий уже владеет жизненным циклом транзакции/lease (внутренний составной job).
    if (options.lease === false || options.db) return run();
    return withResourcesSync([rootWriteResource(root)], run);
}

function reindexUnlocked(root: string, cfg: CodeIntelConfig, { onChangedFile, full = false, db: extDb, walkFn = walk }: { onChangedFile?: (...args: any[]) => any; full?: boolean; db?: ReturnType<typeof openIndexDb>; walkFn?: typeof walk } = {}) {
    const db = extDb || openIndexDb(root, { embedDim: cfg.embedDim });
    const ownDb = !extDb;
    try {
        const hasIndexedFiles = !!db.prepare('SELECT 1 FROM files LIMIT 1').get();
        const storedChunkerVersion = String(getMeta(db, 'chunker_version') || '');
        const pendingChunkerVersion = String(getMeta(db, 'chunker_upgrade_target') || '');
        const formatMismatch = !!onChangedFile && hasIndexedFiles && storedChunkerVersion !== String(CHUNKER_VERSION);
        let dirtyFiles;
        try {
            const stored = JSON.parse(getMeta(db, 'reconcile_dirty_files') || '[]');
            dirtyFiles = new Set(Array.isArray(stored) ? stored.filter((value) => typeof value === 'string') : []);
        } catch {
            // A corrupt retry watermark must degrade to a safe full derived refresh.
            dirtyFiles = new Set(db.prepare('SELECT path FROM files').all().map((row) => row.path));
        }
        // A partial format upgrade keeps its exact retry set in reconcile_dirty_files. Repeating
        // a repository-wide full pass on every run would make one unreadable file a permanent
        // startup tax; continue only a non-empty, durable ledger after the first attempted pass.
        const continuingFormatUpgrade = formatMismatch
            && pendingChunkerVersion === String(CHUNKER_VERSION)
            && dirtyFiles.size > 0;
        const effectiveFull = full || (formatMismatch && !continuingFormatUpgrade);
        if (onChangedFile && effectiveFull) {
            // Seed before walking so inaccessible subtrees remain explicit retries for any full
            // derived refresh (format migration, embed rebuild, or an explicit full request).
            for (const row of db.prepare('SELECT path FROM files').all()) dirtyFiles.add(row.path);
        }
        const snapshot = walkFn(root, cfg);
        const traversalFailures = Array.isArray(snapshot?.failures) ? snapshot.failures : [];
        const traversalProtected = (rel) => traversalFailures.some((failure) => {
            const failedPath = String(failure.path || '').replace(/\\/g, '/').replace(/\/$/, '');
            if (failure.kind === 'file') return rel === failedPath;
            return !failedPath || rel === failedPath || rel.startsWith(`${failedPath}/`);
        });
        const knownAbs = new Set(snapshot.map((s) => s.abs));
        const existing = new Map<string, { file_id: number; path: string; sha256: string }>(db.prepare('SELECT file_id, path, sha256 FROM files').all().map((r) => [String(r.path), { file_id: Number(r.file_id), path: String(r.path), sha256: String(r.sha256) }]));
        const mayChangePaths = snapshot.some(file => !existing.has(file.rel))
            || [...existing.values()].some(file => !knownAbs.has(resolve(root, file.path)) && !traversalProtected(file.path));
        const retainedImports: { fileId: number; abs: string; specs: string[] }[] = [];
        const stats = { changedFileIds: [] as number[], changedRels: [] as string[],
            scanned: 0,
            added: 0,
            updated: 0,
            removed: 0,
            unchanged: 0,
            skipped: 0,
            readErrors: traversalFailures.length,
            traversalErrors: traversalFailures.length,
            parseErrors: 0,
            parseErrorFiles: traversalFailures.map((failure) => ({
                file: failure.path || '.',
                stage: failure.stage || 'traversal',
                error: failure.error || 'filesystem traversal failed',
            })),
            contentChangedRels: [],
            full: effectiveFull,
            forcedFull: effectiveFull && formatMismatch && !full,
            chunkerVersion: CHUNKER_VERSION,
            previousChunkerVersion: storedChunkerVersion || null,
        };
        const pathToId = new Map(); // abs → file_id для резолва file_deps
        // Keep only metadata between passes. Retaining every full source string here makes a
        // forced reconcile scale with the total repository bytes; pass 2 re-reads one file at
        // a time and verifies the same SHA before deriving symbols/chunks.
        const changed = []; // {fileId, abs, rel, lang, sha256}

        const insertFile = db.prepare('INSERT INTO files(path,sha256,lang,size_bytes,mtime_ms,indexed_at) VALUES(?,?,?,?,?,?)');
        const updateFile = db.prepare('UPDATE files SET sha256=?,lang=?,size_bytes=?,mtime_ms=?,indexed_at=? WHERE file_id=?');
        const delFile = db.prepare('DELETE FROM files WHERE file_id=?');
        const fileChunks = db.prepare('SELECT chunk_id FROM chunks WHERE file_id=?');
        const delFts = db.prepare('DELETE FROM fts_chunks WHERE rowid=?');
        const delVec = db.prepare('DELETE FROM vec_chunks WHERE chunk_id=?');
        const delSyms = db.prepare('DELETE FROM symbols WHERE file_id=?');
        const insSym = db.prepare('INSERT INTO symbols(file_id,name,kind,start_line,end_line) VALUES(?,?,?,?,?)');
        const delDeps = db.prepare('DELETE FROM file_deps WHERE src_file_id=?');
        const insDep = db.prepare('INSERT OR IGNORE INTO file_deps(src_file_id,dst_file_id) VALUES(?,?)');

        // The file SHA is the retry watermark for all derived state. Keep files, symbols,
        // deps and chunk-writer mutations in one snapshot transaction: if any derived write
        // throws, the old SHA remains and the next normal reconcile necessarily retries.
        db.exec('BEGIN');
        try {
            // Пасс 1: reconcile files (дельта по sha).
            for (const s of snapshot) {
                stats.scanned++;
                // Путь присутствует в текущем снимке, поэтому даже временная ошибка чтения не должна
                // превратить ранее известный файл в «удалённый» в конце reconcile.
                const ex = existing.get(s.rel);
                if (ex) existing.delete(s.rel);
                let raw;
                try {
                    raw = readFileSync(s.abs, 'utf8');
                } catch (e) {
                    if (ex) pathToId.set(s.abs, ex.file_id);
                    dirtyFiles.add(s.rel);
                    stats.readErrors++;
                    stats.parseErrorFiles.push({ file: s.rel, stage: 'read', error: e.message });
                    continue;
                }
                const sha = hashContent(raw);
                if (ex && ex.sha256 === sha) {
                    pathToId.set(s.abs, ex.file_id);
                    if (effectiveFull || dirtyFiles.has(s.rel)) {
                        // Full format refresh and persistent failed/bare-reindex retries enter pass 2
                        // even when source bytes themselves did not change.
                        stats.unchanged++;
                        changed.push({ fileId: ex.file_id, abs: s.abs, rel: s.rel, lang: s.lang, sha256: sha });
                    } else {
                        stats.unchanged++;
                        if (mayChangePaths && langFamily(s.abs) !== 'generic') {
                            try {
                                retainedImports.push({ fileId: ex.file_id, abs: s.abs, specs: collectImportSpecifiers(parse(s.abs, raw)) });
                            } catch (error) {
                                dirtyFiles.add(s.rel);
                                stats.parseErrors++;
                                stats.parseErrorFiles.push({ file: s.rel, stage: 'parse', error: error.message });
                            }
                        }
                    }
                    continue;
                }
                const now = Date.now();
                let fileId;
                if (ex) {
                    updateFile.run(sha, s.lang, s.size, Math.round(s.mtimeMs), now, ex.file_id);
                    fileId = ex.file_id;
                    stats.updated++;
                } else {
                    const r = insertFile.run(s.rel, sha, s.lang, s.size, Math.round(s.mtimeMs), now);
                    fileId = Number(r.lastInsertRowid);
                    stats.added++;
                }
                pathToId.set(s.abs, fileId);
                stats.contentChangedRels.push(s.rel);
                changed.push({ fileId, abs: s.abs, rel: s.rel, lang: s.lang, sha256: sha });
            }
            // Осиротевшие (в БД, но не в снимке) — удалить. Обычные таблицы очистит FK CASCADE,
            // но виртуальные FTS5/vec0 внешние ключи не поддерживают: их чистим теми же chunk_id
            // до удаления files, чтобы reindex --no-embed не оставлял searchable ghosts.
            for (const [, ex] of existing) {
                if (traversalProtected(ex.path)) {
                    // The subtree/file was not observed, not deleted. Preserve its rows and make
                    // it available to dependency resolution for the accessible part of this run.
                    const abs = resolve(root, ...ex.path.split('/'));
                    knownAbs.add(abs);
                    pathToId.set(abs, ex.file_id);
                    stats.skipped++;
                    continue;
                }
                for (const row of fileChunks.all(ex.file_id)) {
                    delFts.run(row.chunk_id);
                    delVec.run(BigInt(row.chunk_id as number));
                }
                delFile.run(ex.file_id);
                dirtyFiles.delete(ex.path);
                stats.removed++;
            }

            const replaceDeps = (fileId: number, abs: string, specs: string[]) => {
                delDeps.run(fileId);
                for (const spec of specs) {
                    const dst = resolveImport(abs, spec, knownAbs);
                    if (dst && dst !== abs && pathToId.has(dst)) insDep.run(fileId, pathToId.get(dst));
                }
            };
            // A new/removed target can change resolution for a byte-identical importer.
            if (stats.added || stats.removed) {
                for (const {fileId, abs, specs} of retainedImports) replaceDeps(fileId, abs, specs);
            }
            // Пасс 2: symbols + file_deps + хук чанкинга для изменённых файлов.
            for (const c of changed) {
                let raw;
                try {
                    raw = readFileSync(c.abs, 'utf8');
                } catch (error) {
                    throw new Error(`read failed during derived reconcile for ${c.rel}: ${error.message}`, { cause: error });
                }
                const observedSha = hashContent(raw);
                if (observedSha !== c.sha256) {
                    throw new Error(`source changed during reconcile: ${c.rel}`);
                }
                let parsed;
                try {
                    parsed = parse(c.abs, raw);
                } catch (e) {
                    log.warn('parse failed', c.rel, e.message);
                    // Новый SHA уже зафиксирован: оставлять symbols/chunks от старого содержимого нельзя.
                    // Сначала очищаем локальную символику/зависимости, затем даём M2-хуку удалить
                    // FTS/vector/chunks. buildChunkWriter поддерживает parsed:null как purge-only событие.
                    delSyms.run(c.fileId);
                    delDeps.run(c.fileId);
                    if (onChangedFile) onChangedFile({
                        db,
                        fileId: c.fileId,
                        abs: c.abs,
                        rel: c.rel,
                        lang: c.lang,
                        raw,
                        parsed: null,
                        parseError: e,
                    });
                    stats.parseErrors++;
                    stats.parseErrorFiles.push({ file: c.rel, stage: 'parse', error: e.message });
                    // Purge stale searchable state now, but keep a durable retry watermark so a
                    // parser fix can recover this unchanged source on the next normal reconcile.
                    dirtyFiles.add(c.rel);
                    continue;
                }
                delSyms.run(c.fileId);
                for (const s of collectSymbols(parsed)) insSym.run(c.fileId, s.name, s.kind, s.startLine, s.endLine);
                replaceDeps(c.fileId, c.abs, collectImportSpecifiers(parsed));
                if (onChangedFile) {
                    onChangedFile({ db, fileId: c.fileId, abs: c.abs, rel: c.rel, lang: c.lang, raw, parsed });
                    dirtyFiles.delete(c.rel);
                } else {
                    // A structural-only/library reindex may advance files/symbols but cannot
                    // claim chunks are current. The next writer-backed reconcile retries it.
                    dirtyFiles.add(c.rel);
                }
            }
            setMeta(db, 'reconcile_dirty_files', JSON.stringify([...dirtyFiles].sort()));
            db.exec('COMMIT');
        } catch (e) {
            db.exec('ROLLBACK');
            throw e;
        }

        stats.changedFileIds = changed.map((c) => c.fileId);
        stats.changedRels = changed.map((c) => c.rel);
        // A successful walk is still only partial when a file becomes unreadable between
        // stat and content read. Do not advertise a fresh snapshot until every source byte
        // needed for the reconcile was observed.
        if (stats.readErrors === 0) setMeta(db, 'last_reconcile_at', Date.now());
        setMeta(db, 'last_reindex_stats', JSON.stringify({
            scanned: stats.scanned,
            added: stats.added,
            updated: stats.updated,
            removed: stats.removed,
            unchanged: stats.unchanged,
            skipped: stats.skipped,
            readErrors: stats.readErrors,
            traversalErrors: stats.traversalErrors,
            parseErrors: stats.parseErrors,
        }));
        setMeta(db, 'last_parse_errors', JSON.stringify(stats.parseErrorFiles.slice(0, 100)));
        if (onChangedFile) {
            const formatComplete = dirtyFiles.size === 0
                && stats.readErrors === 0
                && stats.traversalErrors === 0
                && stats.parseErrors === 0;
            if (formatMismatch && !formatComplete) {
                // Keep chunker_version truthful while recording that the one required full pass
                // already happened. Later runs retry only dirty paths until the upgrade completes.
                setMeta(db, 'chunker_upgrade_target', CHUNKER_VERSION);
            } else if (formatComplete) {
                setMeta(db, 'chunker_version', CHUNKER_VERSION);
                db.prepare("DELETE FROM meta WHERE key='chunker_upgrade_target'").run();
            }
        }
        log.debug('reindex', root, stats);
        return stats;
    } finally {
        if (ownDb) db.close();
    }
}
