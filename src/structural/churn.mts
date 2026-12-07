import type { CodeIntelConfig } from '../core/config.mjs';
// Per-symbol churn без N последовательных `git log -L`: один patch-history проход на batch файлов,
// перенос текущих диапазонов строк назад по hunks и HEAD-keyed persistent cache.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { openIndexDb } from '../core/db.mjs';
import { createProfileSpan } from '../core/profile.mjs';
import { projectDir } from '../core/paths.mjs';

const CACHE_VERSION = 3;
const MAX_CACHE_ENTRIES = 20_000;
const FILES_PER_GIT_BATCH = 160;
const processCaches = new Map();

function runGit(root: string, args, { timeout = 30_000, maxBuffer = 128 * 1024 * 1024 }: { timeout?: number; maxBuffer?: number } = {}, metrics = null) {
    if (metrics) metrics.gitProcesses++;
    try {
        const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', timeout, maxBuffer, windowsHide: true });
        return result.status === 0 && !result.error ? result.stdout || '' : null;
    } catch {
        return null;
    }
}

function historyMeta(root: string, metrics = null) {
    const info = runGit(root, ['rev-parse', 'HEAD', '--path-format=absolute', '--git-path', 'shallow'], { timeout: 5000, maxBuffer: 1024 * 1024 }, metrics);
    if (!info) return null;
    const split = info.indexOf('\n');
    if (split < 0) return null;
    const head = info.slice(0, split).trim();
    const shallowPath = info.slice(split + 1).replace(/\r?\n$/, '');
    let boundary = '';
    try { boundary = readFileSync(shallowPath, 'utf8'); }
    catch (error) { if (error.code !== 'ENOENT') return null; }
    const inProcess = processCaches.get(root);
    if (inProcess?.head === head && inProcess.boundary === boundary) return { head, boundary, shallow: !!inProcess.shallow, totalCommits: inProcess.totalCommits ?? null };
    // Между CLI-процессами cache уже содержит immutable для HEAD shallow/count metadata: повтору
    // достаточно одного rev-parse вместо трёх git spawn'ов.
    try {
        const persisted = JSON.parse(readFileSync(cacheFile(root), 'utf8'));
        if (persisted?.version === CACHE_VERSION && persisted.head === head && persisted.boundary === boundary)
            return { head, boundary, shallow: !!persisted.shallow, totalCommits: persisted.totalCommits ?? null };
    } catch {
        // cache ещё нет или он повреждён — метаданные вычисляются ниже
    }

    const countRaw = runGit(root, ['rev-list', '--count', 'HEAD'], { timeout: 10_000, maxBuffer: 1024 * 1024 }, metrics);
    const totalCommits = Number.parseInt(String(countRaw || '').trim(), 10);
    return { head, boundary, shallow: Boolean(boundary.trim()), totalCommits: Number.isFinite(totalCommits) ? totalCommits : null };
}

function cacheFile(root: string) {
    return join(projectDir(root), 'churn-cache-v2.json');
}

function emptyCache(meta) {
    return { version: CACHE_VERSION, head: meta.head, boundary: meta.boundary, shallow: meta.shallow, totalCommits: meta.totalCommits, entries: {}, files: {} };
}

function loadCache(root: string, meta) {
    const inProcess = processCaches.get(root);
    if (inProcess?.head === meta.head && inProcess.boundary === meta.boundary) return inProcess;
    let cache = null;
    const path = cacheFile(root);
    if (existsSync(path)) {
        try {
            const parsed = JSON.parse(readFileSync(path, 'utf8'));
            if (parsed?.version === CACHE_VERSION && parsed.head === meta.head && parsed.boundary === meta.boundary && parsed.entries && typeof parsed.entries === 'object') cache = parsed;
        } catch {
            // битый/оборванный cache безопасно перестраивается
        }
    }
    cache ||= emptyCache(meta);
    cache.entries ||= {};
    cache.files ||= {};
    processCaches.set(root, cache);
    return cache;
}

function saveCache(root: string, cache) {
    try {
        const entries = Object.entries(cache.entries);
        if (entries.length > MAX_CACHE_ENTRIES) cache.entries = Object.fromEntries(entries.slice(-MAX_CACHE_ENTRIES));
        mkdirSync(projectDir(root), { recursive: true });
        writeFileSync(cacheFile(root), JSON.stringify(cache), 'utf8');
    } catch {
        // process cache продолжает работать даже на read-only project FS
    }
}

function rangeKey(file, start, end) {
    return JSON.stringify([String(file).replaceAll('\\', '/'), start, end]);
}

function parseGitPath(raw) {
    let value = String(raw || '').trim();
    if (value === '/dev/null') return null;
    if (value.startsWith('"')) {
        try {
            value = JSON.parse(value);
        } catch {
            value = value.slice(1, -1);
        }
    }
    return value.startsWith('b/') ? value.slice(2) : value;
}

// [{hash, files:Map<path,[{oldStart,oldCount,newStart,newCount}]>}], newest -> oldest.
function parsePatchHistory(text) {
    const commits = [];
    let commit = null;
    let file = null;
    for (const line of String(text || '').split(/\r?\n/)) {
        if (line.startsWith('__CIC_COMMIT__')) {
            commit = { hash: line.slice('__CIC_COMMIT__'.length), files: new Map() };
            commits.push(commit);
            file = null;
            continue;
        }
        if (!commit) continue;
        if (line.startsWith('+++ ')) {
            file = parseGitPath(line.slice(4));
            if (file && !commit.files.has(file)) commit.files.set(file, []);
            continue;
        }
        if (!file || !line.startsWith('@@ ')) continue;
        const match = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
        if (!match) continue;
        commit.files.get(file).push({
            oldStart: Number(match[1]),
            oldCount: match[2] == null ? 1 : Number(match[2]),
            newStart: Number(match[3]),
            newCount: match[4] == null ? 1 : Number(match[4]),
        });
    }
    return commits;
}

function hunkTouchesRange(hunk, start, end) {
    if (hunk.newCount === 0) return hunk.newStart >= start && hunk.newStart <= end + 1;
    const hunkEnd = hunk.newStart + hunk.newCount - 1;
    return hunk.newStart <= end && hunkEnd >= start;
}

// Перевод координаты из new-side коммита в old-side. Для точки внутри заменённого блока берём
// соответствующую границу old-блока; для остальных аккумулируем line delta предыдущих hunks.
function mapPointBackward(point, hunks, endBias) {
    let offset = 0;
    for (const hunk of hunks) {
        if (hunk.newCount === 0) {
            if (point < hunk.newStart) break;
            offset += hunk.oldCount;
            continue;
        }
        const newEnd = hunk.newStart + hunk.newCount - 1;
        if (point < hunk.newStart) break;
        if (point <= newEnd) return Math.max(1, hunk.oldStart + (endBias ? Math.max(0, hunk.oldCount - 1) : 0));
        offset += hunk.oldCount - hunk.newCount;
    }
    return Math.max(1, point + offset);
}

function applyCommit(trackers, hunks) {
    const sorted = [...hunks].sort((a, b) => a.newStart - b.newStart);
    for (const tracker of trackers) {
        if (tracker.born) continue;
        if (sorted.some((hunk) => hunkTouchesRange(hunk, tracker.start, tracker.end))) {
            tracker.count++;
            tracker.tracked = true;
        }
        if (sorted.some(h => h.oldCount === 0 && h.newCount > 0 && tracker.start >= h.newStart && tracker.end < h.newStart + h.newCount)) {
            tracker.born = true;
            continue;
        }
        const start = mapPointBackward(tracker.start, sorted, false);
        const end = mapPointBackward(tracker.end, sorted, true);
        tracker.start = Math.min(start, end);
        tracker.end = Math.max(start, end);
    }
}

function chunks(array, size) {
    const out = [];
    for (let i = 0; i < array.length; i += size) out.push(array.slice(i, i + size));
    return out;
}

// Возвращает Map rangeKey -> result и число git processes. Один process обслуживает до 160 файлов;
// число символов на файл не влияет на число spawn'ов.
function computeBatchHistory(root: string, ranges, meta, extraFiles = []) {
    const trackers = ranges.map((range) => ({ ...range, start: range.s, end: range.e, count: 0, tracked: false }));
    const byFile = new Map();
    for (const tracker of trackers) {
        const file = String(tracker.file).replaceAll('\\', '/');
        tracker.file = file;
        const list = byFile.get(file) || [];
        list.push(tracker);
        byFile.set(file, list);
    }
    for (const raw of extraFiles) {
        const file = String(raw).replaceAll('\\', '/');
        if (!byFile.has(file)) byFile.set(file, []);
    }
    let gitProcesses = 0;
    const failedFiles = new Set<string>();
    const fileStats = new Map<string, { totalCommits: number; recent: any[]; status?: string }>([...byFile.keys()].map((file) => [file, { totalCommits: 0, recent: [] }]));
    for (const fileBatch of chunks([...byFile.keys()], FILES_PER_GIT_BATCH)) {
        gitProcesses++;
        const stdout = runGit(
            root,
            ['-c', 'core.quotepath=false', 'log', '--format=__CIC_COMMIT__%H', '--no-color', '--no-ext-diff', '--no-renames', '--unified=0', '-p', '--', ...fileBatch],
            { timeout: 120_000 },
        );
        if (stdout == null) {
            for (const file of fileBatch) failedFiles.add(file);
            continue;
        }
        for (const commit of parsePatchHistory(stdout)) {
            for (const [file, hunks] of commit.files) {
                const fileTrackers = byFile.get(file);
                if (!fileTrackers) continue;
                const stat = fileStats.get(file);
                stat.totalCommits++;
                if (stat.recent.length < 5) stat.recent.push(commit.hash.slice(0, 7));
                if (fileTrackers.length) applyCommit(fileTrackers, hunks);
            }
        }
    }
    const results = new Map();
    for (const tracker of trackers) {
        const failed = failedFiles.has(tracker.file);
        results.set(tracker.key, {
            count: tracker.tracked && !failed ? tracker.count : null,
            status: tracker.tracked && !failed ? (meta.shallow ? 'tracked-shallow' : 'tracked') : 'unknown',
        });
    }
    for (const file of failedFiles) fileStats.set(file, { totalCommits: 0, recent: [], status: 'unknown' });
    return { results, fileStats, gitProcesses };
}

// Batch prefetch for context_pack: one patch-history process per <=160 distinct files, not
// two/three git processes per requested symbol. Results are returned in input order so the
// caller can inject them without relying on non-unique symbol names.
export function prefetchChurn(root: string, items = []) {
    const normalized = items.map((item) => ({
        file: item?.file ? String(item.file).replaceAll('\\', '/') : null,
        start: Number.isInteger(item?.start) ? item.start : null,
        end: Number.isInteger(item?.end) ? item.end : null,
    }));
    const files = [...new Set(normalized.map((item) => item.file).filter(Boolean))];
    const fallback = normalized.map((item) => ({
        file: item.file ? { totalCommits: 0, recent: [], status: 'unknown' } : { totalCommits: 0, recent: [] },
        symbol: { count: null, status: 'unknown' },
    }));
    if (!files.length) return { entries: fallback, gitProcesses: 0, patchGitProcesses: 0, cache: { fileHits: 0, symbolHits: 0 } };

    const metrics = { gitProcesses: 0 };
    const meta = historyMeta(root, metrics);
    if (!meta) return { entries: fallback, gitProcesses: metrics.gitProcesses, patchGitProcesses: 0, cache: { fileHits: 0, symbolHits: 0 } };
    const cache = loadCache(root, meta);
    const rangesByKey = new Map();
    let fileHits = 0;
    let symbolHits = 0;
    for (const item of normalized) {
        if (item.file && cache.files[item.file]) fileHits++;
        if (item.file && item.start != null && item.end != null) {
            const key = rangeKey(item.file, item.start, item.end);
            if (cache.entries[key]) symbolHits++;
            else rangesByKey.set(key, { key, file: item.file, s: item.start, e: item.end });
        }
    }
    const ranges = [...rangesByKey.values()];
    const missingFiles = files.filter((file) => !cache.files[file]);
    let patchGitProcesses = 0;
    if (ranges.length || missingFiles.length) {
        const batchFiles = [...new Set([...missingFiles, ...ranges.map((range) => range.file)])];
        const batch = computeBatchHistory(root, ranges, meta, batchFiles);
        patchGitProcesses = batch.gitProcesses;
        for (const [key, result] of batch.results) cache.entries[key] = { ...result, at: Date.now() };
        for (const [file, result] of batch.fileStats) cache.files[file] = { ...result, at: Date.now() };
        saveCache(root, cache);
    }
    const entries = normalized.map((item) => {
        const file = item.file ? cache.files[item.file] : null;
        const key = item.file && item.start != null && item.end != null ? rangeKey(item.file, item.start, item.end) : null;
        const symbol = key ? cache.entries[key] : null;
        return {
            file: file ? { totalCommits: file.totalCommits, recent: file.recent || [], ...(file.status ? { status: file.status } : {}) } : fallback[0].file,
            symbol: symbol ? { count: symbol.count, status: symbol.status } : { count: null, status: 'unknown' },
        };
    });
    return { entries, gitProcesses: metrics.gitProcesses + patchGitProcesses, patchGitProcesses, cache: { fileHits, symbolHits } };
}

// Public API остаётся синхронным и возвращает прежнюю форму {count,status}; внутри — тот же batch engine
// на одном диапазоне и общий persistent cache, поэтому context_pack повторно не запускает git history.
export function symbolChurn(root: string, file, start, end) {
    if (!file || !Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start) return { count: null, status: 'unknown' };
    return prefetchChurn(root, [{ file, start, end }]).entries[0]?.symbol || { count: null, status: 'unknown' };
}

// Грубая оценка ветвлений тела (displayed-метрика «сложность», НЕ OCP-приговор).
function branchComplexity(body) {
    if (!body) return null;
    const matches = body.match(/\b(if|for|while|case|catch)\b|&&|\|\|/g);
    return (matches ? matches.length : 0) + 1;
}

export function churnHotspots(root: string, cfg: CodeIntelConfig, { top = 20, dir, files, complexity = true }: { top?: number; dir?: string; files?: string | string[]; complexity?: boolean } = {}) {
    const span = createProfileSpan(root, 'churn_hotspots.core', { top, complexity });
    const db = openIndexDb(root, { embedDim: cfg.embedDim });
    try {
        const where = ["c.kind IN ('function','method')", 'c.symbol_name IS NOT NULL', 'c.start_line IS NOT NULL', 'c.end_line IS NOT NULL'];
        const params = [];
        if (dir) {
            where.push('f.path LIKE ?');
            params.push(`%${dir}%`);
        }
        const fileList = typeof files === 'string' ? files.split(',').map((s) => s.trim()).filter(Boolean) : Array.isArray(files) ? files : null;
        if (fileList?.length) {
            where.push('(' + fileList.map(() => '(f.path = ? OR f.path LIKE ?)').join(' OR ') + ')');
            for (const file of fileList) params.push(file, `%/${file}`);
        }
        const rows = span.time('loadSymbols', () =>
            db
                .prepare(
                    `SELECT f.path AS file, c.symbol_name AS name, c.start_line AS s, c.end_line AS e, c.content AS body
                     FROM chunks c JOIN files f ON f.file_id=c.file_id WHERE ${where.join(' AND ')}`,
                )
                .all(...params),
        );
        const byKey = new Map();
        for (const row of rows) {
            const key = `${row.file}\0${row.name}`;
            const previous = byKey.get(key);
            if (!previous || row.e - row.s > previous.e - previous.s) byKey.set(key, row);
        }

        const meta = span.time('historyMeta', () => historyMeta(root));
        let cacheHits = 0;
        let gitProcesses = 0;
        const resolved = new Map();
        const misses = [];
        if (meta) {
            const cache = span.time('loadCache', () => loadCache(root, meta));
            for (const row of byKey.values()) {
                const key = rangeKey(row.file, row.s, row.e);
                const cached = cache.entries[key];
                if (cached) {
                    cacheHits++;
                    resolved.set(key, { count: cached.count, status: cached.status });
                } else misses.push({ key, file: row.file, s: row.s, e: row.e });
            }
            if (misses.length) {
                const batch = span.time('gitHistory', () => computeBatchHistory(root, misses, meta));
                gitProcesses = batch.gitProcesses;
                for (const [key, result] of batch.results) {
                    resolved.set(key, result);
                    cache.entries[key] = { ...result, at: Date.now() };
                }
                span.time('saveCache', () => saveCache(root, cache));
            }
        } else {
            for (const row of byKey.values()) resolved.set(rangeKey(row.file, row.s, row.e), { count: null, status: 'unknown' });
        }

        const items = [...byKey.values()].map((row) => {
            const result = resolved.get(rangeKey(row.file, row.s, row.e)) || { count: null, status: 'unknown' };
            return {
                symbol: row.name,
                loc: `${row.file}:${row.s}`,
                lines: row.e - row.s + 1,
                churn: result.count,
                churnStatus: result.status,
                ...(complexity ? { complexity: branchComplexity(row.body) } : {}),
            };
        });
        items.sort((a, b) => (b.churn ?? -1) - (a.churn ?? -1) || b.lines - a.lines);
        const historyStatus = !meta ? 'unavailable' : meta.shallow ? 'shallow-partial' : meta.totalCommits === 1 ? 'single-commit' : 'complete';
        const degradation = historyStatus === 'shallow-partial' ? ['shallow-history'] : historyStatus === 'unavailable' ? ['git-history-unavailable'] : [];
        const note =
            historyStatus === 'single-commit'
                ? 'В истории один коммит: churn отражает только ввод символов и не различает горячие точки.'
                : historyStatus === 'shallow-partial'
                  ? 'История shallow: churn посчитан только по доступной части истории и является нижней границей.'
                  : 'churn = число доступных коммитов, чьи patch-hunks пересекали тело символа; advisory, не SOLID-приговор.';
        const result = {
            hotspots: items.slice(0, top),
            scanned: items.length,
            cache: { hits: cacheHits, misses: misses.length },
            history: {
                status: historyStatus,
                head: meta?.head || null,
                totalCommits: meta?.totalCommits ?? null,
                shallow: meta?.shallow ?? null,
                algorithm: 'batched-patch-lineage-v2',
                pathLineage: 'current-path',
                followsRenames: false,
                gitProcesses,
            },
            note,
        };
        return span.finish(result, { cache: result.cache, degradation, meta: { scanned: items.length, gitProcesses } });
    } catch (error) {
        span.fail(error);
        throw error;
    } finally {
        db.close();
    }
}
