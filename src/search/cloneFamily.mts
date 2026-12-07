import type { CodeIntelConfig } from '../core/config.mjs';
// F1: Clone-family drift guard. Для функции (symbol[+file]) находит её семантическое дубль-семейство и
// показывает, ЧЕМ каждый сиблинг отличается от текущей версии — чтобы распространить правку на копипасты
// (классика: «починил один из N банк-парсеров, забыл остальные»). Стоит на векторном слое + line-diff.
import { openIndexDb } from '../core/db.mjs';
import { activeEmbedderVersion, getEmbedder } from '../embed/embedder.mjs';
import { loadChunkVectors, normalize, dot } from './cosine.mjs';
import { knn, vectorCoverage } from './vector.mjs';
import { filterAnalyticsScope, isTestPath } from './duplicates.mjs';
import { parse } from '../index/parser.mjs';
import { chunkFile } from '../index/chunker.mjs';
import { CodeIntelError, ErrorCode } from '../core/log.mjs';
import { createProfileSpan } from '../core/profile.mjs';
import { readOrdinaryFile, resolveProjectPath } from '../core/paths.mjs';

// Последовательное сопоставление строк сохраняет повторения, отступы и порядок.
function lineDiff(anchor, sibling) {
    const lines = (text: string) => text.replace(/\r\n?/g, '\n').split('\n');
    const a = lines(anchor), b = lines(sibling);
    let first = 0;
    while (first < a.length && first < b.length && a[first] === b[first]) first++;
    let lastA = a.length, lastB = b.length;
    while (lastA > first && lastB > first && a[lastA - 1] === b[lastB - 1]) { lastA--; lastB--; }
    const n = lastA - first, m = lastB - first;
    const identical = n === 0 && m === 0;
    const onlyAnchor: string[] = [], onlySibling: string[] = [];
    // Bound comparison cost for unusually large declarations. Never label an uncomputed diff identical.
    if ((n + 1) * (m + 1) > 1_000_000) return { identical, onlyAnchor, onlySibling, diffTruncated: true };
    const width = m + 1;
    const lcs = new Uint32Array((n + 1) * width);
    for (let i = n - 1; i >= 0; i--) {
        for (let j = m - 1; j >= 0; j--) {
            const pos = i * width + j;
            lcs[pos] = a[first + i] === b[first + j]
                ? 1 + lcs[pos + width + 1]
                : Math.max(lcs[pos + 1], lcs[pos + width]);
        }
    }
    let i = 0, j = 0;
    while (i < n || j < m) {
        if (i < n && j < m && a[first + i] === b[first + j]) { i++; j++; }
        else if (i < n && (j === m || lcs[(i + 1) * width + j] >= lcs[i * width + j + 1])) onlyAnchor.push(a[first + i++]);
        else onlySibling.push(b[first + j++]);
    }
    return { identical, onlyAnchor, onlySibling, diffTruncated: onlyAnchor.length > 8 || onlySibling.length > 8 };

}

// Найти дубль-семейство функции и расхождения. file (опц.) → якорь перечанкивается с диска (свежесть ПОСЛЕ правки).
export async function cloneFamily(root: string, cfg: CodeIntelConfig, { symbol, file, threshold = 0.9, k = 8, scope = 'all', db: extDb }: { symbol?: any; file?: string; threshold?: number; k?: number; scope?: string; db?: ReturnType<typeof openIndexDb> } = {}) {
    if (!symbol) throw new CodeIntelError(ErrorCode.BAD_ARGS, 'нужен symbol (имя функции/метода)');
    if (!['all', 'production', 'test'].includes(scope)) throw new CodeIntelError(ErrorCode.BAD_ARGS, `неизвестный scope: ${scope}`);
    const target = file ? resolveProjectPath(root, file, { missing: true }) : null;
    file = target?.rel;
    const span = createProfileSpan(root, 'clone_family.core', { k, threshold, scope });
    const db = extDb || openIndexDb(root, { embedDim: cfg.embedDim });
    try {
        const embedderVersion = activeEmbedderVersion(cfg);
        // Якорь: свежая версия с диска (если дан file) — чтобы guard работал сразу после Edit, до реиндекса.
        let anchor = null;
        if (target?.exists) {
            const raw = span.time('readAnchor', () => readOrdinaryFile(target.abs, target));
            const fresh = span.time('parseAnchor', () => chunkFile(file, raw, parse(file, raw)).find((c) => c.symbol_name === symbol));
            if (fresh) {
                const embedder = await span.timeAsync('getEmbedder', () => getEmbedder(cfg));
                if (embedder) {
                    const [v] = await span.timeAsync('embedAnchor', () => embedder.embed([`${fresh.breadcrumb}\n${fresh.content}`], 'document'));
                    if (v && v.length === cfg.embedDim) anchor = { symbol, file, content: fresh.content, vec: normalize(v), fresh: true };
                }
            }
        }
        if (!anchor) {
            // Материализуем только одноимённые anchor-кандидаты, а не весь векторный индекс.
            const anchors = span.time('loadAnchor', () =>
                loadChunkVectors(db, cfg.embedDim, { symbols: [symbol], kinds: ['function', 'method'], includeContent: true, embedderVersion }),
            );
            const a = anchors.find((it) => it.symbol === symbol && (!file || it.file === file));
            if (!a) {
                const pendingAnchor = vectorCoverage(db, {
                    embedderVersion,
                    symbols: [symbol],
                    files: file ? [file] : undefined,
                    kinds: ['function', 'method'],
                });
                if (pendingAnchor.eligible > 0) {
                    return span.finish({
                        anchor: { symbol, file: file || null, fresh: false, pending: true },
                        threshold,
                        scope,
                        embedderVersion,
                        mode: 'semantic-partial',
                        coverage: pendingAnchor,
                        candidatePool: 0,
                        familySize: 0,
                        advice: 'Якорный символ есть, но его embedding ещё pending; отрицательный вывод о clone-family невозможен.',
                        family: [],
                    });
                }
                throw new CodeIntelError(ErrorCode.BAD_ARGS, `символ не найден в индексе: ${symbol}${file ? ' (' + file + ')' : ''}`);
            }
            anchor = { symbol: a.symbol, file: a.file, content: a.content, vec: a.vec, fresh: false };
        }

        const requestedK = Math.max(1, Math.trunc(Number(k) || 8));
        const candidatePoolK = Math.max(16, requestedK * 4 + 1);
        const scopeFiles =
            scope === 'all'
                ? undefined
                : db
                      .prepare('SELECT path FROM files')
                      .all()
                      .map((row) => String(row.path))
                      .filter((path) => (scope === 'test' ? isTestPath(path) : !isTestPath(path)));
        const coverage = vectorCoverage(db, { embedderVersion, kinds: ['function', 'method'], files: scopeFiles });
        const hits = span.time('knnCandidates', () =>
            scopeFiles?.length === 0 ? [] : knn(db, anchor.vec, candidatePoolK, { kinds: ['function', 'method'], files: scopeFiles, embedderVersion }),
        );
        const items = span.time('loadCandidates', () =>
            filterAnalyticsScope(
                loadChunkVectors(db, cfg.embedDim, { ids: hits.map((hit) => hit.chunk_id), kinds: ['function', 'method'], includeContent: true, embedderVersion }),
                scope,
            ),
        );
        const family = span.time('diffCandidates', () =>
            items
            .filter((it) => !(it.symbol === anchor.symbol && it.file === anchor.file))
            .map((it) => ({ it, sim: dot(anchor.vec, it.vec) }))
            .filter((x) => x.sim >= threshold)
            .sort((a, b) => b.sim - a.sim)
            .slice(0, requestedK)
            .map(({ it, sim }) => {
                const d = lineDiff(anchor.content || '', it.content || '');
                return {
                    symbol: it.symbol,
                    loc: `${it.file}:${it.line}`,
                    sim: +sim.toFixed(4),
                    identical: d.identical,
                    diffTruncated: d.diffTruncated,
                    // «у тебя есть, у сиблинга нет» — кандидаты на доперенос правки в сиблинг.
                    anchorHasSiblingLacks: d.onlyAnchor.slice(0, 8),
                    siblingHasAnchorLacks: d.onlySibling.slice(0, 8),
                };
            }),
        );

        const result = {
            anchor: { symbol: anchor.symbol, file: anchor.file, fresh: anchor.fresh },
            threshold,
            scope,
            embedderVersion,
            mode: coverage.complete ? 'semantic' : 'semantic-partial',
            coverage,
            candidatePool: items.length,
            familySize: family.length,
            advice:
                family.length === 0
                    ? coverage.complete
                        ? 'Семантических близнецов не найдено — это не копипаст-семейство.'
                        : `Проверена только активная часть vector index (${coverage.current}/${coverage.eligible}); отсутствие близнецов пока не доказано.`
                    : `Найдено ${family.length} семантических близнецов. Если правка добавила/изменила логику — проверь, не нужно ли распространить её на сиблингов (см. anchorHasSiblingLacks).`,
            family,
        };
        return span.finish(result, { meta: { candidatePool: items.length, familySize: family.length } });
    } catch (error) {
        span.fail(error);
        throw error;
    } finally {
        if (!extDb) db.close();
    }
}
