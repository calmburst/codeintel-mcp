// Команды структурного слоя (M3): impact (CRG read-only), symbols (CRG+локальный индекс; serena — через шлюз),
// callers/callees, communities, flows.
import * as structural from '../structural/structural.mjs';
import { contextPack } from '../structural/contextPack.mjs';
import { churnHotspots } from '../structural/churn.mjs';
import { CodeIntelError, ErrorCode } from '../core/log.mjs';

export function registerStructuralCommands(define) {
    define('impact', {
        describe: 'what-may-break из CRG (read-only); помечено purpose=what-may-break, НЕ для affected-tests',
        run: ({ root, opts, positional }) => {
            const target = opts.file || opts.symbol || positional[0];
            if (!target) throw new CodeIntelError(ErrorCode.BAD_ARGS, 'нужен --file <путь> или <символ>');
            return structural.impact(root, target);
        },
    });

    define('symbols', {
        describe: 'определения/references символа (serena через шлюз; в CLI — CRG + локальный индекс)',
        run: async ({ root, cfg, opts, positional }) => {
            const name = opts.name || positional[0];
            if (!name) throw new CodeIntelError(ErrorCode.BAD_ARGS, 'нужно имя символа');
            return structural.symbols(root, cfg, name, { relativePath: opts.file });
        },
    });

    define('callers', {
        describe: 'кто вызывает символ (CRG CALLS, read-only)',
        run: ({ root, positional, opts }) => structural.callers(root, opts.symbol || positional[0], { file: opts.file, kind: opts.kind, line: opts.line ? Number(opts.line) : undefined }),
    });
    define('callees', {
        describe: 'кого вызывает символ (CRG CALLS, read-only)',
        run: ({ root, positional, opts }) => structural.callees(root, opts.symbol || positional[0], { file: opts.file, kind: opts.kind, line: opts.line ? Number(opts.line) : undefined }),
    });
    define('communities', { describe: 'сообщества CRG (архитектурный обзор)', run: ({ root }) => structural.communities(root) });
    define('flows', { describe: 'критические потоки CRG', run: ({ root, opts }) => structural.flows(root, { limit: opts.limit ? Number(opts.limit) : 20 }) });

    define('context-pack', {
        aliases: ['context_pack'],
        describe: 'всё для правки символа одним вызовом: definition+тело, callers/callees, покрывающие тесты, семантические соседи, churn, записи notepad; --symbol X [--file Y]',
        run: ({ root, cfg, opts, positional }) => {
            const symbol = opts.symbol || positional[0];
            const symbols = typeof opts.symbols === 'string' ? opts.symbols.split(',').map((item) => item.trim()).filter(Boolean) : undefined;
            if (!symbol && !symbols?.length) throw new CodeIntelError(ErrorCode.BAD_ARGS, 'нужен --symbol или --symbols a,b');
            return contextPack(root, cfg, {
                symbol,
                symbols,
                file: opts.file,
                kind: opts.kind,
                line: opts.line ? Number(opts.line) : undefined,
                k: opts.k ? Number(opts.k) : 6,
                mode: opts.mode,
                sections: typeof opts.sections === 'string' ? opts.sections.split(',').map((item) => item.trim()).filter(Boolean) : undefined,
                budget_chars: opts['budget-chars'] ? Number(opts['budget-chars']) : undefined,
            });
        },
    });

    define('churn-hotspots', {
        aliases: ['churn_hotspots'],
        describe: 'горячие точки правок: function/method-символы по per-symbol churn (git log -L); риск-карта тоньше per-file churn god-файлов. --top 20 [--dir <путь>] [--files "a,b"]',
        run: ({ root, cfg, opts }) =>
            churnHotspots(root, cfg, {
                top: opts.top ? Number(opts.top) : 20,
                dir: opts.dir,
                files: typeof opts.files === 'string' ? opts.files : undefined,
            }),
    });
}
