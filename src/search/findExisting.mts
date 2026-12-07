import type { CodeIntelConfig } from '../core/config.mjs';
// Pre-write проверка «это уже реализовано?» (анти-дубль для агентов).
// Перед написанием новой функции агент описывает НАМЕРЕНИЕ (intent) и/или даёт черновик кода (code);
// ищем семантически близкие существующие реализации — переиспользовать, не плодя сущность.
//
// В калибровке на nomic-embed-text абсолютный косинус слабо разделял «уже реализовано»
// от «новое» — модель сжимает всё в узкий конус (novel-черновик кода ~0.80, реальный дубль ~0.79).
// Поэтому вердикт строится НЕ на сыром косинусе, а на ЛЕКСИЧЕСКОЙ КОРРОБОРАЦИИ: настоящий дубль, в отличие
// от конуса, разделяет с запросом токены (идентификаторы + русские доки). Косинус задаёт соседство (recall),
// перекрытие токенов — подтверждение (precision). Без корроборации вердикт остаётся «посмотри кандидатов».
import { openIndexDb } from '../core/db.mjs';
import { getEmbedder } from '../embed/embedder.mjs';
import { loadChunkVectors, normalize, dot, tokenize, overlapCoef } from './cosine.mjs';
import { knn, vectorCoverage } from './vector.mjs';
import { search } from './hybrid.mjs';
import { ftsSearch } from './fts.mjs';
import { CodeIntelError, ErrorCode } from '../core/log.mjs';

const CAND = 40; // сколько ближайших по косинусу берём на лексическую переоценку
const COS_MIN = 0.6; // нижняя граница соседства (косинусный конус nomic начинается ~0.6)

// Стоп-токены: программные/структурные и языковой glue. Без них перекрытие несут ТОЛЬКО доменные термины,
// иначе общий код (function/return/data/handle) даёт ложную корроборацию даже для заведомо нового кода.
// prettier-ignore
const STOP = new Set([
    'function','return','const','let','var','async','await','new','this','class','export','import','from','default','extends','super','yield','static',
    'true','false','null','undefined','void','typeof','instanceof','for','while','if','else','switch','case','break','continue','try','catch','throw','finally','do','in','of',
    // Python-glue: ключевые слова и вездесущие идентификаторы — доменного сигнала не несут.
    'def','self','cls','none','lambda','pass','elif','except','raise','with','global','nonlocal','assert','del','and','not','as','print','dict','tuple','bytes','type','none','typing','optional','union','any','callable','list',
    'data','value','val','values','result','res','item','items','list','arr','array','obj','object','objects','map','set','key','keys','entry','entries','index','idx','count','len','length',
    'str','string','num','number','int','float','bool','fn','func','cb','callback','args','arg','param','params','opts','options','ctx','tmp','out','ret','prev','next','curr',
    'get','set','make','build','create','parse','format','init','run','exec','handle','handler','compute','calc','process','update','check','find','filter','sort','reduce','push','slice','split','join','replace','match','test','add','remove','apply','call',
    // Сетевые/IO/web-примитивы — встречаются повсеместно (особенно в банк-парсерах), доменного сигнала не несут.
    'fetch','json','http','https','url','uri','api','request','req','response','resp','body','header','headers','status','post','send','message','msg','token','method','payload','endpoint','error','err','log','console','promise','event','window','document','dom','html',
    'the','and','for','with','into','that','this','from','was','are','has','have','not','but','its',
    'это','для','при','или','как','что','если','чтобы','уже','его','их','там','том','той','тип','типа','типу','код','коду','кода',
    'получить','проверить','определить','построить','найти','убрать','вернуть','задать','считать','сделать','есть','быть','может',
]);

const ADVICE = {
    almost_certain: 'Почти наверняка уже реализовано (высокое сходство + совпадение терминов) — переиспользуй, не плоди дубль.',
    likely: 'Скорее всего есть готовый аналог (термины совпадают) — проверь верхние совпадения, можно ли расширить вместо нового кода.',
    review_candidates: 'Есть семантически близкие места, но без явного совпадения терминов — посмотри кандидатов глазами перед написанием.',
    none: 'Близких аналогов не найдено — можно писать новое.',
};

// Доменные токены: tokenize минус стоп-лист и слишком короткие — несут различительный сигнал.
function domainTokens(s) {
    const out = new Set();
    for (const t of tokenize(s)) if (t.length > 2 && !STOP.has(t)) out.add(t);
    return out;
}

// Вердикт по (косинус соседства, доменная корроборация). hasCode: дан черновик кода (надёжнее, чем NL-намерение).
// Лексические гейты проверяются ПЕРЕД косинусным: сильное совпадение доменных терминов = матч независимо
// от косинуса (BM25-бленд мог поднять лексически-точного кандидата, которого узкий конус nomic «размыл» вне
// порога соседства). Косинус-гейт COS_MIN ловит лишь случай «ни терминов, ни соседа» → честное 'none'.
function decideVerdict(topCos, topLex, hasCode) {
    if (hasCode) {
        if (topLex >= 0.6) return topCos >= 0.78 ? 'almost_certain' : 'likely';
        if (topLex >= 0.4) return 'likely';
    } else if (topLex >= 0.45) {
        // Только NL-намерение — кросс-модально и шумно: консервативнее, без almost_certain.
        return 'likely';
    }
    if (topCos < COS_MIN) return 'none';
    return 'review_candidates';
}

// Поиск существующих реализаций. intent — описание; code — черновик/сигнатура (опц.).
// Возвращает { mode, verdict, advice, topSim, topLex, matches:[{symbol,kind,file,line,breadcrumb,sim,lex,snippet}] }.
export async function findExisting(root: string, cfg: CodeIntelConfig, { intent, code, k = 8, kinds = ['function', 'method'], dir, lang, db: extDb }: {
    intent?: string;
    code?: string;
    k?: number;
    kinds?: string[];
    dir?: string;
    lang?: string;
    db?: ReturnType<typeof openIndexDb>;
} = {}) {
    if (!intent && !code) throw new CodeIntelError(ErrorCode.BAD_ARGS, 'нужно описание намерения (intent) или черновик кода (code)');
    const db = extDb || openIndexDb(root, { embedDim: cfg.embedDim });
    try {
        const embedder = await getEmbedder(cfg);
        if (!embedder) {
            // Деградация без эмбеддера (§10.3): отдаём лексический BM25 по описанию, вердикт не строим.
            const r = await search(root, cfg, { query: intent || code, k, dir, lang, db });
            return {
                mode: 'bm25-fallback',
                verdict: 'unknown',
                advice: 'Векторный эмбеддер недоступен — показан лексический BM25-поиск; семантический вердикт не построен.',
                topSim: null,
                topLex: null,
                matches: r.results.map((m) => ({ symbol: m.symbol, kind: m.kind, file: m.file, line: m.line, breadcrumb: m.breadcrumb, score: m.score, snippet: m.snippet })),
            };
        }

        const embedderVersion = embedder.version;
        const coverage = vectorCoverage(db, { embedderVersion, kinds, dir, lang });
        if (coverage.current === 0) {
            const r = await search(root, cfg, { query: intent || code, k, dir, lang, db });
            return {
                mode: 'bm25-fallback',
                verdict: 'unknown',
                advice: `Векторы версии ${embedderVersion} ещё не построены — показан BM25; дождитесь embed/reindex.`,
                coverage,
                topSim: null,
                topLex: null,
                matches: r.results.map((m) => ({ symbol: m.symbol, kind: m.kind, file: m.file, line: m.line, breadcrumb: m.breadcrumb, score: m.score, snippet: m.snippet })),
            };
        }

        const qvecs = [];
        if (intent) {
            const [v] = await embedder.embed([intent], 'query');
            if (v && v.length === cfg.embedDim) qvecs.push(normalize(v));
        }
        if (code) {
            const [v] = await embedder.embed([code], 'document');
            if (v && v.length === cfg.embedDim) qvecs.push(normalize(v));
        }
        if (!qvecs.length) throw new CodeIntelError(ErrorCode.EMBEDDER_UNAVAILABLE, 'не удалось получить эмбеддинг запроса');

        // sqlite-vec отдаёт точный top-CAND по каждому query-вектору. Векторы в индексе L2-нормированы,
        // поэтому его L2-ранг эквивалентен прежнему полному cosine-скану, но не требует O(N*dim) в JS.
        const ftsHits = ftsSearch(db, `${intent || ''} ${code || ''}`.trim(), CAND, { kinds, dir, lang });
        const candidateIds = new Set<number>(ftsHits.map((h) => h.chunk_id));
        for (const q of qvecs) {
            for (const hit of knn(db, q, CAND, { kinds, dir, lang, embedderVersion })) candidateIds.add(hit.chunk_id);
        }
        const items = loadChunkVectors(db, cfg.embedDim, { ids: [...candidateIds], kinds, dir, lang, embedderVersion });
        const simAll = items.map((it) => ({ it, sim: Math.max(...qvecs.map((q) => dot(q, it.vec))) }));
        // 1) Соседство по косинусу — берём CAND ближайших (recall).
        const pool = [...simAll].sort((a, b) => b.sim - a.sim).slice(0, CAND);
        // 1b) BM25-бленд: добираем лексических кандидатов (русские доки/идентификаторы), которые косинусный
        // конус nomic «размыл» (особенно крупные функции) и не пустил в топ. Косинус у них уже посчитан.
        const inPool = new Set(pool.map((s) => s.it.id));
        const byId = new Map(simAll.map((s) => [s.it.id, s]));
        for (const h of ftsHits) {
            const s = byId.get(h.chunk_id);
            if (s && !inPool.has(s.it.id)) (pool.push(s), inPool.add(s.it.id));
        }

        // 2) Доменная лексическая корроборация: доля различительных токенов запроса у кандидата (precision-сигнал).
        const qTokens = domainTokens(`${intent || ''} ${code || ''}`);
        const scored = pool.map(({ it, sim }) => {
            const lex = overlapCoef(qTokens, domainTokens(it.text));
            // Композит: соседство, усиленное совпадением терминов — поднимает настоящие дубли над конусом.
            return { it, sim, lex, composite: sim * (1 + lex) };
        });
        scored.sort((a, b) => b.composite - a.composite);
        const top = scored.slice(0, k);

        const strength = { none: 0, review_candidates: 1, likely: 2, almost_certain: 3 };
        let best = scored[0];
        let rawVerdict = best ? decideVerdict(best.sim, best.lex, !!code) : 'none';
        for (const candidate of scored) {
            const value = decideVerdict(candidate.sim, candidate.lex, !!code);
            if (strength[value] > strength[rawVerdict]) { rawVerdict = value; best = candidate; }
        }
        const topSim = best ? +best.sim.toFixed(4) : 0;
        const topLex = best ? +best.lex.toFixed(4) : 0;
        const verdict = !coverage.complete && !['almost_certain', 'likely'].includes(rawVerdict) ? 'unknown' : rawVerdict;
        return {
            mode: coverage.complete ? 'semantic' : 'semantic-partial',
            verdict,
            advice:
                verdict === 'unknown'
                    ? `Проверена только активная часть vector index (${coverage.current}/${coverage.eligible}); отрицательный вывод до завершения embed невозможен.`
                    : ADVICE[verdict],
            coverage,
            topSim,
            topLex,
            verdictMatch: best ? { file: best.it.file, symbol: best.it.symbol, line: best.it.line } : null,
            matches: top.map(({ it, sim, lex }) => ({
                symbol: it.symbol,
                kind: it.kind,
                file: it.file,
                line: it.line,
                breadcrumb: it.breadcrumb,
                sim: +sim.toFixed(4),
                lex: +lex.toFixed(4),
                snippet: it.snippet,
            })),
        };
    } finally {
        if (!extDb) db.close();
    }
}
