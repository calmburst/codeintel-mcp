import type { CodeIntelConfig } from '../core/config.mjs';
// Политика проверок L0/L1 (§13.1). L0 — статус из кеша (без процессов). L1 — affected-статанализ на idle.
// L2 (тесты/сборка) — в M6, агент НИКОГДА не запускает L2 автоматически.
import { createRequire } from 'node:module';
import { openIndexDb } from '../core/db.mjs';
import { resolveProjectPath } from '../core/paths.mjs';
import { putResult, getStatus } from './cache.mjs';
import { runPrettier, runEslint, runTsc, runNodeCheck } from './runners/staticRunners.mjs';
import { aggregateStatus } from './normalize.mjs';

// Версия раннера из package.json целевого проекта — дёшево, без запуска инструмента (нужно для ключа L0).
// Резолвим от пути файла (как и сами раннеры) — иначе ключ L0 не совпадёт с ключом записи в монорепо.
const verCache = new Map();
export function runnerVersion(root: string, checkType, relPath = 'package.json') {
    const k = `${root}|${checkType}|${relPath}`;
    if (verCache.has(k)) return verCache.get(k);
    const pkg = { prettier: 'prettier', eslint: 'eslint', tsc: 'typescript', build: 'typescript' }[checkType];
    let v = '';
    if (pkg) {
        try {
            v = createRequire(resolveProjectPath(root, relPath, { missing: true }).abs)(`${pkg}/package.json`).version;
        } catch {
            v = '';
        }
    } else v = process.version;
    verCache.set(k, v);
    return v;
}

const STATIC_TYPES = ['prettier', 'eslint', 'tsc'];

// Прогнать статанализ одного файла и записать результаты в кеш (L1/L2-статанализ).
export async function runStaticForFile(db, root: string, cfg: CodeIntelConfig, relPath) {
    relPath = resolveProjectPath(root, relPath).rel;
    const out = {};
    const isTs = /\.(?:[mc]?ts|tsx)$/i.test(relPath);
    const isNode = /\.(mjs|cjs|js)$/i.test(relPath);
    const tasks: [string, Promise<{ available: boolean; version?: string; diagnostics?: ReturnType<typeof import("./normalize.mjs").diag>[]; skipped?: string }>][] = [
        ['prettier', runPrettier(root, relPath)],
        ['eslint', runEslint(root, relPath)],
    ];
    if (isTs) tasks.push(['tsc', runTsc(root, relPath)]);
    if (isNode) tasks.push(['build', Promise.resolve(runNodeCheck(root, relPath))]);
    for (const [type, p] of tasks) {
        const r = await p;
        if (!r.available) {
            out[type] = { skipped: r.skipped };
            continue;
        }
        putResult(db, root, { target: relPath, checkType: type, runnerVersion: r.version || runnerVersion(root, type, relPath), diagnostics: r.diagnostics, ttlMs: cfg.checkTtlMs });
        out[type] = { status: aggregateStatus(r.diagnostics), count: r.diagnostics.length };
    }
    return out;
}

// L0: статус из кеша по цели (без процессов, <100мс). Возвращает по каждому типу проверки.
export function checkStatusL0(root: string, cfg: CodeIntelConfig, target, dbOverride?: ReturnType<typeof openIndexDb>) {
    const db = dbOverride ?? openIndexDb(root, { embedDim: cfg.embedDim });
    try {
        const result = {};
        const freshDiagnostics = [];
        let stale = false;
        // Avoid filesystem and tool-version probes for checks that have no cached row.
        const collation = process.platform === 'win32' ? ' COLLATE NOCASE' : '';
        const cached = new Set(db.prepare(`SELECT DISTINCT check_type FROM check_cache WHERE target=?${collation}`)
            .all(target).map(({ check_type }) => check_type));
        for (const type of [...STATIC_TYPES, 'build']) {
            if (!cached.has(type)) continue;
            const s = getStatus(db, root, { target, checkType: type, runnerVersion: runnerVersion(root, type, target) });
            if (s) {
                result[type] = { status: s.status, fresh: s.fresh, age_sec: s.age_sec, diagnostics: s.diagnostics };
                if (s.stale) stale = true;
                else freshDiagnostics.push(...s.diagnostics);
            }
        }
        const freshStatus = aggregateStatus(freshDiagnostics);
        const status = stale && freshStatus !== 'error' ? 'stale' : freshStatus;
        return { target, level: 'L0', cached: Object.keys(result).length > 0, status, checks: result };
    } finally {
        if (!dbOverride) db.close();
    }
}

// L1 на idle: прогон affected-статанализа по изменённым файлам на общем снимке (§13.1). Тесты НЕ гоняются.
export async function runL1(root: string, cfg: CodeIntelConfig, changedRelPaths) {
    const db = openIndexDb(root, { embedDim: cfg.embedDim });
    try {
        let processed = 0;
        for (const rel of changedRelPaths) {
            await runStaticForFile(db, root, cfg, rel);
            processed++;
        }
        return { level: 'L1', processed };
    } finally {
        db.close();
    }
}
