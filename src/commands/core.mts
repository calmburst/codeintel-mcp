// Команды ядра: init, index_status.
import { existsSync } from 'node:fs';
import { writeFileSync } from 'node:fs';
import { openIndexDb, ensureProjectDir, projectInitialized } from '../core/db.mjs';
import { indexDbPath, projectConfigPath } from '../core/paths.mjs';
import { indexStatus } from '../core/index.mjs';
import { registerProject } from '../catalog/catalog.mjs';
import { log } from '../core/log.mjs';
import { rootWriteResource, withResourcesSync } from '../coordinator/resourceLease.mjs';

export function registerCoreCommands(define) {
    define('init', {
        describe: 'инициализировать индекс проекта; --no-catalog не регистрирует root в каталоге',
        run: ({ root, cfg, opts }) => withResourcesSync([rootWriteResource(root)], () => {
                ensureProjectDir(root);
                const already = projectInitialized(root);
                const db = openIndexDb(root, { create: true, embedDim: cfg.embedDim, embedder: cfg.embedder });
                const files = db.prepare('SELECT COUNT(*) c FROM files').get().c;
                db.close();
                // Проектный конфиг-заготовка (не перезаписываем существующий).
                const cfgPath = projectConfigPath(root);
                if (!existsSync(cfgPath)) {
                    writeFileSync(cfgPath, JSON.stringify({ embedder: cfg.embedder, embedDim: cfg.embedDim }, null, 2) + '\n');
                }
                const catalogRegistered = !opts?.['no-catalog'];
                const projectId = catalogRegistered ? registerProject(root) : null;
                log.info('init завершён', { root, already, catalogRegistered });
                return {
                    ok: true,
                    root,
                    indexDb: indexDbPath(root),
                    created: !already,
                    projectId,
                    catalogRegistered,
                    files,
                    hint: 'дальше: codeintel reindex — наполнить индекс',
                };
            }),
    });

    define('index_status', {
        describe: 'статус индекса: файлы/чанки/символы/эмбеддинги, свежесть, режим (hybrid/bm25-only)',
        run: ({ root, opts }) => indexStatus(root, { refresh: !opts['no-refresh'] }),
    });
}
