// Durable-менеджер тяжёлых L2-задач. Истина хранится в глобальном coordinator.db:
// enqueue атомарен, одинаковые запросы coalesce-ятся, а detached-процесс только будит
// короткоживущий drain-лидер. Один процесс на каждый вызов больше не создаётся.
import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    cancelStoredJob,
    coordinatorSnapshot,
    enqueueJob,
    finishStoredJob,
    getStoredJob,
    listStoredJobs,
    recoverExpiredJobs,
    updateStoredJobProgress,
} from '../coordinator/store.mjs';

const BIN = join(dirname(dirname(dirname(fileURLToPath(import.meta.url)))), 'bin', 'codeintel.mjs');
const TERMINAL = new Set(['done', 'error', 'cancelled']);

export function kickDrainWorker() {
    if (process.env.CODEINTEL_COORDINATOR_NO_KICK === '1') return null;
    try {
        const counts = coordinatorSnapshot().counts;
        if (!Number(counts.queued || 0) && !Number(counts.running || 0)) return null;
    } catch {
        // Если status-read не удался, drain всё равно полезен: он отдаст диагностируемый exit.
    }
    const child = spawn(process.execPath, [BIN, '__drain'], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
        env: { ...process.env },
    });
    child.unref();
    return child.pid;
}

export function startJob(root: string, type, payload: Record<string, any> = {}, options: Record<string, any> = {}) {
    const job = enqueueJob(root, type, payload, options);
    kickDrainWorker();
    return {
        jobId: job.jobId,
        status: job.status,
        deduplicated: !!job.deduplicated,
        coalescedCount: job.coalescedCount,
        poll: `codeintel job_status --root "${root}" --jobid ${job.jobId}`,
    };
}

export function getJob(root: string, id) {
    return getStoredJob(root, id);
}

export function listJobs(root: string) {
    return listStoredJobs(root);
}

// List views are orientation packets, not result transport. A completed reindex can carry
// thousands of changed ids/paths, so returning twenty full records can consume megabytes of
// agent context. The explicit job_status(jobId) path remains lossless.
export function jobSummary(job) {
    if (!job) return job;
    const { payload, result } = job;
    return {
        jobId: job.jobId,
        root: job.root,
        type: job.type,
        status: job.status,
        source: job.source,
        createdAt: job.createdAt,
        startedAt: job.startedAt,
        endedAt: job.endedAt,
        durationMs: job.durationMs,
        attempts: job.attempts,
        coalescedCount: job.coalescedCount,
        progress: job.progress,
        error: job.error,
        payloadKeys: payload && typeof payload === 'object' ? Object.keys(payload).sort() : [],
        hasResult: Boolean(result && typeof result === 'object' && Object.keys(result).length),
    };
}

export function listJobSummaries(root: string, { limit = 10 }: { limit?: number } = {}) {
    return listStoredJobs(root, { limit }).map(jobSummary);
}

// Fenced completion: late/orphan worker cannot overwrite a newer attempt.
export function finishJob(_root, id, { status, result, error, leaseToken }: { status: string; result?: Record<string, any>; error?: string; leaseToken: string }) {
    if (!leaseToken) return false;
    return finishStoredJob(id, leaseToken, { status, result, error });
}

export function updateJobProgress(id, leaseToken: string, progress) {
    if (!leaseToken) return false;
    return updateStoredJobProgress(id, leaseToken, progress);
}

export function cancelJob(root: string, id) {
    return cancelStoredJob(root, id);
}

export function coordinatorStatus() {
    return coordinatorSnapshot();
}

export function recoverJobs(options) {
    const recovered = recoverExpiredJobs(options);
    if (recovered) kickDrainWorker();
    return recovered;
}

export async function waitForJob(root: string, id, { timeoutMs = 30 * 60 * 1000, pollMs = 100 }: { timeoutMs?: number; pollMs?: number } = {}) {
    const started = Date.now();
    for (;;) {
        const job = getJob(root, id);
        if (!job) throw new Error(`job not found: ${id}`);
        if (TERMINAL.has(job.status)) return job;
        if (Date.now() - started > timeoutMs) throw new Error(`job wait timeout: ${id}`);
        await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
}
