import { basename, join } from 'node:path';
import type { CodeIntelConfig } from '../core/config.mjs';
// Не-git watcher на chokidar (§9.3): фильтр по полному пути (не привязан к git-статусу).
// События складываются в idle-планировщик; один снимок content-hash на прогон обслуживает
// индексацию (и в M5 — L1-проверки).
import chokidar from 'chokidar';
import { makeIgnoredPredicate } from './walker.mjs';
import { IdleScheduler } from './scheduler.mjs';
import { reindex } from './indexer.mjs';
import { log } from '../core/log.mjs';

// Запустить наблюдение. onBatch(paths, stats) — необязательный хук (M5 повесит L1 на тот же снимок).
export function startWatch(root: string, cfg: CodeIntelConfig, { onChangedFile, onBatch, enqueue }: { onChangedFile?: (...args: any[]) => any; onBatch?: (...args: any[]) => any; enqueue?: any } = {}) {
    const scheduler = new IdleScheduler({
        watermarkMs: cfg.idleWatermarkMs,
        run: async (paths) => {
            // Gateway/CLI могут передать durable enqueue: тогда watcher только собирает батч,
            // а запись в index.db выполняет coordinator writer lane.
            if (enqueue) {
                await enqueue(paths);
                return;
            }
            // ОДИН снимок content-hash на весь накопленный батч.
            const stats = reindex(root, cfg, { onChangedFile });
            log.info('idle reindex', { batch: paths.length, ...pickStats(stats) });
            if (onBatch) await onBatch(paths, stats);
        },
    });

    let stopped = false;
    const closing = new Set<Promise<void>>();
    const close = (handle: ReturnType<typeof chokidar.watch>) => {
        const done = handle.close();
        closing.add(done);
        done.then(() => closing.delete(done), error => {
            closing.delete(done);
            log.warn('watch close', String(error));
        });
        return done;
    };
    type Watcher = ReturnType<typeof chokidar.watch>;
    let active: Watcher | null = null, warming: Watcher | null = null;
    let revision = 0;
    const subscribe = () => {
        const version = revision;
        const ignored = makeIgnoredPredicate(root, cfg);
        const handle = chokidar.watch(root, {
            ignored,
            followSymlinks: false,
            ignoreInitial: true,
            persistent: true,
            awaitWriteFinish: { stabilityThreshold: 200, pollInterval: 50 },
        });
        warming = handle;
        const notify = (p: string) => {
            if (stopped || (handle !== active && handle !== warming)) return;
            if (basename(p) === '.gitignore') {
                revision++;
                if (!warming) subscribe();
            }
            scheduler.notify(p);
        };
        handle.on('add', notify).on('change', notify).on('unlink', notify);
        handle.on('error', error => log.warn('watcher error', String(error)));
        handle.once('ready', () => {
            if (stopped || handle !== warming) return;
            const old = active;
            active = handle;
            warming = null;
            if (old) void close(old);
            // Reconcile edits in the handover window, even if a newly subscribed
            // directory changed before its own watch had been installed.
            if (version !== revision || !ignored.rulesCurrent()) {
                revision++;
                subscribe();
            }
            if (revision) scheduler.notify(join(root, '.gitignore'));
        });
    };
    subscribe();
    log.info('watch запущен', root);
    return {
        scheduler,
        async stop() {
            stopped = true;
            scheduler.stop();
            await Promise.all([...closing, ...[active, warming].filter(Boolean).map(close)]);
        },
    };
}

function pickStats(s) {
    return { added: s.added, updated: s.updated, removed: s.removed, unchanged: s.unchanged, skipped: s.skipped };
}
