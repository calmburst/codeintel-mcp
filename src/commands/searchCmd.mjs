// Команды семантического слоя (M2): search (гибрид RRF), embed_rebuild, duplicates, find-existing.
import { existsSync, readFileSync } from 'node:fs';
import { search } from '../search/hybrid.mjs';
import { findDuplicates } from '../search/duplicates.mjs';
import { findExisting } from '../search/findExisting.mjs';
import { cloneFamily } from '../search/cloneFamily.mjs';
import { findInconsistencies } from '../search/inconsistencies.mjs';
import { CodeIntelError, ErrorCode } from '../core/log.mjs';
import { startJob, waitForJob } from '../checks/jobManager.mjs';
import { serveLocalEmbeddings } from '../embed/serve.mjs';

export function registerSearchCommands(define) {
    define('embed_setup', {
        describe: 'скачать проверенные веса и CPU runtime, запустить локальный сервис и проверить готовность',
        run: async ({ root, cfg }) => (await import('../embed/setup.mjs')).setupEmbeddings(root, cfg),
    });
    define('embed_serve', {
        describe: 'запустить локальный HTTP-сервис эмбеддингов с профилем CPU/CUDA из config.json',
        run: ({ root, cfg, opts }) => serveLocalEmbeddings(root, cfg, { managedRuntime: !!opts['managed-runtime'] }),
    });
    define('search', {
        describe: 'гибридный поиск vector+BM25 (RRF, §10.4); до embed-прогона — режим bm25-only',
        run: async ({ root, cfg, opts, positional }) => {
            const query = opts.query || positional.join(' ');
            if (!query) throw new CodeIntelError(ErrorCode.BAD_ARGS, 'нужен запрос: codeintel search "<текст>"');
            const k = opts.k ? Number(opts.k) : 10;
            return search(root, cfg, {
                query,
                k,
                lang: opts.lang,
                dir: opts.dir,
                kind: opts.kind,
                kinds: typeof opts.kinds === 'string' ? opts.kinds.split(',').map((item) => item.trim()).filter(Boolean) : undefined,
                files: typeof opts.files === 'string' ? opts.files.split(',').map((item) => item.trim()).filter(Boolean) : undefined,
                explain: Boolean(opts.explain),
            });
        },
    });

    define('embed_rebuild', {
        describe: 'пересоздать векторную таблицу под текущую размерность и пере-эмбеддить всё (§10.3)',
        run: async ({ root, opts }) => {
            const job = startJob(root, 'embed_rebuild', {}, { source: opts.source || 'cli' });
            const done = await waitForJob(root, job.jobId);
            if (done.status !== 'done') throw new Error(done.error || `embed_rebuild failed: ${done.status}`);
            return done.result;
        },
    });

    define('duplicates', {
        describe: 'семантические дубли функций; --behavior ищет разные реализации одной задачи по всему индексу; --scope all|production|test --threshold <число> --min-len <символы> --max <число> --fragments',
        run: ({ root, cfg, opts }) =>
            findDuplicates(root, cfg, {
                behavior: opts.behavior === true,
                threshold: opts.threshold === undefined ? undefined : Number(opts.threshold),
                minLen: opts['min-len'] === undefined ? undefined : Number(opts['min-len']),
                // --fragments добавляет суб-чанковые окна → дубли-фрагменты ВНУТРИ крупных функций.
                kinds: opts.fragments ? ['function', 'method', 'window'] : ['function', 'method'],
                dir: opts.dir,
                // --files "a.mjs,b.mjs" — точный список путей (scope «указанные файлы» / «один файл»).
                files: typeof opts.files === 'string' ? opts.files.split(',').map((s) => s.trim()).filter(Boolean) : undefined,
                maxClusters: opts.max ? Number(opts.max) : 50,
                scope: opts.scope || (opts.behavior === true ? 'all' : 'production'),
            }),
    });

    define('find-existing', {
        aliases: ['find_existing'],
        describe: 'pre-write анти-дубль: есть ли уже похожая реализация? --intent "<описание>" [--code <файл|строка>] [--k 8] [--dir <путь>]',
        run: async ({ root, cfg, opts, positional }) => {
            const intent = opts.intent || (positional.length ? positional.join(' ') : undefined);
            let code;
            if (typeof opts.code === 'string') code = existsSync(opts.code) ? readFileSync(opts.code, 'utf8') : opts.code;
            if (!intent && !code) throw new CodeIntelError(ErrorCode.BAD_ARGS, 'нужно --intent "<описание>" или --code <файл|строка>');
            return findExisting(root, cfg, { intent, code, k: opts.k ? Number(opts.k) : 8, dir: opts.dir, lang: opts.lang });
        },
    });

    define('clone-family', {
        aliases: ['clone_family'],
        describe: 'drift-guard: дубль-семейство функции + чем сиблинги отличаются (после правки одного из копипастов); --symbol X [--file Y] [--threshold 0.9]',
        run: ({ root, cfg, opts, positional }) => {
            const symbol = opts.symbol || positional[0];
            return cloneFamily(root, cfg, { symbol, file: opts.file, threshold: opts.threshold ? Number(opts.threshold) : 0.9, k: opts.k ? Number(opts.k) : 8, scope: opts.scope || 'production' });
        },
    });

    define('inconsistencies', {
        describe: 'odd-one-out: среди похожих функций — та, что без guard/проверки, которая есть у близнецов; --threshold 0.86 --min-group 3 --dir <путь>',
        run: ({ root, cfg, opts }) =>
            findInconsistencies(root, cfg, {
                threshold: opts.threshold ? Number(opts.threshold) : 0.86,
                minGroup: opts['min-group'] ? Number(opts['min-group']) : 3,
                dir: opts.dir,
                maxClusters: opts.max ? Number(opts.max) : 50,
                scope: opts.scope || 'production',
            }),
    });
}
