import type { CodeIntelConfig } from '../core/config.mjs';
// Семантический детектор дубликатов (DRY-хелпер) поверх векторного слоя.
// Похожие по СМЫСЛУ блоки кода лежат рядом в эмбеддинг-пространстве → находим дубли даже при разных
// именах (в отличие от точного Code Duplicates по AST-сигнатуре). Косинусная близость чанков.
//
// Candidate retrieval — sparse top-K ANN (multi-table LSH), затем точный cosine. Выдача схлопывается
// в непересекающиеся когерентные клики: A~B~C не превращается в ложный мегакластер, но один чанк
// больше не повторяется в нескольких почти одинаковых семьях. maximalCliques оставлен как public utility.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { openIndexDb } from '../core/db.mjs';
import { loadChunkVectors, dot } from './cosine.mjs';
import { createProfileSpan } from '../core/profile.mjs';
import { activeEmbedderVersion } from '../embed/embedder.mjs';
import { vectorCoverage } from './vector.mjs';
import { projectDir } from '../core/paths.mjs';
import { CodeIntelError, ErrorCode } from '../core/log.mjs';
import { returnOperation } from './returnOperations.mjs';

const NODE_CAP = 60; // компонент крупнее — не раскладываем на клики (комбинаторный взрыв), помечаем loose
const CLIQUE_CAP = 400; // предохранитель на число клик внутри одного компонента
const DEFAULT_CANDIDATE_K = 32;
const EXACT_BEHAVIOR_LIMIT = 1_000;
const LSH_TABLES = 8;
const LSH_BITS = 8;
const LSH_SAMPLES_PER_BIT = 64;
const projectionCache = new Map();

// Правила игнора намеренных дублей: cfg.dupIgnore + dup-ignore.json в состоянии проекта.
// Пара подавляется, если ОБА её конца матчат одно и то же правило (например regex по двум SSoT-файлам).
function loadIgnoreRules(root: string, cfg: CodeIntelConfig) {
    const raw = [...(cfg.dupIgnore || [])];
    const p = join(projectDir(root), 'dup-ignore.json');
    if (existsSync(p)) {
        try {
            const j = JSON.parse(readFileSync(p, 'utf8'));
            if (Array.isArray(j)) raw.push(...j);
        } catch {
            /* битый файл игнора — пропускаем */
        }
    }
    return raw
        .map((r) => {
            try {
                return new RegExp(r);
            } catch {
                return null;
            }
        })
        .filter(Boolean);
}
function pairIgnored(a, b, rules) {
    if (!rules.length) return false;
    const sa = `${a.symbol || ''} ${a.file}`;
    const sb = `${b.symbol || ''} ${b.file}`;
    return rules.some((rx) => rx.test(sa) && rx.test(sb));
}

function normalizeFiles(files) {
    if (typeof files === 'string') return files.split(',').map((s) => s.trim()).filter(Boolean);
    return Array.isArray(files) ? files : undefined;
}

// test/fixtures тоже относятся к test scope: это важно для production-аудита, где фикстуры иначе
// образуют самые плотные и наименее полезные copy-paste семейства.
export function isTestPath(path: string) {
    const p = String(path || '').replaceAll('\\', '/').toLowerCase();
    return /(^|\/)(__tests__|tests?|specs?)(\/|$)/.test(p) || /\.(test|spec)\.[^/]+$/.test(p)
        || /(^|\/)(test_[^/]+|[^/]+_test)\.py$/.test(p);
}

export function filterAnalyticsScope(items, scope = 'all') {
    if (!['all', 'production', 'test'].includes(scope)) throw new RangeError(`неизвестный scope: ${scope}`);
    if (scope === 'all') return items;
    return items.filter((item) => (scope === 'test' ? isTestPath(item.file) : !isTestPath(item.file)));
}

// Максимальные клики ≥2 в подграфе (Bron–Kerbosch с опорной вершиной). adj: Map<node,Set<node>>.
export function maximalCliques(nodes, adj) {
    const cliques = [];
    const bk = (R, P, X) => {
        if (cliques.length >= CLIQUE_CAP) return;
        if (P.size === 0 && X.size === 0) {
            if (R.size >= 2) cliques.push([...R]);
            return;
        }
        const union = [...P, ...X];
        const pivotN = adj.get(union[0]) || new Set();
        for (const v of [...P]) {
            if (pivotN.has(v)) continue; // вершины-соседи опорной откладываем (оптимизация BK)
            const Nv = adj.get(v) || new Set();
            bk(new Set([...R, v]), new Set([...P].filter((u) => Nv.has(u))), new Set([...X].filter((u) => Nv.has(u))));
            P.delete(v);
            X.add(v);
        }
    };
    bk(new Set(), new Set(nodes), new Set());
    return cliques;
}

function simKey(i, j) {
    return i < j ? `${i},${j}` : `${j},${i}`;
}

function containsNestedFunction(parent, child) {
    if (!parent.symbol || !parent.breadcrumb || !child.breadcrumb || parent.line > child.line || parent.endLine < child.endLine) return false;
    const trail = parent.breadcrumb.split('\n', 1)[0] + ' > ' + parent.kind + ' ' + parent.symbol;
    const childTrail = child.breadcrumb.split('\n', 1)[0];
    return childTrail === trail || childTrail.startsWith(trail + ' > ');
}

function projectionsFor(dim: number) {
    if (projectionCache.has(dim)) return projectionCache.get(dim);
    const tables = [];
    for (let table = 0; table < LSH_TABLES; table++) {
        const bits = [];
        for (let bit = 0; bit < LSH_BITS; bit++) {
            const indices = new Uint32Array(LSH_SAMPLES_PER_BIT);
            const signs = new Int8Array(LSH_SAMPLES_PER_BIT);
            let state = (0x9e3779b9 ^ Math.imul(table + 1, 0x85ebca6b) ^ Math.imul(bit + 1, 0xc2b2ae35)) >>> 0;
            for (let sample = 0; sample < LSH_SAMPLES_PER_BIT; sample++) {
                state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
                indices[sample] = state % dim;
                state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
                signs[sample] = state & 0x80000000 ? 1 : -1;
            }
            bits.push({ indices, signs });
        }
        tables.push(bits);
    }
    projectionCache.set(dim, tables);
    return tables;
}

function signaturesOf(vec) {
    const projections = projectionsFor(vec.length);
    return projections.map((bits) => {
        let signature = 0;
        for (let bit = 0; bit < bits.length; bit++) {
            let sum = 0;
            const projection = bits[bit];
            for (let sample = 0; sample < projection.indices.length; sample++) sum += vec[projection.indices[sample]] * projection.signs[sample];
            if (sum >= 0) signature |= 1 << bit;
        }
        return signature;
    });
}

function annBuckets(items) {
    const signatures = items.map((item) => signaturesOf(item.vec));
    const exact = Array.from({ length: LSH_TABLES }, () => new Map());
    const coarse = Array.from({ length: LSH_TABLES }, () => new Map());
    for (let index = 0; index < items.length; index++) {
        for (let table = 0; table < LSH_TABLES; table++) {
            const signature = signatures[index][table];
            const exactBucket = exact[table].get(signature) || [];
            exactBucket.push(index);
            exact[table].set(signature, exactBucket);
            const coarseKey = signature & 0x0f;
            const coarseBucket = coarse[table].get(coarseKey) || [];
            coarseBucket.push(index);
            coarse[table].set(coarseKey, coarseBucket);
        }
    }
    return { signatures, exact, coarse };
}

// Sparse ANN candidate graph: multi-table random-hyperplane LSH формирует близкий пул, затем точный
// cosine оставляет top-K. В отличие от N sqlite-vec brute-force запросов, индекс строится один раз,
// а число exact distance evaluations ограничено bucket/candidate cap.
export function buildKnnCandidateGraph(_db, items, { threshold, candidateK = DEFAULT_CANDIDATE_K, acceptPair, exhaustive = false }: { threshold?: number; candidateK?: number; acceptPair?: (...args: any[]) => any; exhaustive?: boolean } = {}) {
    const adj = new Map<number, Set<number>>(items.map((_, i) => [i, new Set<number>()]));
    const simOf = new Map();
    const stats = { candidateComparisons: 0, thresholdMatches: 0, rejectedPairs: 0, distanceEvaluations: 0 };
    const addPair = (i, j, sim) => {
        stats.candidateComparisons++;
        if (sim < threshold) return;
        stats.thresholdMatches++;
        if (acceptPair && !acceptPair(items[i], items[j], sim)) {
            stats.rejectedPairs++;
            return;
        }
        adj.get(i).add(j);
        adj.get(j).add(i);
        simOf.set(simKey(i, j), +sim.toFixed(4));
    };
    const result = (k, engine) => ({ adj, simOf, ...stats, edgeCount: simOf.size, candidateK: k, engine });
    if (exhaustive) {
        for (let i = 0; i < items.length; i++) {
            for (let j = i + 1; j < items.length; j++) addPair(i, j, dot(items[i].vec, items[j].vec));
        }
        stats.distanceEvaluations = stats.candidateComparisons;
        return result(Math.max(0, items.length - 1), 'exact-cosine');
    }
    if (items.length < 2) return result(0, 'lsh-top-k');
    const seen = new Set();
    const topK = Math.max(1, Math.min(items.length - 1, Math.trunc(Number(candidateK) || DEFAULT_CANDIDATE_K)));
    const ann = annBuckets(items);
    const rawSimilarity = new Map();
    const similarity = (i, j) => {
        const key = simKey(i, j);
        if (!rawSimilarity.has(key)) {
            rawSimilarity.set(key, dot(items[i].vec, items[j].vec));
            stats.distanceEvaluations++;
        }
        return rawSimilarity.get(key);
    };
    for (let i = 0; i < items.length; i++) {
        const candidates = new Set<number>();
        const cap = Math.max(96, topK * 4);
        const addBucket = (bucket) => {
            for (const candidate of bucket || []) {
                if (candidate !== i) candidates.add(candidate);
                if (candidates.size >= cap) break;
            }
        };
        if (items.length <= topK + 1) {
            for (let j = 0; j < items.length; j++) if (j !== i) candidates.add(j);
        } else {
            // Точный bucket, затем Hamming-distance=1 multi-probe, затем более широкий 4-bit bucket.
            for (let table = 0; table < LSH_TABLES && candidates.size < cap; table++) addBucket(ann.exact[table].get(ann.signatures[i][table]));
            for (let table = 0; table < LSH_TABLES && candidates.size < cap; table++)
                for (let bit = 0; bit < LSH_BITS && candidates.size < cap; bit++) addBucket(ann.exact[table].get(ann.signatures[i][table] ^ (1 << bit)));
            for (let table = 0; table < LSH_TABLES && candidates.size < cap; table++) addBucket(ann.coarse[table].get(ann.signatures[i][table] & 0x0f));
            // Детеминированный минимум для очень маленьких/разреженных buckets; это k, не полный scan.
            for (let step = 1; candidates.size < topK && step < items.length; step++) candidates.add((i + step) % items.length);
        }
        const nearest = [...candidates]
            .map((j) => ({ j, sim: similarity(i, j) }))
            .sort((a, b) => b.sim - a.sim || a.j - b.j);
        let kept = 0;
        for (const { j, sim } of nearest) {
            const key = simKey(i, j);
            if (!seen.has(key)) {
                seen.add(key);
                addPair(i, j, sim);
            }
            if (sim < threshold) break;
            // An edge accepted from the other endpoint still fills a local slot.
            if (simOf.has(key) && ++kept === topK) break;
        }
    }
    return result(topK, 'lsh-top-k');
}

// Maximal-clique выдача исторически пересекалась (A входил в {A,B,C}, {A,B}, {A,C}). Для agent output
// полезнее один владелец на чанк. Жадно строим когерентные клики по убыванию degree/similarity и удаляем
// выбранных членов — семейства непересекающиеся, а цепочки A~B~C не превращаются в ложный мегакластер.
export function collapseCandidateFamilies(nodes, adj, simOf, minSize = 2) {
    const remaining = new Set(nodes.filter((i) => adj.get(i)?.size));
    const degrees = new Map([...remaining].map((i) => [i, [...adj.get(i)].filter((j) => remaining.has(j)).length]));
    const families = [];
    // Lazy heap: removals only reduce degree. Discard outdated entries when popped.
    type Seed = { id: number; degree: number };
    const heap: Seed[] = [];
    const higher = (a: Seed, b: Seed) => a.degree > b.degree || (a.degree === b.degree && a.id < b.id);
    const push = (id: number, degree: number) => {
        const value = { id, degree };
        let idx = heap.length;
        heap.push(value);
        while (idx > 0) {
            const parent = Math.floor((idx - 1) / 2);
            if (!higher(value, heap[parent])) break;
            heap[idx] = heap[parent];
            idx = parent;
        }
        heap[idx] = value;
    };
    const pop = () => {
        const value = heap[0], tail = heap.pop();
        if (heap.length) {
            let idx = 0;
            while (2 * idx + 1 < heap.length) {
                let child = 2 * idx + 1;
                if (child + 1 < heap.length && higher(heap[child + 1], heap[child])) child++;
                if (!higher(heap[child], tail)) break;
                heap[idx] = heap[child];
                idx = child;
            }
            heap[idx] = tail;
        }
        return value;
    };
    for (const [id,degree] of degrees) push(Number(id), degree);
    const remove = (i) => {
        remaining.delete(i);
        for (const j of adj.get(i)) {
            if (!remaining.has(j)) continue;
            const degree = degrees.get(j) - 1;
            degrees.set(j, degree);
            push(j, degree);
        }
    };
    while (heap.length) {
        const {id: seed, degree: bestDegree} = pop();
        if (!remaining.has(seed) || degrees.get(seed) !== bestDegree) continue;
        if (bestDegree === 0 && minSize > 1) break;
        const candidates = [...(adj.get(seed) || [])]
            .filter((i) => remaining.has(i))
            .sort((a, b) => (simOf.get(simKey(seed, b)) || 0) - (simOf.get(simKey(seed, a)) || 0));
        const family = [seed];
        for (const candidate of candidates) {
            if (family.every((member) => member === candidate || simOf.has(simKey(member, candidate)))) family.push(candidate);
        }
        if (family.length < minSize) {
            remove(seed);
            continue;
        }
        for (const member of family) remove(member);
        families.push(family);
    }
    return families;
}

// Найти семантические дубликаты. Возвращает кластеры (клики) близких чанков.
export function findDuplicates(
    root: string,
    cfg: CodeIntelConfig,
    {
        behavior = false,
        threshold = behavior ? 0.82 : 0.92,
        minLen = behavior ? 0 : 120,
        kinds = ['function', 'method'],
        dir, files, maxClusters = 50, candidateK = DEFAULT_CANDIDATE_K, scope = 'all', db: extDb,
    }: {
    behavior?: boolean;
    threshold?: number;
    minLen?: number;
    kinds?: string[];
    dir?: string;
    files?: string[];
    maxClusters?: number;
    candidateK?: number;
    scope?: string;
    db?: ReturnType<typeof openIndexDb>;
} = {},
) {
    if (!['all', 'production', 'test'].includes(scope)) throw new CodeIntelError(ErrorCode.BAD_ARGS, 'duplicates: scope must be all, production or test');
    if (!Number.isFinite(threshold) || threshold < -1 || threshold > 1 || !Number.isInteger(minLen) || minLen < 0
        || !Number.isInteger(maxClusters) || maxClusters < 0) {
        throw new CodeIntelError(ErrorCode.BAD_ARGS, 'duplicates: threshold must be in [-1, 1], min-len and max must be non-negative integers');
    }
    const span = createProfileSpan(root, 'duplicates.core', { scope, candidateK, behavior });
    const db = extDb || openIndexDb(root, { embedDim: cfg.embedDim });
    try {
        const embedderVersion = activeEmbedderVersion(cfg);
        const fileList = normalizeFiles(files);
        const scopedFiles = scope === 'all' ? fileList
            : (fileList || db.prepare('SELECT path FROM files').all().map((row) => row.path))
                .filter((path) => isTestPath(path) === (scope === 'test'));
        const coverage = vectorCoverage(db, { embedderVersion, kinds, minLen, dir, files: scopedFiles });
        const items = span.time('loadVectors', () => loadChunkVectors(db, cfg.embedDim, { kinds, minLen, dir, files: scopedFiles, embedderVersion, includeContent: behavior }));
        const rules = span.time('loadIgnoreRules', () => loadIgnoreRules(root, cfg));
        const parentByChunk = new Map(
            db
                .prepare('SELECT chunk_id,parent_chunk_id FROM chunks')
                .all()
                .map((row) => [Number(row.chunk_id), row.parent_chunk_id == null ? null : Number(row.parent_chunk_id)]),
        );

        // Persistent parent_chunk_id is the authoritative occurrence identity. Symbol suffix
        // normalization remains a compatibility guard for legacy/orphan #L and #C windows.
        const base = (s) => (s || '').replace(/#(?:L\d+|C\d+-\d+)$/, '');
        const owner = (item) => parentByChunk.get(Number(item.id)) ?? Number(item.id);
        const operations = new Map();
        const operationOf = (item) => {
            if (!operations.has(item.id)) operations.set(item.id, returnOperation(item));
            return operations.get(item.id);
        };
        let rejectedByReturnOperation = 0;
        // Рёбра: пары с косинусом ≥ threshold. Исключаем один блок (тот же базовый символ в том же файле:
        // функция vs её собственные окна, соседние окна одной функции) и игнор-пары.
        const graph = span.time('annCandidates', () =>
            buildKnnCandidateGraph(db, items, {
                threshold,
                candidateK,
                exhaustive: behavior && items.length <= EXACT_BEHAVIOR_LIMIT,
                acceptPair: (a, b) => {
                    if (a.file === b.file && owner(a) === owner(b)) return false;
                    if (behavior && a.file === b.file && (containsNestedFunction(a, b) || containsNestedFunction(b, a))) return false;
                    const missingPersistentParent =
                        (a.kind === 'window' && parentByChunk.get(Number(a.id)) == null) ||
                        (b.kind === 'window' && parentByChunk.get(Number(b.id)) == null);
                    const ba = base(a.symbol);
                    if (missingPersistentParent && ba && ba === base(b.symbol) && a.file === b.file) return false;
                    if (pairIgnored(a, b, rules)) return false;
                    if (behavior) {
                        const left = operationOf(a);
                        const right = operationOf(b);
                        if (left && right && left.key === right.key && left.value !== right.value) {
                            rejectedByReturnOperation++;
                            return false;
                        }
                    }
                    return true;
                },
            }),
        );
        const { adj, simOf } = graph;

        const member = (item) => ({
            symbol: item.symbol, kind: item.kind, loc: item.file + ':' + item.line, len: item.len,
            ...(behavior ? { file: item.file, line: item.line } : {}),
        });
        const pairSim = (i, j) => simOf.get(simKey(i, j));
        const buildCluster = (idx, loose) => {
            let maxSim = -Infinity;
            let sum = 0;
            let cnt = 0;
            for (let a = 0; a < idx.length; a++)
                for (let b = a + 1; b < idx.length; b++) {
                    const s = pairSim(idx[a], idx[b]);
                    if (s == null) continue;
                    maxSim = Math.max(maxSim, s);
                    sum += s;
                    cnt++;
                }
            return {
                size: idx.length,
                maxSim: cnt ? maxSim : 0,
                avgSim: cnt ? +(sum / cnt).toFixed(4) : 0,
                files: new Set(idx.map((i) => items[i].file)).size,
                loose: !!loose,
                members: idx
                    .map((i) => items[i])
                    .sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line)
                    .map(member),
            };
        };

        const families = span.time('collapseFamilies', () => collapseCandidateFamilies(items.map((_, i) => i), adj, simOf));
        const clusters = families.map((family) => buildCluster(family, family.length > NODE_CAP));
        clusters.sort((a, b) => b.maxSim - a.maxSim || b.size - a.size);
        // A disjoint cluster can use A with B even when A with C is also worth reviewing.
        const pairs = behavior ? [...simOf]
            .sort((a, b) => b[1] - a[1])
            .slice(0, maxClusters)
            .map(([key, similarity]) => ({
                similarity,
                members: key.split(',').map((index) => member(items[Number(index)])),
            })) : undefined;

        const result = {
            embedderVersion,
            mode: coverage.complete ? 'semantic' : 'semantic-partial',
            coverage,
            threshold,
            minLen,
            scope,
            scannedChunks: items.length,
            candidateK: graph.candidateK,
            candidateEngine: graph.engine,
            candidateComparisons: graph.candidateComparisons,
            distanceEvaluations: graph.distanceEvaluations,
            candidatePairsAboveThreshold: graph.thresholdMatches,
            rejectedPairs: graph.rejectedPairs,
            possiblePairs: (items.length * (items.length - 1)) / 2,
            pairsAboveThreshold: graph.edgeCount,
            clusterCount: clusters.length,
            clusters: clusters.slice(0, maxClusters),
            ...(behavior ? { behavior, pairs, rejectedByReturnOperation } : {}),
            advice:
                !coverage.complete && (behavior || clusters.length === 0)
                    ? `Проверена только активная часть vector index (${coverage.current}/${coverage.eligible}); отсутствие дублей пока не доказано.`
                    : behavior ? 'Пары и семейства — кандидаты. Сверьте входы, результаты и побочные эффекты перед объединением.' : undefined,
        };
        return span.finish(result, { meta: { scanned: items.length, clusters: clusters.length } });
    } catch (error) {
        span.fail(error);
        throw error;
    } finally {
        if (!extDb) db.close();
    }
}
