import type { CodeIntelConfig } from '../core/config.mjs';
// F5: «odd one out» — среди семантически-близких функций находит подозрительно отличающуюся: ту, которой
// не хватает консенсусных токенов (особенно guard/валидация), присутствующих у большинства близнецов.
// Кандидат-баг: один из N похожих обработчиков забыл проверку/обработку ошибки, которая есть у остальных.
import { openIndexDb } from '../core/db.mjs';
import { loadChunkVectors } from './cosine.mjs';
import { buildKnnCandidateGraph, collapseCandidateFamilies, isTestPath } from './duplicates.mjs';
import { createProfileSpan } from '../core/profile.mjs';
import { activeEmbedderVersion } from '../embed/embedder.mjs';
import { vectorCoverage } from './vector.mjs';

// Токены, сигнализирующие о защите/валидации/обработке ошибок — их отсутствие у одиночки самое подозрительное.
const GUARD = new Set([
    'if', 'else', 'throw', 'try', 'catch', 'finally', 'return', 'null', 'undefined', 'nan',
    'validate', 'valid', 'invalid', 'assert', 'guard', 'check', 'ensure', 'require', 'required',
    'error', 'err', 'fail', 'sanitize', 'escape', 'clamp', 'default', 'fallback', 'missing', 'empty', 'isnan', 'isfinite',
]);

function tokensOf(content) {
    return new Set((content || '').toLowerCase().split(/[^a-z0-9_]+/).filter((t) => t.length >= 2));
}

function wordsOfName(name) {
    return new Set(
        String(name || '')
            .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
            .toLowerCase()
            .split(/[^a-z0-9]+/)
            .map((word) => word.replace(/\d+$/, ''))
            .filter((word) => word.length > 1),
    );
}

function jaccard(a, b) {
    if (!a.size && !b.size) return 1;
    let intersection = 0;
    for (const item of a) if (b.has(item)) intersection++;
    return intersection / (a.size + b.size - intersection || 1);
}

function signatureShape(item) {
    const source = `${item.breadcrumb || ''}\n${item.content || ''}`;
    const match = source.match(/(?:signature:\s*[^\n(]+|(?:async\s+)?(?:function\s+)?[\w$]+)\s*\(([^)]*)\)/i);
    const params = match?.[1]?.trim();
    return {
        arity: params == null || params === '' ? (params === '' ? 0 : null) : params.split(',').length,
        async: /\basync\b/.test((item.content || '').slice(0, 160)),
        kind: item.kind,
    };
}

function signatureCompatible(a, b) {
    const sa = signatureShape(a);
    const sb = signatureShape(b);
    return sa.kind === sb.kind && sa.async === sb.async && (sa.arity == null || sb.arity == null || sa.arity === sb.arity);
}

// Структура намеренно игнорирует guards: guard и есть допустимое отличие, которое мы ищем.
// Сигнал дают устойчивые операции семейства: map/filter/reduce, вызовы доменных helpers, loops/await.
function structuralTokens(content) {
    const out = new Set();
    const text = String(content || '');
    for (const match of text.matchAll(/\.([A-Za-z_$][\w$]*)\s*\(|\b(for|while|switch|await|yield|new)\b/g)) {
        const token = String(match[1] || match[2]).toLowerCase();
        if (!GUARD.has(token) && !['log', 'string', 'number', 'object'].includes(token)) out.add(token);
    }
    return out;
}

function corroboration(a, b) {
    const sameSignature = signatureCompatible(a, b);
    const roleScore = jaccard(wordsOfName(a.symbol), wordsOfName(b.symbol));
    const structureScore = jaccard(structuralTokens(a.content), structuralTokens(b.content));
    return { sameSignature, roleScore, structureScore, accepted: sameSignature && (roleScore >= 0.45 || structureScore >= 0.65) };
}

// Найти несогласованности. threshold — band «похожие, но не идентичные»; minGroup — мин. размер консенсуса.
export function findInconsistencies(
    root: string,
    cfg: CodeIntelConfig,
    { threshold = 0.86, minGroup = 3, dir, maxClusters = 50, candidateK = 32, scope = 'all', db: extDb }: {
    threshold?: number;
    minGroup?: number;
    dir?: string;
    maxClusters?: number;
    candidateK?: number;
    scope?: string;
    db?: ReturnType<typeof openIndexDb>;
} = {},
) {
    const span = createProfileSpan(root, 'inconsistencies.core', { scope, candidateK });
    const db = extDb || openIndexDb(root, { embedDim: cfg.embedDim });
    try {
        const embedderVersion = activeEmbedderVersion(cfg);
        const scopedFiles =
            scope === 'all'
                ? undefined
                : db
                      .prepare('SELECT path FROM files')
                      .all()
                      .map((row) => String(row.path))
                      .filter((path) => (scope === 'test' ? isTestPath(path) : !isTestPath(path)));
        const coverage = vectorCoverage(db, { embedderVersion, kinds: ['function', 'method'], minLen: 120, dir, files: scopedFiles });
        const loaded = span.time('loadVectors', () =>
            loadChunkVectors(db, cfg.embedDim, { kinds: ['function', 'method'], minLen: 120, dir, files: scopedFiles, includeContent: true, embedderVersion }),
        );
        const items = loaded;
        const graph = span.time('annCandidates', () =>
            buildKnnCandidateGraph(db, items, {
                threshold,
                candidateK,
                acceptPair: (a, b) => corroboration(a, b).accepted,
            }),
        );
        const families = span.time('collapseFamilies', () =>
            collapseCandidateFamilies(items.map((_, i) => i), graph.adj, graph.simOf, minGroup),
        );

        const out = [];
        for (const family of families) {
                if (family.length < minGroup) continue;
                const toks = family.map((i) => tokensOf(items[i].content));
                const need = Math.ceil(family.length * 0.6);
                // Консенсус: токены, встречающиеся у >=60% членов клики.
                const freq = new Map();
                for (const ts of toks) for (const t of ts) freq.set(t, (freq.get(t) || 0) + 1);
                const consensus = new Set([...freq.entries()].filter(([, c]) => c >= need).map(([t]) => t));
                // Guard должен быть у явного большинства и отсутствовать у единственного outlier.
                const guardNeed = Math.max(2, Math.ceil((family.length * 2) / 3));
                const consensusGuards = new Set([...freq.entries()].filter(([t, count]) => GUARD.has(t) && count >= guardNeed).map(([t]) => t));
                const candidates = [];
                family.forEach((idx, m) => {
                    const missing = [...consensus].filter((t) => !toks[m].has(t));
                    const missingGuards = [...consensusGuards].filter((t) => !toks[m].has(t));
                    candidates.push({ idx, missing, missingGuards });
                });
                candidates.sort((a, b) => b.missingGuards.length - a.missingGuards.length || b.missing.length - a.missing.length);
                const [worst, runnerUp] = candidates;
                // Если несколько членов одинаково «бедны», это вариант семейства, а не odd-one-out.
                if (!worst?.missingGuards.length || worst.missingGuards.length === runnerUp?.missingGuards.length) continue;
                const odd = items[worst.idx];
                const pairEvidence = [];
                for (let a = 0; a < family.length; a++)
                    for (let b = a + 1; b < family.length; b++) pairEvidence.push(corroboration(items[family[a]], items[family[b]]));
                const avg = (key) => +(pairEvidence.reduce((sum, x) => sum + x[key], 0) / (pairEvidence.length || 1)).toFixed(4);
                out.push({
                    cluster: family.map((i) => ({ symbol: items[i].symbol, loc: `${items[i].file}:${items[i].line}` })),
                    oddOne: { symbol: odd.symbol, loc: `${odd.file}:${odd.line}` },
                    missingGuardTokens: worst.missingGuards,
                    missingConsensusTokens: worst.missing.filter((t) => !GUARD.has(t)).slice(0, 10),
                    severity: worst.missingGuards.length >= 2 ? 'suspicious' : 'note',
                    corroboration: { sameSignature: pairEvidence.every((x) => x.sameSignature), avgRole: avg('roleScore'), avgStructure: avg('structureScore') },
                });
        }
        out.sort((a, b) => b.missingGuardTokens.length - a.missingGuardTokens.length);
        const result = {
            embedderVersion,
            mode: coverage.complete ? 'semantic' : 'semantic-partial',
            coverage,
            threshold,
            minGroup,
            scope,
            scanned: items.length,
            candidateK: graph.candidateK,
            candidateEngine: graph.engine,
            candidateComparisons: graph.candidateComparisons,
            distanceEvaluations: graph.distanceEvaluations,
            candidatePairsAboveThreshold: graph.thresholdMatches,
            rejectedByCorroboration: graph.rejectedPairs,
            possiblePairs: (items.length * (items.length - 1)) / 2,
            candidateFamilies: families.length,
            found: out.length,
            inconsistencies: out.slice(0, maxClusters),
            advice:
                out.length === 0 && !coverage.complete
                    ? `Проверена только активная часть vector index (${coverage.current}/${coverage.eligible}); отсутствие inconsistency пока не доказано.`
                    : undefined,
        };
        return span.finish(result, { meta: { scanned: items.length, found: out.length } });
    } catch (error) {
        span.fail(error);
        throw error;
    } finally {
        if (!extDb) db.close();
    }
}
