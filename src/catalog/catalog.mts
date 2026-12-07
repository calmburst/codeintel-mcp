import type { CodeIntelConfig } from '../core/config.mjs';
// Кросс-проектный каталог ~/.codeintel/catalog.db (§8.3, §12). Модель «без зеркала»:
// вектора/чанки живут только в per-project index.db; каталог хранит реестр + сводки.
import { basename, join } from 'node:path';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { openCatalogDb, openIndexDb } from '../core/db.mjs';
import { canonicalProjectRoot, indexDbPath, withProjectState } from '../core/paths.mjs';
import { loadConfig } from '../core/config.mjs';
import { search } from '../search/hybrid.mjs';
import { CodeIntelError, ErrorCode, log } from '../core/log.mjs';

function canonicalRoot(root: string) {
    return canonicalProjectRoot(root).rootPath;
}

function rootKey(root: string) {
    return canonicalProjectRoot(root).rootKey;
}

function isAccessDenied(error) {
    return error.code === 'EACCES' || error.code === 'EPERM';
}

function catalogRootKey(project) {
    try { return rootKey(project.root_path); }
    catch (error) {
        if (isAccessDenied(error)) return null;
        throw error;
    }
}

function findProjectByRoot(db, root: string) {
    const target = rootKey(root);
    const matches = db
        .prepare('SELECT project_id, name, root_path, index_db FROM projects')
        .all()
        .filter((p) => catalogRootKey(p) === target);
    return catalogOwner(matches, root);
}

function catalogOwner(matches, root: string) {
    if (matches.length > 1) {
        // Historical spellings of one root can coexist if they identify one live state.
        const live = matches.filter(row => existsSync(row.index_db));
        const indexPaths = new Set(live.map(row => rootKey(row.index_db)));
        if (indexPaths.size <= 1) {
            const eligible = live.length ? live : matches;
            return eligible.find(row => row.root_path === root) || eligible[0];
        }
        throw new CodeIntelError(ErrorCode.IO, `неоднозначные записи каталога для одного корня: ${matches.map(p => p.project_id).join(', ')}`);
    }
    return matches[0];
}

function uniqueProjectName(db, desired, root: string, projectId?: number) {
    const owner = db.prepare('SELECT project_id FROM projects WHERE name = ?').get(desired);
    if (!owner || owner.project_id === projectId) return desired;
    if (projectId) {
        const current = db.prepare('SELECT name FROM projects WHERE project_id = ?').get(projectId);
        if (current?.name) return current.name;
    }
    const suffixBase = `${desired}@${basename(root)}`;
    let i = 1;
    for (;;) {
        const candidate = `${suffixBase}_${i}`;
        const row = db.prepare('SELECT project_id FROM projects WHERE name = ?').get(candidate);
        if (!row || row.project_id === projectId) return candidate;
        i++;
    }
}

// Зарегистрировать/обновить проект в каталоге. Идемпотентно по root_path.
export function registerProject(root: string, { name }: { name?: string } = {}) {
    const canonical = canonicalRoot(root);
    const db = openCatalogDb();
    try {
        db.exec('BEGIN IMMEDIATE');
        const projName = name || basename(canonical);
        const isGit = existsSync(join(canonical, '.git')) ? 1 : 0;
        const idx = indexDbPath(canonical);
        const now = Date.now();
        const existing = findProjectByRoot(db, canonical);
        if (existing) {
            if (existsSync(existing.index_db) && rootKey(existing.index_db) !== rootKey(idx)) {
                throw new CodeIntelError(ErrorCode.IO, 'зарегистрированный индекс использует другое существующее хранилище');
            }
            const finalName = name ? uniqueProjectName(db, name, canonical, existing.project_id) : existing.name;
            const occupied = db.prepare('SELECT project_id FROM projects WHERE root_path=?').get(canonical);
            const keepAlias = existing.root_path !== canonical && existsSync(existing.index_db);
            const finalRoot = keepAlias || (occupied && occupied.project_id !== existing.project_id) ? existing.root_path : canonical;
            db.prepare('UPDATE projects SET name=?, root_path=?, index_db=?, is_git=?, last_seen_at=? WHERE project_id=?').run(
                finalName,
                finalRoot,
                idx,
                isGit,
                now,
                existing.project_id,
            );
            db.exec('COMMIT');
            return existing.project_id;
        }
        // Имя должно быть уникальным — при коллизии добавляем хвост.
        const finalName = uniqueProjectName(db, projName, canonical);
        const r = db
            .prepare('INSERT INTO projects(name, root_path, index_db, is_git, registered_at, last_seen_at) VALUES(?,?,?,?,?,?)')
            .run(finalName, canonical, idx, isGit, now, now);
        log.debug('каталог: зарегистрирован проект', finalName, canonical);
        db.exec('COMMIT');
        return Number(r.lastInsertRowid);
    } catch (error) {
        if (db.isTransaction) db.exec('ROLLBACK');
        throw error;
    } finally {
        db.close();
    }
}

export function listProjects() {
    const db = openCatalogDb();
    try {
        return db.prepare('SELECT * FROM projects ORDER BY name').all();
    } finally {
        db.close();
    }
}

// Скан корней (§12.3): регистрируем прямых детей как проекты (is_git по .git). Идемпотентно.
// Не-git папки с кодом тоже регистрируются (требование Ф2). Новые папки подхватываются повторным сканом.
export function scanRoots(cfg: CodeIntelConfig) {
    const blackset = new Set(cfg.blacklist);
    const seen = [];
    let added = 0;
    const before = new Set(listProjects().map(catalogRootKey));
    for (const root of cfg.roots) {
        if (!existsSync(root)) continue;
        let children;
        try {
            children = readdirSync(root, { withFileTypes: true });
        } catch {
            continue;
        }
        for (const e of children) {
            if (!e.isDirectory() || blackset.has(e.name) || e.name.startsWith('.')) continue;
            const dir = join(root, e.name);
            try {
                const key = rootKey(dir);
                const id = registerProject(dir);
                seen.push({ id, root: dir, name: e.name });
                if (!before.has(key)) {
                    before.add(key);
                    added++;
                }
                refreshSummary(dir, id, cfg);
            } catch (error) {
                if (!isAccessDenied(error)) throw error;
            }
        }
    }
    return { scanned: seen.length, added, projects: seen.map((s) => s.name) };
}

function refreshSummary(root: string, projectId, parentCfg) {
    const idx = indexDbPath(root);
    if (!existsSync(idx)) return;
    try {
        const cfg = loadConfig(root);
        const db = openIndexDb(root, { embedDim: cfg.embedDim });
        let fileCount: number, chunkCount: number;
        try {
            fileCount = db.prepare('SELECT COUNT(*) c FROM files').get().c as number;
            chunkCount = db.prepare('SELECT COUNT(*) c FROM chunks').get().c as number;
        } finally { db.close(); }
        upsertSummary(projectId, { fileCount, chunkCount });
    } catch (e) {
        log.debug('refreshSummary', root, e.message);
    }
}

// Кросс-проектный поиск (§12.4/§12.5). Изоляция по умолчанию — текущий проект; иначе project/scope=all.
// «без зеркала»: открываем нужные per-project index.db, гибрид-поиск в каждом, глобальный RRF-мердж.
export async function catalogSearch(cwdRoot: string, { query, project, scope = 'project', topN = 10 }: { query?: string; project?: string; scope?: string; topN?: number } = {}) {
    const projects = listProjects();
    let targets;
    if (project) {
        const p = projects.find((x) => x.name === project);
        if (!p) return { mode: 'error', error: `проект не найден в каталоге: ${project}` };
        targets = [p];
    } else if (scope === 'all') {
        const byRoot = new Map();
        for (const project of projects) {
            const key = catalogRootKey(project);
            if (key === null) continue;
            if (!byRoot.has(key)) byRoot.set(key, []);
            byRoot.get(key).push(project);
        }
        targets = [...byRoot.values()].map(matches => catalogOwner(matches, canonicalRoot(matches[0].root_path)));
    } else {
        const key = rootKey(cwdRoot);
        const same = projects.filter((x) => catalogRootKey(x) === key);
        const p = catalogOwner(same, canonicalRoot(cwdRoot)) || { root_path: cwdRoot, name: basename(cwdRoot) };
        targets = [p];
    }
    const merged = [];
    for (const p of targets) {
        try {
            await withProjectState(async () => {
                if (!existsSync(indexDbPath(p.root_path))) return;
                const cfg = loadConfig(p.root_path);
                const r = await search(p.root_path, cfg, { query, k: topN });
                for (const row of r.results) merged.push({ project: p.name, ...row });
            });
        } catch (e) {
            if (project || scope !== 'all') throw e;
            log.debug('catalogSearch project', p.name, e.message);
        }
    }
    merged.sort((a, b) => b.score - a.score);
    return { mode: scope === 'all' ? 'cross-all' : project ? 'cross-project' : 'isolated', count: Math.min(merged.length, topN), results: merged.slice(0, topN) };
}

export function upsertSummary(projectId, { summary, fileCount, chunkCount }: { summary?: string; fileCount?: number; chunkCount?: number }) {
    const db = openCatalogDb();
    try {
        db.prepare(
            `INSERT INTO project_summaries(project_id, summary, file_count, chunk_count, updated_at)
             VALUES(?,?,?,?,?)
             ON CONFLICT(project_id) DO UPDATE SET summary=COALESCE(excluded.summary, project_summaries.summary),
               file_count=excluded.file_count, chunk_count=excluded.chunk_count, updated_at=excluded.updated_at`,
        ).run(projectId, summary ?? null, fileCount ?? null, chunkCount ?? null, Date.now());
    } finally {
        db.close();
    }
}
