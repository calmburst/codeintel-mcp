// Команды кросс-проектного каталога (M4): catalog_list, catalog_scan, catalog_search.
import { listProjects, catalogSearch } from '../catalog/catalog.mjs';
import { CodeIntelError, ErrorCode } from '../core/log.mjs';
import { startJob, waitForJob } from '../checks/jobManager.mjs';

export function registerCatalogCommands(define) {
    define('catalog_list', {
        describe: 'список зарегистрированных проектов каталога',
        run: () => ({ projects: listProjects() }),
    });

    define('catalog_scan', {
        describe: 'регистрация дочерних каталогов из roots или --root как проектов',
        run: async ({ root, opts }) => {
            const job = startJob(root, 'catalog_scan', {}, { source: opts.source || 'cli' });
            const done = await waitForJob(root, job.jobId);
            if (done.status !== 'done') throw new Error(done.error || `catalog_scan failed: ${done.status}`);
            return done.result;
        },
    });

    define('catalog_search', {
        describe: 'кросс-проектный поиск; дефолт — текущий проект, --project X или --scope all (§12.5)',
        run: async ({ root, opts, positional }) => {
            const query = opts.query || positional.join(' ');
            if (!query) throw new CodeIntelError(ErrorCode.BAD_ARGS, 'нужен запрос');
            return catalogSearch(root, {
                query,
                project: opts.project,
                scope: opts.scope || (opts.project ? 'project' : 'project'),
                topN: opts.k ? Number(opts.k) : 10,
            });
        },
    });
}
