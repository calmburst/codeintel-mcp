import { existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { openDb } from '../core/db.mjs';
import { coordinatorDbPath, projectDir } from '../core/paths.mjs';
import { canonicalRoot, hardTimeoutMs, mergePayload, newId, payloadIdentity, priorityFor, resourceClass } from './policy.mjs';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS jobs (
    job_id TEXT PRIMARY KEY,
    root_path TEXT NOT NULL,
    root_key TEXT NOT NULL,
    type TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    payload_hash TEXT NOT NULL,
    dedupe_key TEXT NOT NULL,
    source TEXT NOT NULL,
    priority INTEGER NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('queued','running','done','error','cancelled')),
    created_at INTEGER NOT NULL,
    available_at INTEGER NOT NULL,
    started_at INTEGER,
    ended_at INTEGER,
    updated_at INTEGER NOT NULL,
    last_requested_at INTEGER NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    max_attempts INTEGER NOT NULL DEFAULT 2,
    coalesced_count INTEGER NOT NULL DEFAULT 0,
    lease_token TEXT,
    lease_until INTEGER,
    worker_pid INTEGER,
    worker_started_at INTEGER,
    hard_deadline INTEGER,
    progress_json TEXT,
    result_json TEXT,
    error_text TEXT
);
CREATE INDEX IF NOT EXISTS idx_jobs_ready ON jobs(status, available_at, priority DESC, created_at);
CREATE INDEX IF NOT EXISTS idx_jobs_root_active ON jobs(root_key, status, started_at);
CREATE INDEX IF NOT EXISTS idx_jobs_exact ON jobs(root_key, type, payload_hash, status);
CREATE UNIQUE INDEX IF NOT EXISTS uq_jobs_queued_dedupe ON jobs(root_key, type, dedupe_key) WHERE status='queued';
CREATE TABLE IF NOT EXISTS job_root_bindings (
    job_id TEXT PRIMARY KEY REFERENCES jobs(job_id) ON DELETE CASCADE,
    identity TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS coordinator_locks (
    lock_name TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL,
    pid INTEGER NOT NULL,
    acquired_at INTEGER NOT NULL,
    heartbeat_at INTEGER NOT NULL,
    lease_until INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS resource_leases (
    resource TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL,
    pid INTEGER NOT NULL,
    acquired_at INTEGER NOT NULL,
    lease_until INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS legacy_imports (
    root_key TEXT PRIMARY KEY,
    imported_at INTEGER NOT NULL
);`;

const schemaReady = new Set();

export function isTransientCoordinatorDbError(error) {
    const detail = [error?.code, error?.cause?.code, error?.message, error?.cause?.message]
        .filter(Boolean)
        .join(' ');
    return /locked|busy|locking protocol|SQLITE_PROTOCOL/i.test(detail);
}

export function openCoordinatorDb() {
    const path = coordinatorDbPath();
    const parent = dirname(path);
    if (!existsSync(parent)) mkdirSync(parent, { recursive: true });
    const wait = new Int32Array(new SharedArrayBuffer(4));
    for (let attempt = 0; ; attempt++) {
        let db;
        try {
            db = openDb(path, { create: true, vec: false });
            if (!schemaReady.has(path)) {
                tx(db, () => {
                    db.exec(SCHEMA);
                    const columns = new Set(db.prepare('PRAGMA table_info(jobs)').all().map((row) => row.name));
                    if (!columns.has('hard_deadline')) db.exec('ALTER TABLE jobs ADD COLUMN hard_deadline INTEGER');
                    if (!columns.has('progress_json')) db.exec('ALTER TABLE jobs ADD COLUMN progress_json TEXT');
                });
                schemaReady.add(path);
            }
            return db;
        } catch (error) {
            try { db?.close(); } catch { /* best effort */ }
            if (!isTransientCoordinatorDbError(error) || attempt >= 40) throw error;
            Atomics.wait(wait, 0, 0, Math.min(250, 10 + attempt * 10));
        }
    }
}

function openCoordinatorReadDb() {
    const path = coordinatorDbPath();
    // На первом запуске создаём схему обычным путём; существующая БД для status/snapshot
    // открывается read-only, без journal_mode/schema write-lock на горячем пути.
    if (!existsSync(path)) return openCoordinatorDb();
    return openDb(path, { readonly: true, vec: false });
}

function tx(db, fn) {
    db.exec('BEGIN IMMEDIATE');
    try {
        const value = fn();
        db.exec('COMMIT');
        return value;
    } catch (error) {
        try { db.exec('ROLLBACK'); } catch { /* transaction already closed */ }
        throw error;
    }
}

const DEFAULT_JSON = Symbol('default-json');
function json(value, fallback = DEFAULT_JSON) {
    const empty = fallback === DEFAULT_JSON ? {} : fallback;
    if (value === null || value === undefined || value === '') return empty;
    try { return JSON.parse(value); } catch { return empty; }
}

function pidAlive(pid) {
    if (!pid) return false;
    try { process.kill(Number(pid), 0); return true; }
    catch (error) { return error?.code === 'EPERM'; }
}

function toExternal(row) {
    if (!row) return null;
    return {
        jobId: row.job_id,
        root: row.root_path,
        type: row.type,
        status: row.status,
        source: row.source,
        priority: row.priority,
        createdAt: row.created_at,
        queuedAt: row.created_at,
        startedAt: row.started_at,
        endedAt: row.ended_at,
        updatedAt: row.updated_at,
        durationMs: row.ended_at && row.started_at ? row.ended_at - row.started_at : undefined,
        attempts: row.attempts,
        maxAttempts: row.max_attempts,
        coalescedCount: row.coalesced_count,
        leaseUntil: row.lease_until,
        hardDeadline: row.hard_deadline,
        workerPid: row.worker_pid,
        payload: json(row.payload_json),
        progress: json(row.progress_json, undefined),
        result: json(row.result_json, undefined),
        error: row.error_text || undefined,
    };
}

function ensureLegacyImported(db, rootPath: string, rootKey, now = Date.now()) {
    if (db.prepare('SELECT 1 FROM legacy_imports WHERE root_key=?').get(rootKey)) return;
    const dir = join(projectDir(rootPath), 'jobs');
    if (existsSync(dir)) {
        for (const file of readdirSync(dir).filter((name) => name.endsWith('.json'))) {
            let legacy;
            try { legacy = JSON.parse(readFileSync(join(dir, file), 'utf8')); }
            catch { continue; }
            if (!legacy?.jobId || !legacy?.type) continue;
            const identity = payloadIdentity(legacy.type, legacy.payload || {});
            const wasRunning = legacy.status === 'running' || legacy.status === 'queued';
            const status = wasRunning ? 'error' : ['done', 'error', 'cancelled'].includes(legacy.status) ? legacy.status : 'error';
            const created = Number(legacy.startedAt || legacy.createdAt || now);
            const ended = Number(legacy.endedAt || (status === 'done' ? created : now));
            const error = wasRunning ? 'legacy worker state unavailable; interrupted during coordinator migration' : legacy.error;
            db.prepare(`INSERT OR IGNORE INTO jobs(
                job_id,root_path,root_key,type,payload_json,payload_hash,dedupe_key,source,priority,status,
                created_at,available_at,started_at,ended_at,updated_at,last_requested_at,attempts,max_attempts,
                coalesced_count,result_json,error_text
            ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
                legacy.jobId, rootPath, rootKey, legacy.type, identity.json, identity.hash, identity.dedupeKey,
                'legacy', 0, status, created, created, created, ended, ended, created, 1, 1, 0,
                legacy.result === undefined ? null : JSON.stringify(legacy.result), error || null,
            );
        }
    }
    db.prepare('INSERT OR REPLACE INTO legacy_imports(root_key,imported_at) VALUES(?,?)').run(rootKey, now);
}

function findRunningCoverage(db, rootKey, type, identity, now) {
    const exact = db.prepare("SELECT * FROM jobs WHERE root_key=? AND type=? AND status='running' AND payload_hash=? AND (hard_deadline IS NULL OR hard_deadline>?) ORDER BY started_at LIMIT 1")
        .get(rootKey, type, identity.hash, now);
    if (exact) return exact;
    if (type === 'reindex' && !identity.payload.full) {
        const rows = db.prepare("SELECT * FROM jobs WHERE root_key=? AND type='reindex' AND status='running' AND (hard_deadline IS NULL OR hard_deadline>?)").all(rootKey, now);
        return rows.find((row) => {
            const running = json(row.payload_json);
            const requested = identity.payload;
            const coversEmbedding = requested.noEmbed || (!running.noEmbed
                && (running.limit == null || (requested.limit != null && running.limit >= requested.limit)));
            return running.full && coversEmbedding && (requested.noChecks || !running.noChecks);
        }) || null;
    }
    return null;
}

export function enqueueJob(root: string, type, payload: Record<string, any> = {}, options: Record<string, any> = {}) {
    const source = options.source || 'manual';
    const { rootPath, rootKey, identity: rootIdentity } = canonicalRoot(root, { directory: source === 'mcp' || source === 'watcher' || Boolean(options.rootIdentity) });
    if (options.rootIdentity && options.rootIdentity !== rootIdentity) throw new Error('project changed before enqueue');
    const priority = priorityFor(source, options.priority);
    const maxAttempts = Math.max(1, Number(options.maxAttempts || 2));
    const now = Number(options.now || Date.now());
    const identity = payloadIdentity(type, payload);
    const db = openCoordinatorDb();
    try {
        ensureLegacyImported(db, rootPath, rootKey, now);
        return tx(db, () => {
            let queued = db.prepare("SELECT * FROM jobs WHERE root_key=? AND type=? AND dedupe_key=? AND status='queued' LIMIT 1")
                .get(rootKey, type, identity.dedupeKey);
            if (queued && rootIdentity) {
                const binding = db.prepare('SELECT identity FROM job_root_bindings WHERE job_id=?').get(queued.job_id);
                if (!binding && queued.source !== 'mcp' && queued.source !== 'watcher') {
                    // Keep the older local job independent; it has no proof of this directory identity.
                    db.prepare("UPDATE jobs SET dedupe_key=dedupe_key || ':retry:' || job_id WHERE job_id=?").run(queued.job_id);
                    queued = null;
                } else if (binding?.identity !== rootIdentity) {
                    db.prepare("UPDATE jobs SET status='error',error_text=?,ended_at=?,updated_at=? WHERE job_id=?")
                        .run('project registration changed; queued job fenced', now, now, queued.job_id);
                    queued = null;
                }
            }
            queued ??= db.prepare(`SELECT * FROM jobs WHERE root_key=? AND type=? AND status='queued'
                    AND dedupe_key=(? || ':retry:' || job_id)
                    AND (? IS NULL OR EXISTS (SELECT 1 FROM job_root_bindings b WHERE b.job_id=jobs.job_id AND b.identity=?))
                    ORDER BY created_at,job_id LIMIT 1`).get(rootKey, type, identity.dedupeKey, rootIdentity ?? null, rootIdentity ?? null);
            if (queued) {
                if (rootIdentity) {
                    const binding = db.prepare('SELECT identity FROM job_root_bindings WHERE job_id=?').get(queued.job_id);
                    if (!binding) db.prepare('INSERT INTO job_root_bindings(job_id,identity) VALUES(?,?)').run(queued.job_id, rootIdentity);
                }
                const merged = identity.coalesced ? mergePayload(type, json(queued.payload_json), identity.payload) : identity.payload;
                const mergedIdentity = payloadIdentity(type, merged);
                db.prepare(`UPDATE jobs SET payload_json=?,payload_hash=?,priority=MAX(priority,?),updated_at=?,
                    last_requested_at=?,coalesced_count=coalesced_count+1 WHERE job_id=?`).run(
                    mergedIdentity.json, mergedIdentity.hash, priority, now, now, queued.job_id,
                );
                const row = db.prepare('SELECT * FROM jobs WHERE job_id=?').get(queued.job_id);
                return { ...toExternal(row), deduplicated: true };
            }

            const running = findRunningCoverage(db, rootKey, type, identity, Number(options.now ?? Date.now()));
            if (running && (!rootIdentity || db.prepare('SELECT identity FROM job_root_bindings WHERE job_id=?')
                .get(running.job_id)?.identity === rootIdentity)) {
                db.prepare('UPDATE jobs SET priority=MAX(priority,?),last_requested_at=?,coalesced_count=coalesced_count+1 WHERE job_id=?')
                    .run(priority, now, running.job_id);
                return { ...toExternal(db.prepare('SELECT * FROM jobs WHERE job_id=?').get(running.job_id)), deduplicated: true };
            }

            const jobId = options.jobId || newId(type);
            db.prepare(`INSERT INTO jobs(
                job_id,root_path,root_key,type,payload_json,payload_hash,dedupe_key,source,priority,status,
                created_at,available_at,updated_at,last_requested_at,max_attempts
            ) VALUES(?,?,?,?,?,?,?,?,?,'queued',?,?,?,?,?)`).run(
                jobId, rootPath, rootKey, type, identity.json, identity.hash, identity.dedupeKey,
                source, priority, now, now, now, now, maxAttempts,
            );
            if (rootIdentity) db.prepare('INSERT INTO job_root_bindings(job_id,identity) VALUES(?,?)').run(jobId, rootIdentity);
            return { ...toExternal(db.prepare('SELECT * FROM jobs WHERE job_id=?').get(jobId)), deduplicated: false };
        });
    } finally { db.close(); }
}

export function getStoredJob(root: string, jobId: string) {
    const { rootPath, rootKey } = canonicalRoot(root);
    const db = openCoordinatorDb();
    try {
        ensureLegacyImported(db, rootPath, rootKey);
        return toExternal(db.prepare('SELECT * FROM jobs WHERE root_key=? AND job_id=?').get(rootKey, jobId));
    } finally { db.close(); }
}

export function listStoredJobs(root: string, { limit = 100 }: { limit?: number } = {}) {
    const { rootPath, rootKey } = canonicalRoot(root);
    const db = openCoordinatorDb();
    try {
        ensureLegacyImported(db, rootPath, rootKey);
        return db.prepare('SELECT * FROM jobs WHERE root_key=? ORDER BY created_at DESC LIMIT ?').all(rootKey, Number(limit)).map(toExternal);
    } finally { db.close(); }
}

export function hasPendingJobs(): boolean {
    const db = openCoordinatorReadDb();
    try {
        return !!db.prepare("SELECT 1 FROM jobs WHERE status IN ('queued','running') LIMIT 1").get();
    } finally { db.close(); }
}

export function coordinatorSnapshot() {
    const db = openCoordinatorReadDb();
    try {
        const counts = Object.fromEntries(db.prepare('SELECT status,COUNT(*) count FROM jobs GROUP BY status').all().map((r) => [r.status, Number(r.count)]));
        const running = db.prepare("SELECT root_path,type,job_id,worker_pid,lease_until FROM jobs WHERE status='running' ORDER BY started_at").all();
        const lock = db.prepare("SELECT owner_id,pid,heartbeat_at,lease_until FROM coordinator_locks WHERE lock_name='drain-leader'").get();
        const leader = lock && lock.lease_until > Date.now() && pidAlive(lock.pid)
            ? { ownerId: lock.owner_id, pid: lock.pid, heartbeatAt: lock.heartbeat_at, leaseUntil: lock.lease_until }
            : null;
        return { counts, running, leader };
    } finally { db.close(); }
}

function requeueInTx(db, row, now, reason) {
    const backoff = Math.min(30_000, 1_000 * Math.max(1, row.attempts));
    // Both callers keep their original job IDs, payloads and remaining attempts.
    db.prepare(`UPDATE jobs SET
        dedupe_key=CASE WHEN EXISTS (
            SELECT 1 FROM jobs AS q WHERE q.root_key=jobs.root_key AND q.type=jobs.type
                AND q.dedupe_key=jobs.dedupe_key AND q.status='queued'
        ) THEN dedupe_key || ':retry:' || job_id ELSE dedupe_key END,
        status='queued',available_at=?,updated_at=?,error_text=?,lease_token=NULL,
        lease_until=NULL,worker_pid=NULL,worker_started_at=NULL,hard_deadline=NULL
        WHERE job_id=? AND status='running'`).run(now + backoff, now, reason, row.job_id);
}

function recoverExpiredInTx(db, now, leaseMs) {
    const stale = db.prepare(`SELECT * FROM jobs WHERE status='running'
        AND ((lease_until IS NULL OR lease_until < ?) OR (hard_deadline IS NOT NULL AND hard_deadline <= ?))`).all(now, now);
    for (const row of stale) {
        if (row.hard_deadline && row.hard_deadline <= now) {
            db.prepare(`UPDATE jobs SET status='error',ended_at=?,updated_at=?,lease_token=NULL,lease_until=NULL,
                worker_pid=NULL,worker_started_at=NULL,hard_deadline=NULL,error_text=? WHERE job_id=?`).run(
                now, now, 'job hard timeout reached; worker fenced', row.job_id,
            );
            continue;
        }
        if (row.worker_pid && pidAlive(row.worker_pid)) {
            db.prepare('UPDATE jobs SET lease_until=?,updated_at=? WHERE job_id=?').run(now + leaseMs, now, row.job_id);
            continue;
        }
        if (row.attempts < row.max_attempts) {
            requeueInTx(db, row, now, 'worker lease expired; queued for recovery');
        } else {
            db.prepare(`UPDATE jobs SET status='error',ended_at=?,updated_at=?,lease_token=NULL,lease_until=NULL,
                worker_pid=NULL,worker_started_at=NULL,hard_deadline=NULL,error_text=? WHERE job_id=?`).run(
                now, now, 'worker lease expired; retry limit reached', row.job_id,
            );
        }
    }
    return stale.length;
}

export function recoverExpiredJobs({ now = Date.now(), leaseMs = 30_000 }: { now?: number; leaseMs?: number } = {}) {
    const db = openCoordinatorDb();
    try { return tx(db, () => recoverExpiredInTx(db, Number(now), Number(leaseMs))); }
    finally { db.close(); }
}

export function claimNextJob(ownerId: string, { pid = process.pid, now = Date.now(), leaseMs = 30_000, maxWorkers = 2, testWorkers = 1 }: { pid?: number; now?: number; leaseMs?: number; maxWorkers?: number; testWorkers?: number } = {}) {
    const db = openCoordinatorDb();
    try {
        return tx(db, () => {
            recoverExpiredInTx(db, Number(now), Number(leaseMs));
            const running = db.prepare("SELECT root_key,type FROM jobs WHERE status='running'").all();
            if (running.length >= maxWorkers) return null;
            const busyRoots = new Set(running.map((r) => r.root_key));
            const testCount = running.filter((r) => resourceClass(r.type) === 'test').length;
            const catalogCount = running.filter((r) => resourceClass(r.type) === 'catalog').length;
            const candidates = db.prepare(`SELECT * FROM jobs WHERE status='queued' AND available_at<=?
                ORDER BY (priority + MAX((?-created_at)/60000,0)) DESC, created_at ASC`).iterate(now, now);
            let row;
            for (const candidate of candidates) {
                if (busyRoots.has(candidate.root_key)) continue;
                const cls = resourceClass(candidate.type);
                if (cls === 'test' && testCount >= testWorkers) continue;
                if (cls === 'catalog' && catalogCount >= 1) continue;
                row = candidate;
                break;
            }
            if (!row) return null;
            const token = newId('lease');
            const changed = db.prepare(`UPDATE jobs SET status='running',started_at=COALESCE(started_at,?),updated_at=?,attempts=attempts+1,
                lease_token=?,lease_until=?,worker_pid=NULL,worker_started_at=NULL,hard_deadline=?,error_text=NULL
                ,progress_json=NULL
                WHERE job_id=? AND status='queued'`).run(
                    now, now, token, Number(now) + Number(leaseMs), Number(now) + hardTimeoutMs(row.type), row.job_id,
                );
            if (Number(changed.changes) !== 1) return null;
            const claimed = db.prepare('SELECT * FROM jobs WHERE job_id=?').get(row.job_id);
            return { ...toExternal(claimed), leaseToken: token, ownerId, claimedByPid: pid };
        });
    } finally { db.close(); }
}

export function attachWorker(jobId: string, leaseToken: string, pid, now = Date.now()) {
    const db = openCoordinatorDb();
    try {
        const r = db.prepare(`UPDATE jobs SET worker_pid=?,worker_started_at=?,updated_at=?
            WHERE job_id=? AND status='running' AND lease_token=?`).run(Number(pid), Number(now), Number(now), jobId, leaseToken);
        return Number(r.changes) === 1;
    } finally { db.close(); }
}

export function heartbeatJob(jobId: string, leaseToken: string, { now = Date.now(), leaseMs = 30_000 }: { now?: number; leaseMs?: number } = {}) {
    const db = openCoordinatorDb();
    try {
        const r = db.prepare(`UPDATE jobs SET lease_until=?,updated_at=? WHERE job_id=? AND status='running' AND lease_token=?`)
            .run(Number(now) + Number(leaseMs), Number(now), jobId, leaseToken);
        return Number(r.changes) === 1;
    } finally { db.close(); }
}

export function updateStoredJobProgress(jobId: string, leaseToken: string, progress, now = Date.now()) {
    const db = openCoordinatorDb();
    try {
        const r = db.prepare(`UPDATE jobs SET progress_json=?,updated_at=?
            WHERE job_id=? AND status='running' AND lease_token=?`)
            .run(JSON.stringify(progress || {}), Number(now), jobId, leaseToken);
        return Number(r.changes) === 1;
    } finally { db.close(); }
}

export function finishStoredJob(jobId: string, leaseToken: string, { status = 'done', result, error }: { status?: string; result?: Record<string, any>; error?: unknown } = {}, now?: number) {
    if (!['done', 'error', 'cancelled'].includes(status)) throw new Error(`terminal status required, got ${status}`);
    const resultJson = result === undefined ? null : JSON.stringify(result);
    const db = openCoordinatorDb();
    try {
        return tx(db, () => {
            const statement = db.prepare(`WITH clock(at) AS (SELECT COALESCE(?,CAST(unixepoch('subsec')*1000 AS INTEGER)))
            UPDATE jobs SET status=?,ended_at=(SELECT at FROM clock),updated_at=(SELECT at FROM clock),result_json=?,error_text=?,
            lease_token=NULL,lease_until=NULL,worker_pid=NULL,worker_started_at=NULL,hard_deadline=NULL
            WHERE job_id=? AND status='running' AND lease_token=? AND (hard_deadline IS NULL OR hard_deadline>(SELECT at FROM clock))`);
            const r = statement.run(
                now == null ? null : Number(now), status, resultJson, error || null, jobId, leaseToken,
            );
            return Number(r.changes) === 1;
        });
    } finally { db.close(); }
}

export function failOrRetryJob(jobId: string, leaseToken: string, error, { now }: { now?: number } = {}) {
    const db = openCoordinatorDb();
    try {
        return tx(db, () => {
            const row = db.prepare("SELECT * FROM jobs WHERE job_id=? AND status='running' AND lease_token=?").get(jobId, leaseToken);
            if (!row) return false;
            const at = Number(now ?? Date.now());
            const timedOut = row.hard_deadline != null && row.hard_deadline <= at;
            if (!timedOut && row.attempts < row.max_attempts) {
                requeueInTx(db, row, at, String(error));
            } else {
                db.prepare(`UPDATE jobs SET status='error',ended_at=?,updated_at=?,error_text=?,lease_token=NULL,
                    lease_until=NULL,worker_pid=NULL,worker_started_at=NULL,hard_deadline=NULL WHERE job_id=?`).run(
                    at, at, timedOut ? 'job hard timeout reached; worker fenced' : String(error), jobId,
                );
            }
            return true;
        });
    } finally { db.close(); }
}

export function getJobForWorker(jobId: string, leaseToken: string, now = Date.now()) {
    const db = openCoordinatorDb();
    try {
        const row = db.prepare("SELECT * FROM jobs WHERE job_id=? AND status='running' AND lease_token=? AND (hard_deadline IS NULL OR hard_deadline>?)").get(jobId, leaseToken, now);
        if (!row) return null;
        const binding = db.prepare('SELECT identity FROM job_root_bindings WHERE job_id=?').get(jobId);
        return { ...toExternal(row), rootIdentity: binding?.identity ?? null, leaseToken };
    } finally { db.close(); }
}

export function cancelStoredJob(root: string, jobId: string, now = Date.now()) {
    const { rootKey } = canonicalRoot(root);
    const db = openCoordinatorDb();
    try {
        const r = db.prepare(`UPDATE jobs SET status='cancelled',ended_at=?,updated_at=?,lease_token=NULL,lease_until=NULL,
            worker_pid=NULL,worker_started_at=NULL,hard_deadline=NULL WHERE root_key=? AND job_id=? AND status='queued'`).run(now, now, rootKey, jobId);
        return Number(r.changes) === 1;
    } finally { db.close(); }
}

export function tryAcquireCoordinatorLock(lockName, ownerId: string, { pid = process.pid, now = Date.now(), leaseMs = 30_000 }: { pid?: number; now?: number; leaseMs?: number } = {}) {
    const db = openCoordinatorDb();
    try {
        return tx(db, () => {
            const row = db.prepare('SELECT * FROM coordinator_locks WHERE lock_name=?').get(lockName);
            if (row && row.owner_id !== ownerId && row.lease_until > now && pidAlive(row.pid)) return false;
            db.prepare(`INSERT INTO coordinator_locks(lock_name,owner_id,pid,acquired_at,heartbeat_at,lease_until)
                VALUES(?,?,?,?,?,?) ON CONFLICT(lock_name) DO UPDATE SET owner_id=excluded.owner_id,pid=excluded.pid,
                acquired_at=excluded.acquired_at,heartbeat_at=excluded.heartbeat_at,lease_until=excluded.lease_until`).run(
                lockName, ownerId, Number(pid), Number(now), Number(now), Number(now) + Number(leaseMs),
            );
            return true;
        });
    } finally { db.close(); }
}

export function heartbeatCoordinatorLock(lockName, ownerId: string, { now = Date.now(), leaseMs = 30_000 }: { now?: number; leaseMs?: number } = {}) {
    const db = openCoordinatorDb();
    try {
        const r = db.prepare('UPDATE coordinator_locks SET heartbeat_at=?,lease_until=? WHERE lock_name=? AND owner_id=?')
            .run(Number(now), Number(now) + Number(leaseMs), lockName, ownerId);
        return Number(r.changes) === 1;
    } finally { db.close(); }
}

export function releaseCoordinatorLock(lockName, ownerId: string) {
    const db = openCoordinatorDb();
    try { return Number(db.prepare('DELETE FROM coordinator_locks WHERE lock_name=? AND owner_id=?').run(lockName, ownerId).changes) === 1; }
    finally { db.close(); }
}

export function tryAcquireResource(resource, ownerId: string, { pid = process.pid, now = Date.now(), leaseMs = 2 * 60 * 60 * 1000 }: { pid?: number; now?: number; leaseMs?: number } = {}) {
    const db = openCoordinatorDb();
    try {
        return tx(db, () => {
            const row = db.prepare('SELECT * FROM resource_leases WHERE resource=?').get(resource);
            if (row && row.owner_id !== ownerId && pidAlive(row.pid)) return false;
            db.prepare(`INSERT INTO resource_leases(resource,owner_id,pid,acquired_at,lease_until) VALUES(?,?,?,?,?)
                ON CONFLICT(resource) DO UPDATE SET owner_id=excluded.owner_id,pid=excluded.pid,
                acquired_at=excluded.acquired_at,lease_until=excluded.lease_until`).run(
                resource, ownerId, Number(pid), Number(now), Number(now) + Number(leaseMs),
            );
            return true;
        });
    } finally { db.close(); }
}

export function releaseResource(resource, ownerId: string) {
    const db = openCoordinatorDb();
    try { return Number(db.prepare('DELETE FROM resource_leases WHERE resource=? AND owner_id=?').run(resource, ownerId).changes) === 1; }
    finally { db.close(); }
}

export { toExternal as storedRowToExternal };
