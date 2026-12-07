// Команды слоя проверок. M5: check_status (L0), cache_invalidate. M6: L2 (jobId, не блокируют).
import { checkStatusL0 } from '../checks/policy.mjs';
import { statusSummary, invalidate } from '../checks/cache.mjs';
import { startJob, getJob, listJobSummaries, finishJob, updateJobProgress, coordinatorStatus, cancelJob } from '../checks/jobManager.mjs';
import { runJobWork } from '../checks/l2runners.mjs';
import { log } from '../core/log.mjs';
import { loadConfig } from '../core/config.mjs';
import { canonicalProjectRoot } from '../core/paths.mjs';
import { getJobForWorker } from '../coordinator/store.mjs';
import { runDrain } from '../coordinator/drain.mjs';
import { changedFiles } from './agentCmd.mjs';

function changedFrom(root: string, opts) {
    return changedFiles(root, {
        scope: opts.base ? 'range' : 'uncommitted',
        range: opts.base,
        changed: opts.changed,
    });
}

export function registerCheckCommands(define) {
    define('check_status', {
        describe: 'L0: нормализованная диагностика из кеша (<100мс, без запуска процессов)',
        run: ({ root, cfg, opts, positional }) => {
            const target = opts.target || positional[0];
            return target ? checkStatusL0(root, cfg, target) : statusSummary(root, cfg, { limit: opts.limit == null ? 100 : Number(opts.limit) });
        },
    });

    define('cache_invalidate', {
        describe: 'ручная инвалидация check_cache (§8.4) по --target или целиком',
        run: ({ root, cfg, opts }) => invalidate(root, cfg, { target: opts.target }),
    });

    // L2 — тяжёлые, возвращают jobId немедленно, работа в detached-процессе (НЕ блокирует, R12).
    define('check_run', {
        describe: 'L2: полный prettier→eslint→tsc по целям, jobId',
        run: ({ root, opts }) => startJob(root, 'check_run', { targets: opts.target ? [opts.target] : changedFrom(root, opts) }, { source: 'cli' }),
    });
    define('test_affected', {
        describe: 'L2: affected-тесты (func-граф + coverage), jobId',
        run: ({ root, opts }) => startJob(root, 'test_affected', { changedFiles: changedFrom(root, opts), changedSymbols: opts.symbols ? String(opts.symbols).split(',') : [] }, { source: 'cli' }),
    });
    define('test_full', { describe: 'L2: полный сьют, jobId', run: ({ root }) => startJob(root, 'test_full', {}, { source: 'cli' }) });
    define('build', { describe: 'L2: next build (apps/web) + tsc пакетов, jobId', run: ({ root }) => startJob(root, 'build', {}, { source: 'cli' }) });
    define('e2e', { describe: 'L2: Playwright, jobId', run: ({ root, opts }) => startJob(root, 'e2e', { script: opts.script }, { source: 'cli' }) });
    define('coverage', {
        describe: 'L2: построить coverage-matrix (тест→покрытые функции), jobId',
        run: ({ root, opts }) => startJob(root, 'coverage', { testFiles: opts.tests ? String(opts.tests).split(',') : undefined }, { source: 'cli' }),
    });

    define('job_status', {
        describe: 'статус L2-задачи по --jobid (или список последних)',
        run: ({ root, opts }) => (opts.jobid ? getJob(root, opts.jobid) || { error: 'нет такой задачи' } : { jobs: listJobSummaries(root) }),
    });

    define('job_cancel', {
        describe: 'отменить ещё не стартовавшую L2-задачу по --jobid',
        run: ({ root, opts }) => ({ cancelled: !!opts.jobid && cancelJob(root, opts.jobid) }),
    });

    define('coordinator_status', {
        describe: 'сводка durable-очереди по всем проектам',
        run: () => coordinatorStatus(),
    });

    // Внутренний воркер detached-задачи (не для прямого вызова агентом).
    define('__job', {
        describe: '(internal) исполнитель L2-задачи по jobId',
        run: async ({ opts }) => {
            const job = getJobForWorker(opts.jobid, opts['lease-token']);
            if (!job) throw new Error(`job lease is not active: ${opts.jobid}`);
            try {
                if (job.hardDeadline != null && job.hardDeadline <= Date.now()) throw new Error('job hard deadline expired');
                if ((job.source === 'mcp' || job.source === 'watcher' || job.rootIdentity) &&
                    canonicalProjectRoot(job.root, { directory: true }).identity !== job.rootIdentity) {
                    throw new Error('job project registration is missing or changed; submit a new job');
                }
                const cfg = loadConfig(job.root);
                const result = await runJobWork(job.root, cfg, job.type, job.payload, {
                    jobId: job.jobId,
                    deadline: job.hardDeadline,
                    onProgress: (progress) => updateJobProgress(job.jobId, opts['lease-token'], progress),
                });
                finishJob(job.root, job.jobId, { status: 'done', result, leaseToken: opts['lease-token'] });
            } catch (e) {
                log.error('job', job.jobId, e);
                finishJob(job.root, job.jobId, { status: 'error', error: e.message, leaseToken: opts['lease-token'] });
            }
            return undefined;
        },
    });

    define('__drain', {
        describe: '(internal) короткоживущий лидер durable-очереди',
        run: async () => { await runDrain(); return undefined; },
    });
}
