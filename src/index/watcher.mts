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

    const ignored = makeIgnoredPredicate(root, cfg);
    const watcher = chokidar.watch(root, {
        ignored,
        ignoreInitial: true,
        persistent: true,
        awaitWriteFinish: { stabilityThreshold: 200, pollInterval: 50 },
    });
    watcher.on('add', (p) => scheduler.notify(p));
    watcher.on('change', (p) => scheduler.notify(p));
    watcher.on('unlink', (p) => scheduler.notify(p));
    watcher.on('error', (e) => log.warn('watcher error', e instanceof Error ? e.message : String(e)));

    log.info('watch запущен', root);
    return {
        scheduler,
        async stop() {
            scheduler.stop();
            await watcher.close();
        },
    };
}

function pickStats(s) {
    return { added: s.added, updated: s.updated, removed: s.removed, unchanged: s.unchanged, skipped: s.skipped };
}
