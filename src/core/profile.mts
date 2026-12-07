// Лёгкая наблюдаемость CodeIntel: bounded JSONL без отдельной БД и фонового процесса.
// Библиотека ничего не регистрирует в CLI/MCP: вызывающие операции создают span, отмечают фазы
// и завершают его результатом. Любая ошибка профайлера подавляется — диагностика не должна ломать tool call.
import { appendFileSync, closeSync, constants, fstatSync, lstatSync, openSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { projectDir, withProjectState } from './paths.mjs';

const PROFILE_VERSION = 1;
const MAX_BYTES = 2 * 1024 * 1024;
const KEEP_EVENTS = 2000;
const TRIM_CHECK_EVERY = 64;
const writesByPath = new Map();

export function profilePath(root: string) {
    return join(projectDir(root), 'profile.jsonl');
}

function roundMs(value) {
    return +Math.max(0, Number(value) || 0).toFixed(3);
}

function safeOutputBytes(value) {
    if (value === undefined) return 0;
    try {
        return Buffer.byteLength(JSON.stringify(value));
    } catch {
        return null;
    }
}

function boundedObject(value, { maxKeys = 24, maxString = 240 }: { maxKeys?: number; maxString?: number } = {}) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
    const out = {};
    for (const [key, raw] of Object.entries(value).slice(0, maxKeys)) {
        if (typeof raw === 'number' && Number.isFinite(raw)) out[key] = raw;
        else if (typeof raw === 'boolean' || raw === null) out[key] = raw;
        else if (typeof raw === 'string') out[key] = raw.slice(0, maxString);
    }
    return out;
}

function readProfile(root: string, path: string) {
    const file = lstatSync(path, { bigint: true });
    if (!file.isFile() || file.nlink !== 1n) throw new Error('unsafe profile file');
    const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
        const info = fstatSync(fd, { bigint: true });
        if (profilePath(root) !== path || !info.isFile() || info.nlink !== 1n || info.dev !== file.dev || info.ino !== file.ino) {
            throw new Error('profile file changed');
        }
        return readFileSync(fd, 'utf8');
    } finally { closeSync(fd); }
}

function appendProfile(root: string, path: string, text: string) {
    const before = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (before && (!before.isFile() || before.nlink !== 1n)) throw new Error('unsafe profile file');
    const flags = constants.O_APPEND | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
    const fd = openSync(path, before ? flags : flags | constants.O_CREAT | constants.O_EXCL, 0o600);
    try {
        const file = fstatSync(fd, { bigint: true });
        const current = lstatSync(path, { bigint: true });
        if (profilePath(root) !== path || !file.isFile() || file.nlink !== 1n || !current.isFile()
            || current.dev !== file.dev || current.ino !== file.ino
            || (before && (before.dev !== file.dev || before.ino !== file.ino))) throw new Error('profile file changed');
        appendFileSync(fd, text, 'utf8');
    } finally { closeSync(fd); }
}

function trimProfileFile(root: string, path: string) {
    try {
        const original = lstatSync(path, { bigint: true });
        if (!original.isFile() || original.nlink !== 1n || original.size <= MAX_BYTES) return;
        const source = readProfile(root, path).split(/\r?\n/).filter(Boolean);
        const lines = [];
        const budget = Math.floor(MAX_BYTES * 0.8);
        let bytes = 0;
        for (let index = source.length - 1; index >= 0 && lines.length < KEEP_EVENTS; index--) {
            const lineBytes = Buffer.byteLength(source[index]) + 1;
            if (lineBytes > budget) continue; // повреждённая/неограниченная строка не удерживает весь файл
            if (bytes + lineBytes > budget) break;
            lines.push(source[index]);
            bytes += lineBytes;
        }
        lines.reverse();
        const tmp = `${path}.${randomUUID()}.tmp`;
        if (profilePath(root) !== path) return;
        const fd = openSync(tmp, 'wx', 0o600);
        try {
            const info = fstatSync(fd, { bigint: true });
            if (profilePath(root) !== path || !info.isFile() || info.nlink !== 1n) return;
            writeFileSync(fd, `${lines.join('\n')}\n`, 'utf8');
            const named = lstatSync(tmp, { bigint: true });
            const dest = lstatSync(path, { bigint: true });
            if (profilePath(root) !== path || !named.isFile() || named.nlink !== 1n || named.dev !== info.dev || named.ino !== info.ino
                || dest.dev !== original.dev || dest.ino !== original.ino || dest.nlink !== 1n) return;
            renameSync(tmp, path);
        } finally { closeSync(fd); }
    } catch {
        // best effort: параллельный writer или read-only FS не должны влиять на основной вызов
    }
}

// Низкоуровневая запись уже рассчитанного события. Экспортирована для адаптеров gateway/job manager.
export function recordProfile(root: string, event) {
    if (!root || !event?.tool) return false;
    try {
        return withProjectState(() => recordInState(root, event));
    } catch { return false; }
}

function recordInState(root: string, event) {
    const path = profilePath(root);
    mkdirSync(dirname(path), { recursive: true });
    if (profilePath(root) !== path) return false; // Pin the new directory before opening its first profile.
    const normalized = {
        v: PROFILE_VERSION,
        ts: Number(event.ts) || Date.now(),
        tool: String(event.tool).slice(0, 96),
        ok: event.ok !== false,
        latencyMs: roundMs(event.latencyMs),
        breakdown: boundedObject(event.breakdown),
        outputBytes: event.outputBytes == null ? null : Math.max(0, Math.trunc(event.outputBytes)),
        cache: boundedObject(event.cache),
        degradation: Array.isArray(event.degradation)
            ? event.degradation.map((x) => String(x).slice(0, 96)).slice(0, 12)
            : event.degradation
              ? [String(event.degradation).slice(0, 96)]
              : [],
        meta: boundedObject(event.meta),
        ...(event.errorCode ? { errorCode: String(event.errorCode).slice(0, 96) } : {}),
    };
    appendProfile(root, path, `${JSON.stringify(normalized)}\n`);
    const writes = (writesByPath.get(path) || 0) + 1;
    writesByPath.set(path, writes);
    // CLI обычно живёт один вызов: первый write каждого процесса тоже обязан проверить bound.
    if (writes === 1 || writes % TRIM_CHECK_EVERY === 0) trimProfileFile(root, path);
    return true;
}

// Span поддерживает синхронные и async-фазы. finish/fail идемпотентны.
export function createProfileSpan(root: string, tool, meta: Record<string, any> = {}) {
    const started = performance.now();
    const breakdown = {};
    let finished = false;
    const addPhase = (name, ms) => {
        const key = String(name).slice(0, 64);
        breakdown[key] = roundMs((breakdown[key] || 0) + ms);
    };
    const time = (name, fn) => {
        const t0 = performance.now();
        try {
            return fn();
        } finally {
            addPhase(name, performance.now() - t0);
        }
    };
    const timeAsync = async (name, fn) => {
        const t0 = performance.now();
        try {
            return await fn();
        } finally {
            addPhase(name, performance.now() - t0);
        }
    };
    const complete = (ok, result, extra: Record<string, any> = {}) => {
        if (finished) return result;
        finished = true;
        recordProfile(root, {
            tool,
            ok,
            latencyMs: performance.now() - started,
            breakdown,
            outputBytes: extra.outputBytes ?? safeOutputBytes(result),
            cache: extra.cache,
            degradation: extra.degradation,
            meta: { ...meta, ...boundedObject(extra.meta) },
            errorCode: extra.errorCode,
        });
        return result;
    };
    return {
        time,
        timeAsync,
        finish: (result, extra?: Record<string, unknown>) => complete(true, result, extra),
        fail: (error, extra: Record<string, any> = {}) => complete(false, undefined, { ...extra, errorCode: error?.code || error?.name || 'ERROR' }),
        get breakdown() {
            return { ...breakdown };
        },
    };
}

function percentile(sorted, p) {
    if (!sorted.length) return null;
    return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1))];
}

function stats(values) {
    const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
    if (!sorted.length) return { avg: null, p50: null, p95: null, max: null };
    return {
        avg: roundMs(sorted.reduce((sum, x) => sum + x, 0) / sorted.length),
        p50: roundMs(percentile(sorted, 0.5)),
        p95: roundMs(percentile(sorted, 0.95)),
        max: roundMs(sorted.at(-1)),
    };
}

// Read-only сводка для будущей команды profile: ограничивает чтение хвостом и не требует schema migration.
export function profileSummary(root: string, { tool, sinceMs = 24 * 60 * 60 * 1000, limit = KEEP_EVENTS }: { tool?: string; sinceMs?: number; limit?: number } = {}) {
    let events = [];
    try {
        const cutoff = Date.now() - Math.max(0, Number(sinceMs) || 0);
        events = withProjectState(() => readProfile(root, profilePath(root)))
            .split(/\r?\n/)
            .filter(Boolean)
            .slice(-Math.max(1, Math.min(KEEP_EVENTS, Math.trunc(Number(limit) || KEEP_EVENTS))))
            .map((line) => {
                try {
                    return JSON.parse(line);
                } catch {
                    return null;
                }
            })
            .filter((x) => x && x.ts >= cutoff && (!tool || x.tool === tool));
    } catch (error) {
        if (error.code === 'ENOENT') return { events: 0, tools: [], windowMs: sinceMs };
        return { events: 0, tools: [], windowMs: sinceMs, degraded: 'profile-read-failed' };
    }

    const byTool = new Map();
    for (const event of events) {
        const acc = byTool.get(event.tool) || { events: [], phases: new Map(), degradation: new Map() };
        acc.events.push(event);
        for (const [name, ms] of Object.entries(event.breakdown || {})) {
            const values = acc.phases.get(name) || [];
            values.push(ms);
            acc.phases.set(name, values);
        }
        for (const item of event.degradation || []) acc.degradation.set(item, (acc.degradation.get(item) || 0) + 1);
        byTool.set(event.tool, acc);
    }
    const tools = [...byTool.entries()]
        .map(([name, acc]) => {
            const hits = acc.events.reduce((n, e) => n + Number(e.cache?.hits || 0), 0);
            const misses = acc.events.reduce((n, e) => n + Number(e.cache?.misses || 0), 0);
            return {
                tool: name,
                calls: acc.events.length,
                errors: acc.events.filter((e) => e.ok === false).length,
                latencyMs: stats(acc.events.map((e) => e.latencyMs)),
                outputBytes: stats(acc.events.map((e) => e.outputBytes).filter(Number.isFinite)),
                cache: { hits, misses, hitRate: hits + misses ? +(hits / (hits + misses)).toFixed(4) : null },
                degradation: Object.fromEntries([...acc.degradation.entries()].sort((a, b) => b[1] - a[1])),
                breakdown: Object.fromEntries([...acc.phases.entries()].map(([phase, values]) => [phase, stats(values)])),
            };
        })
        .sort((a, b) => b.latencyMs.p95 - a.latencyMs.p95 || b.calls - a.calls);
    return { events: events.length, tools, windowMs: sinceMs };
}
