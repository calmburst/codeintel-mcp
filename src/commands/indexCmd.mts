// Команды индексатора (M1): reindex (reconcile §9.4), watch (chokidar + idle §9.2/§9.3).
// Чанкинг/эмбеддинг подключаются в M2 (onChangedFile + embedPending).
import { startWatch } from '../index/watcher.mjs';
import { log } from '../core/log.mjs';
import { startJob, waitForJob } from '../checks/jobManager.mjs';

export function registerIndexCommands(define) {
    define('reindex', {
        describe: 'полный reconcile индекса по content-hash (§9.1/§9.4)',
        run: async ({ root, opts }) => {
            const source = opts.source || (process.env.CODEINTEL_JOB_SOURCE || 'cli');
            const job = startJob(root, 'reindex', {
                full: !!opts.full,
                noEmbed: !!opts['no-embed'],
                noChecks: !!opts['no-checks'],
                limit: opts.limit ? Number(opts.limit) : undefined,
            }, { source });
            const done = await waitForJob(root, job.jobId);
            if (done.status !== 'done') throw new Error(done.error || `reindex failed: ${done.status}`);
            return { ok: true, root, ...done.result };
        },
    });

    define('watch', {
        describe: 'не-git watcher + idle-планировщик (§9.2/§9.3); reconcile при старте',
        run: async ({ root, cfg, opts }) => {
            const initialJob = startJob(root, 'reindex', { noEmbed: !!opts['no-embed'], noChecks: !!opts['no-checks'] }, { source: 'cli' });
            const initial = await waitForJob(root, initialJob.jobId);
            if (initial.status !== 'done') throw new Error(initial.error || `initial reindex failed: ${initial.status}`);
            log.info('начальный reconcile', initial.result);
            const handle = startWatch(root, cfg, {
                enqueue: async (paths) => {
                    const job = startJob(root, 'reindex', { paths, noEmbed: !!opts['no-embed'], noChecks: !!opts['no-checks'] }, { source: 'watcher' });
                    const done = await waitForJob(root, job.jobId);
                    if (done.status !== 'done') log.warn('watch reindex failed', done.error || done.status);
                },
            });
            await new Promise<void>((resolve) => {
                process.on('SIGINT', async () => {
                    await handle.stop();
                    resolve();
                });
            });
            return undefined;
        },
    });
}
