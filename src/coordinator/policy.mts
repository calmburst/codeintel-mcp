import { createHash, randomUUID } from 'node:crypto';
import { canonicalProjectRoot } from '../core/paths.mjs';

const COALESCED_TYPES = new Set(['reindex', 'check_run', 'test_affected', 'coverage']);
const TEST_TYPES = new Set(['test_affected', 'test_full', 'build', 'e2e', 'coverage']);

function sortedUnique(values, { paths = false }: { paths?: boolean } = {}) {
    if (!Array.isArray(values)) return [];
    const normalized = values
        .map((v) => String(v).trim())
        .filter(Boolean)
        .map((v) => (paths && process.platform === 'win32' ? v.replaceAll('\\', '/') : v));
    return [...new Set(normalized)].sort((a, b) => a.localeCompare(b));
}

function stable(value) {
    if (Array.isArray(value)) return value.map(stable);
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stable(value[key])]));
}

export const canonicalRoot = canonicalProjectRoot;

export function normalizePayload(type, payload: Record<string, any> = {}) {
    const p = stable(payload || {});
    if (type === 'reindex') {
        return { ...p, full: !!p.full, paths: sortedUnique(p.paths, { paths: true }) };
    }
    if (type === 'check_run') {
        return { ...p, targets: sortedUnique(p.targets || p.changedFiles, { paths: true }) };
    }
    if (type === 'test_affected') {
        return {
            ...p,
            changedFiles: sortedUnique(p.changedFiles, { paths: true }),
            changedSymbols: sortedUnique(p.changedSymbols),
        };
    }
    if (type === 'coverage') {
        return { ...p, testFiles: p.testFiles === undefined ? undefined : sortedUnique(p.testFiles, { paths: true }) };
    }
    return p;
}

export function mergePayload(type, current, incoming) {
    if (type === 'reindex') {
        return {
            ...current,
            ...incoming,
            full: !!current.full || !!incoming.full,
            paths: sortedUnique([...(current.paths || []), ...(incoming.paths || [])], { paths: true }),
            noEmbed: !!current.noEmbed && !!incoming.noEmbed,
            noChecks: !!current.noChecks && !!incoming.noChecks,
            limit: current.limit === undefined || incoming.limit === undefined ? undefined : Math.max(Number(current.limit), Number(incoming.limit)),
        };
    }
    if (type === 'check_run') {
        return { ...current, ...incoming, targets: sortedUnique([...(current.targets || []), ...(incoming.targets || [])], { paths: true }) };
    }
    if (type === 'test_affected') {
        return {
            ...current,
            ...incoming,
            changedFiles: sortedUnique([...(current.changedFiles || []), ...(incoming.changedFiles || [])], { paths: true }),
            changedSymbols: sortedUnique([...(current.changedSymbols || []), ...(incoming.changedSymbols || [])]),
        };
    }
    if (type === 'coverage') {
        if (current.testFiles === undefined || incoming.testFiles === undefined) return { ...current, ...incoming, testFiles: undefined };
        return { ...current, ...incoming, testFiles: sortedUnique([...current.testFiles, ...incoming.testFiles], { paths: true }) };
    }
    return incoming;
}

export function payloadIdentity(type, payload) {
    const normalized = normalizePayload(type, payload);
    const json = JSON.stringify(stable(normalized));
    const hash = createHash('sha256').update(json).digest('hex');
    return {
        payload: normalized,
        json,
        hash,
        dedupeKey: COALESCED_TYPES.has(type) ? type : hash,
        coalesced: COALESCED_TYPES.has(type),
    };
}

export function priorityFor(source = 'manual', explicit) {
    if (Number.isFinite(Number(explicit))) return Number(explicit);
    return { manual: 100, mcp: 100, cli: 100, precommit: 90, watcher: 50, startup: 10 }[source] ?? 50;
}

export function resourceClass(type) {
    if (TEST_TYPES.has(type)) return 'test';
    if (type === 'catalog_scan') return 'catalog';
    return 'general';
}

export function hardTimeoutMs(type) {
    const configured = Number(process.env.CODEINTEL_JOB_HARD_TIMEOUT_MS || 0);
    if (configured > 0) return configured;
    if (type === 'check_run') return 60 * 60 * 1000;
    if (type === 'catalog_scan') return 30 * 60 * 1000;
    return 2 * 60 * 60 * 1000;
}

export function newId(prefix = 'job') {
    return `${prefix}-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
}

export const COORDINATOR_LIMITS = Object.freeze({
    maxWorkers: Math.max(1, Number(process.env.CODEINTEL_COORDINATOR_WORKERS || 2)),
    testWorkers: Math.max(1, Number(process.env.CODEINTEL_COORDINATOR_TEST_WORKERS || 1)),
    leaseMs: Math.max(10_000, Number(process.env.CODEINTEL_COORDINATOR_LEASE_MS || 30_000)),
    idleMs: Math.max(250, Number(process.env.CODEINTEL_COORDINATOR_IDLE_MS || 2_000)),
});
