import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { log } from '../core/log.mjs';
import { COORDINATOR_LIMITS } from './policy.mjs';
import {
    attachWorker,
    claimNextJob,
    coordinatorSnapshot,
    failOrRetryJob,
    getStoredJob,
    heartbeatCoordinatorLock,
    heartbeatJob,
    recoverExpiredJobs,
    releaseCoordinatorLock,
    tryAcquireCoordinatorLock,
} from './store.mjs';

const BIN = join(dirname(dirname(dirname(fileURLToPath(import.meta.url)))), 'bin', 'codeintel.mjs');
const LOCK_NAME = 'drain-leader';
const TERMINAL = new Set(['done', 'error', 'cancelled']);

function delay(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function runDrain(options: Record<string, any> = {}) {
    const limits = { ...COORDINATOR_LIMITS, ...options };
    const owner = `${process.pid}:${randomUUID()}`;
    if (!tryAcquireCoordinatorLock(LOCK_NAME, owner, { leaseMs: limits.leaseMs })) return { leader: false };

    const active = new Map();
    let stopping = false;
    let idleSince = null;
    let started = 0;
    const stop = () => { stopping = true; };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);

    const heartbeat = setInterval(() => {
        if (!heartbeatCoordinatorLock(LOCK_NAME, owner, { leaseMs: limits.leaseMs })) stopping = true;
        for (const entry of active.values()) heartbeatJob(entry.job.jobId, entry.job.leaseToken, { leaseMs: limits.leaseMs });
    }, Math.max(1_000, Math.floor(limits.leaseMs / 3)));
    heartbeat.unref?.();

    const launch = (job) => {
        const args = ['__job', '--jobid', job.jobId, '--lease-token', job.leaseToken];
        const child = spawn(process.execPath, [BIN, ...args], {
            detached: false,
            stdio: 'ignore',
            windowsHide: true,
            env: { ...process.env },
        });
        const entry = { job, child, termAt: null as number | null, forceSent: false };
        active.set(job.jobId, entry);
        started++;
        if (!attachWorker(job.jobId, job.leaseToken, child.pid)) {
            if (child.kill()) entry.termAt = Date.now();
        }
        child.once('error', (error) => {
            failOrRetryJob(job.jobId, job.leaseToken, `worker spawn failed: ${error.message}`);
        });
        child.once('close', (code, signal) => {
            active.delete(job.jobId);
            const current = getStoredJob(job.root, job.jobId);
            if (current && !TERMINAL.has(current.status)) {
                failOrRetryJob(job.jobId, job.leaseToken, `worker exited before completion (code=${code}, signal=${signal || 'none'})`);
            }
        });
    };

    try {
        recoverExpiredJobs({ leaseMs: limits.leaseMs });
        while (!stopping || active.size > 0) {
            const now = Date.now();
            if ([...active.values()].some(({ job }) => job.hardDeadline != null && job.hardDeadline <= now)) {
                recoverExpiredJobs({ now, leaseMs: limits.leaseMs });
            }
            for (const entry of active.values()) {
                const current = getStoredJob(entry.job.root, entry.job.jobId);
                if (current && TERMINAL.has(current.status) && !entry.forceSent) {
                    if ((entry.job.hardDeadline != null && entry.job.hardDeadline <= now)
                        || (entry.termAt !== null && now - entry.termAt >= 1000)) {
                        entry.forceSent = entry.child.kill('SIGKILL');
                    } else if (entry.termAt === null && entry.child.kill('SIGTERM')) {
                        entry.termAt = now;
                    }
                }
            }
            let claimed = false;
            if (!stopping) {
                while (active.size < limits.maxWorkers) {
                    const job = claimNextJob(owner, {
                        leaseMs: limits.leaseMs,
                        maxWorkers: limits.maxWorkers,
                        testWorkers: limits.testWorkers,
                    });
                    if (!job) break;
                    launch(job);
                    claimed = true;
                }
            }

            const snapshot = coordinatorSnapshot();
            const queued = Number(snapshot.counts.queued || 0);
            const running = Number(snapshot.counts.running || 0);
            if (!claimed && active.size === 0 && queued === 0 && running === 0) {
                idleSince ??= Date.now();
                if (Date.now() - idleSince >= limits.idleMs) break;
            } else {
                idleSince = null;
            }
            await delay(100);
        }
        return { leader: true, started, snapshot: coordinatorSnapshot() };
    } finally {
        clearInterval(heartbeat);
        releaseCoordinatorLock(LOCK_NAME, owner);
        process.removeListener('SIGINT', stop);
        process.removeListener('SIGTERM', stop);
        log.debug('coordinator drain stopped', { owner, started });
    }
}
