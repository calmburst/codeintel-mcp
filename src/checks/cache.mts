import type { CodeIntelConfig } from '../core/config.mjs';
// Кеш результатов проверок (§8.2/§8.4/§8.5). Хранит нормализованную диагностику; L0 — чистый PK-lookup.
import { openIndexDb } from '../core/db.mjs';
import { computeCacheKey } from './cacheKey.mjs';
import { aggregateStatus, decorate } from './normalize.mjs';
import { SCHEMA_VERSION } from '../core/schema.mjs';

// Bump whenever cache-key semantics change. statusSummary filters this prefix, so stale
// rows from an older key algorithm are not advertised as current L0 evidence.
const TOOL_BASE = `codeintel@${SCHEMA_VERSION}/cache-v2`;

export function currentCacheVersionGlob() {
    return `${TOOL_BASE}:*`;
}

export function toolVersion(checkType, runnerVersion = '') {
    return `${TOOL_BASE}:${checkType}:${runnerVersion}`;
}

// Записать результат проверки в кеш.
export function putResult(db, root: string, { target, checkType, runnerVersion, diagnostics, ttlMs }) {
    const tv = toolVersion(checkType, runnerVersion);
    const key = computeCacheKey(db, root, target, checkType, tv);
    const status = aggregateStatus(diagnostics);
    db.prepare(
        `INSERT INTO check_cache(cache_key, check_type, target, status, diagnostics, computed_at, ttl_ms, tool_version)
         VALUES(?,?,?,?,?,?,?,?)
         ON CONFLICT(cache_key) DO UPDATE SET status=excluded.status, diagnostics=excluded.diagnostics,
           computed_at=excluded.computed_at, ttl_ms=excluded.ttl_ms`,
    ).run(key, checkType, target, status, JSON.stringify(diagnostics), Date.now(), ttlMs ?? null, tv);
    return { key, status };
}

// L0: статус из кеша по (target, checkType) — PK-lookup, без запуска процессов. Возвращает null при промахе/устаревании.
export function getStatus(db, root: string, { target, checkType, runnerVersion = '' }) {
    const tv = toolVersion(checkType, runnerVersion);
    const key = computeCacheKey(db, root, target, checkType, tv);
    const row = db.prepare('SELECT * FROM check_cache WHERE cache_key=?').get(key);
    if (!row) return null;
    const ageMs = Date.now() - row.computed_at;
    const stale = row.ttl_ms != null && ageMs > row.ttl_ms;
    const diagnostics = JSON.parse(row.diagnostics || '[]');
    return {
        target,
        checkType,
        status: stale ? 'stale' : row.status,
        fresh: 'cache',
        age_sec: Math.round(ageMs / 1000),
        diagnostics: decorate(diagnostics, { fresh: 'cache', ageSec: Math.round(ageMs / 1000), level: 'L0' }),
        stale,
    };
}

// Сводный L0-статус по всем целям (или фильтру по target). `count` и severity totals
// всегда относятся ко всему корпусу; items bounded, чтобы check_status не возвращал агенту
// сотни килобайт на больших проектах.
export function statusSummary(root: string, cfg: CodeIntelConfig, { target, limit = 100 }: { target?: string; limit?: number } = {}) {
    const db = openIndexDb(root, { embedDim: cfg.embedDim });
    try {
        const versionGlob = currentCacheVersionGlob();
        const rows = target
            ? db
                .prepare('SELECT check_type,target,status,diagnostics,computed_at,ttl_ms FROM check_cache WHERE target=? AND tool_version GLOB ?')
                .all(target, versionGlob)
            : db
                .prepare('SELECT check_type,target,status,diagnostics,computed_at,ttl_ms FROM check_cache WHERE tool_version GLOB ?')
                .all(versionGlob);
        const latest = new Map();
        for (const r of rows) {
            const key = `${r.target}\u0000${r.check_type}`;
            const prev = latest.get(key);
            if (!prev || r.computed_at > prev.computed_at) latest.set(key, r);
        }
        let errors = 0;
        let warnings = 0;
        let staleCount = 0;
        const items = [];
        const now = Date.now();
        for (const r of latest.values()) {
            const ageMs = now - r.computed_at;
            const stale = r.ttl_ms != null && ageMs > r.ttl_ms;
            const st = stale ? 'stale' : r.status;
            if (st === 'error') errors++;
            else if (st === 'warning') warnings++;
            else if (st === 'stale') staleCount++;
            items.push({ target: r.target, checkType: r.check_type, status: st, age_sec: Math.round(ageMs / 1000) });
        }
        const priority = { error: 0, stale: 1, warning: 2, ok: 3 };
        items.sort((a, b) => (priority[a.status] ?? 4) - (priority[b.status] ?? 4) || a.age_sec - b.age_sec || a.target.localeCompare(b.target) || a.checkType.localeCompare(b.checkType));
        const total = items.length;
        const boundedLimit = Number.isFinite(Number(limit)) ? Math.max(0, Math.trunc(Number(limit))) : 100;
        const visible = items.slice(0, boundedLimit);
        return {
            count: total,
            errors,
            warnings,
            stale: staleCount,
            returned: visible.length,
            omitted: total - visible.length,
            truncated: visible.length < total,
            items: visible,
        };
    } finally {
        db.close();
    }
}

// Ручная инвалидация (§8.4): удалить записи кеша по target (или все).
export function invalidate(root: string, cfg: CodeIntelConfig, { target }: { target?: string } = {}) {
    const db = openIndexDb(root, { embedDim: cfg.embedDim });
    try {
        const r = target ? db.prepare('DELETE FROM check_cache WHERE target=?').run(target) : db.prepare('DELETE FROM check_cache').run();
        return { invalidated: Number(r.changes) };
    } finally {
        db.close();
    }
}
