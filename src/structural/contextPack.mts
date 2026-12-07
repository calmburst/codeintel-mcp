import type { CodeIntelConfig } from '../core/config.mjs';
// context_pack — точный контекст одного или нескольких определений. Идентичность символа всегда
// разрешается до file+kind+name+line; старый API {symbol,file,k} остаётся поддержанным.
import { openIndexDb } from '../core/db.mjs';
import { loadChunkVectors, dot } from '../search/cosine.mjs';
import { knn } from '../search/vector.mjs';
import { coverageAffected, coverageMatrixSize } from '../checks/coverage.mjs';
import * as structural from './structural.mjs';
import { prefetchChurn } from './churn.mjs';
import { CodeIntelError, ErrorCode } from '../core/log.mjs';
import { activeEmbedderVersion } from '../embed/embedder.mjs';
import { anchoredSection } from '../agent/knowledge.mjs';

const SECTION_ORDER = ['definition', 'callers', 'callees', 'coveringTests', 'semanticNeighbors', 'churn', 'knowledge'];
const COMPACT_BODY_CHARS = 1800;
const MIN_BUDGET_CHARS = 128;

function selectedSections(value) {
    if (!value) return new Set(SECTION_ORDER);
    const items = Array.isArray(value) ? value : String(value).split(',');
    const out = new Set(items.map((item) => String(item).trim()).filter(Boolean));
    const invalid = [...out].filter((name) => !SECTION_ORDER.includes(name));
    if (invalid.length) throw new CodeIntelError(ErrorCode.BAD_ARGS, `неизвестные sections: ${invalid.join(', ')}`);
    return out;
}

function compactBody(body, limit = COMPACT_BODY_CHARS) {
    if (!body || body.length <= limit) return { body, bodyChars: body?.length || 0, bodyTruncated: false };
    const tail = Math.min(280, Math.floor(limit / 4));
    const head = Math.max(0, limit - tail - 24);
    return { body: `${body.slice(0, head)}\n/* … compact … */\n${body.slice(-tail)}`, bodyChars: body.length, bodyTruncated: true };
}

function pickDefinition(defs, requested) {
    let candidates = defs;
    if (requested.file) {
        const byFile = candidates.filter((def) => def.file === requested.file);
        if (byFile.length) candidates = byFile;
    }
    if (requested.kind) {
        candidates = candidates.filter((def) => String(def.kind || '').toLowerCase() === requested.kind.toLowerCase());
        if (!candidates.length) return null;
    }
    if (requested.line) {
        candidates = candidates.filter((def) => Number(def.line || 0) === requested.line);
        if (!candidates.length) return null;
    }
    return candidates[0] || null;
}

function definitionBody(db, ref) {
    if (!ref?.name || !ref.file || !ref.kind || !ref.line) return null;
    return (
        db
            .prepare(
                `SELECT c.chunk_id,c.content,c.start_line AS s,c.end_line AS e,c.kind
                 FROM symbols s
                 JOIN files f ON f.file_id=s.file_id
                 JOIN chunks c ON c.file_id=s.file_id
                              AND c.symbol_name=s.name
                              AND lower(c.kind)=lower(s.kind)
                              AND c.end_line=s.end_line
                              AND c.start_line<=s.start_line
                              AND c.kind<>'window'
                 WHERE s.name=? AND f.path=? AND lower(s.kind)=lower(?) AND s.start_line=?
                 ORDER BY c.start_line DESC,c.chunk_id
                 LIMIT 1`,
            )
            .get(ref.name, ref.file, ref.kind, ref.line) || null
    );
}

function symbolLinesForChunks(db, items) {
    if (!items.length) return new Map();
    const rows = db
        .prepare(
            `SELECT c.chunk_id,c.start_line AS chunkLine,s.start_line AS symbolLine
             FROM chunks c
             JOIN symbols s ON s.file_id=c.file_id
                           AND s.name=c.symbol_name
                           AND lower(s.kind)=lower(c.kind)
                           AND s.end_line=c.end_line
                           AND s.start_line>=c.start_line
             WHERE c.chunk_id IN (${items.map(() => '?').join(',')})`,
        )
        .all(...items.map((item) => item.id));
    const best = new Map();
    for (const row of rows) {
        const key = String(row.chunk_id);
        const distance = Number(row.symbolLine) - Number(row.chunkLine);
        const current = best.get(key);
        if (!current || distance < current.distance) best.set(key, { line: Number(row.symbolLine), distance });
    }
    return new Map([...best].map(([key, value]) => [key, value.line]));
}

function compactGraph(value, key, k: number) {
    if (!value || !Array.isArray(value[key])) return value;
    const total = value.count ?? value[key].length;
    const items = value[key].slice(0, Math.max(1, k));
    return { ...value, count: total, [key]: items, truncated: total > items.length };
}

function jsonChars(value) {
    return JSON.stringify(value).length;
}

function refreshBudgetUsed(value) {
    if (!value?.budget) return jsonChars(value);
    for (let i = 0; i < 10; i++) {
        const used = jsonChars(value);
        if (value.budget.used === used) return used;
        value.budget.used = used;
    }
    return jsonChars(value);
}

function checkedBudget(value, fallback) {
    if (value == null) return fallback;
    const limit = Math.trunc(Number(value));
    if (!Number.isFinite(limit) || limit < MIN_BUDGET_CHARS) {
        throw new CodeIntelError(ErrorCode.BAD_ARGS, `budget_chars должен быть целым числом >= ${MIN_BUDGET_CHARS}`);
    }
    return limit;
}

function minimalBudgetResult(limit: number, extra: Record<string, any> = {}) {
    let value: { omitted: boolean; reason?: string; budget: { limit: number; used: number; truncated: boolean } } = { ...extra, omitted: true, reason: 'budget_chars', budget: { limit, used: 0, truncated: true } };
    refreshBudgetUsed(value);
    if (jsonChars(value) <= limit) return value;
    value = { omitted: true, budget: { limit, used: 0, truncated: true } };
    refreshBudgetUsed(value);
    return value;
}

// Бюджет применяется после сбора, чтобы одинаково ограничивать данные из всех backends.
function fitBudget(pack, rawLimit) {
    if (rawLimit == null || rawLimit === Infinity) return pack;
    const limit = checkedBudget(rawLimit, null);
    let truncated = false;
    const size = () => jsonChars(pack);
    if (size() > limit && typeof pack.sections.definition?.body === 'string') {
        const body = pack.sections.definition.body;
        const excess = size() - limit;
        const keep = Math.max(0, body.length - excess - 96);
        pack.sections.definition.body = keep ? body.slice(0, keep) + '\n/* … budget_chars … */' : null;
        pack.sections.definition.bodyTruncated = true;
        pack.sections.definition.bodyChars ??= body.length;
        truncated = true;
    }
    for (const [section, key] of [
        ['semanticNeighbors', null],
        ['callees', 'callees'],
        ['callers', 'callers'],
        ['knowledge', null],
        ['coveringTests', null],
    ]) {
        if (size() <= limit) break;
        const value = pack.sections[section];
        if (Array.isArray(value) && value.length > 1) {
            pack.sections[section] = value.slice(0, 1);
            pack.sections[section + 'Meta'] = { total: value.length, truncated: true };
            truncated = true;
        } else if (key && Array.isArray(value?.[key]) && value[key].length > 1) {
            pack.sections[section] = { ...value, [key]: value[key].slice(0, 1), truncated: true };
            truncated = true;
        }
    }
    for (const section of ['semanticNeighbors', 'churn', 'callees', 'callers', 'knowledge', 'coveringTests']) {
        if (size() <= limit) break;
        if (pack.sections[section] != null) {
            pack.sections[section] = { omitted: true, reason: 'budget_chars' };
            truncated = true;
        }
    }
    if (size() > limit && pack.sections.definition) {
        const def = pack.sections.definition;
        pack.sections.definition = { primary: def.primary, identity: def.identity, body: null, omitted: true, reason: 'budget_chars' };
        truncated = true;
    }
    pack.budget = { limit, used: 0, truncated };
    refreshBudgetUsed(pack);
    // Для экстремально малого бюджета сохраняем только идентичность и явный сигнал усечения.
    if (jsonChars(pack) > limit) {
        const identity = pack.identity
            ? { name: String(pack.identity.name || '').slice(0, 64), file: String(pack.identity.file || '').slice(0, 96), kind: pack.identity.kind, line: pack.identity.line }
            : null;
        return minimalBudgetResult(limit, { symbol: String(pack.symbol || '').slice(0, 64), identity, mode: pack.mode });
    }
    return pack;
}

function prepareOne(root: string, cfg: CodeIntelConfig, requestedInput, db) {
    const requested = structural.qualifiedSymbol(requestedInput);
    if (!requested.name) throw new CodeIntelError(ErrorCode.BAD_ARGS, 'нужен symbol/name');
    const allDefs = structural.localSymbolDefs(root, cfg, requested.name, { db });
    const def = pickDefinition(allDefs, requested);
    const resolved = def?.identity || null;
    const fileFallback = Boolean(requested.file && resolved && requested.file !== resolved.file);
    let bodyRow = null;
    let bodyError = null;
    if (resolved) {
        try {
            bodyRow = definitionBody(db, resolved);
        } catch (error) {
            bodyError = error;
        }
    }
    return { requested, allDefs, def, resolved, fileFallback, bodyRow, bodyError };
}

async function buildOne(root: string, cfg: CodeIntelConfig, prepared, { k, mode, sections, budgetChars, db, churnEntry, knowledge }) {
    const { requested, allDefs, def, resolved, fileFallback, bodyRow, bodyError } = prepared;
    const pack = {
        symbol: requested.name,
        identity: resolved || requested,
        mode,
        resolution: {
            found: Boolean(def),
            requested,
            fallback: fileFallback,
            exactKind: !requested.kind || Boolean(def && String(def.kind || '').toLowerCase() === requested.kind.toLowerCase()),
            exactLine: !requested.line || Boolean(def && Number(def.line) === requested.line),
            ...(fileFallback ? { note: `requested file ${requested.file} не содержит символ; использовано ${resolved.file}` } : {}),
        },
        sections: {} as Record<string, unknown>,
    };

    if (sections.has('definition')) {
        try {
            if (bodyError) throw bodyError;
            const visibleDefs = !def && (requested.kind || requested.line) ? [] : requested.file && def ? [def] : allDefs;
            const bodyInfo = mode === 'compact' ? compactBody(bodyRow?.content || null) : { body: bodyRow?.content || null };
            pack.sections.definition = {
                locations: visibleDefs.map((item) => `${item.file}:${item.line}`),
                definitions: visibleDefs.map((item) => item.identity),
                primary: def ? `${def.file}:${def.line}` : null,
                identity: resolved,
                ...bodyInfo,
            };
        } catch (error) {
            pack.sections.definition = { error: error.message };
        }
    }

    if (sections.has('callers')) {
        try {
            const value = resolved ? structural.callers(root, resolved) : { symbol: requested.name, resolved: false, count: 0, callers: [] };
            pack.sections.callers = mode === 'compact' ? compactGraph(value, 'callers', k) : value;
        } catch (error) {
            pack.sections.callers = { unavailable: error.message };
        }
    }
    if (sections.has('callees')) {
        try {
            const value = resolved ? structural.callees(root, resolved) : { symbol: requested.name, resolved: false, count: 0, callees: [] };
            pack.sections.callees = mode === 'compact' ? compactGraph(value, 'callees', k) : value;
        } catch (error) {
            pack.sections.callees = { unavailable: error.message };
        }
    }
    if (sections.has('coveringTests')) {
        try {
            const tests = resolved ? coverageAffected(db, { changedSymbols: [resolved] }) : [];
            pack.sections.coveringTests = tests.length === 0 && coverageMatrixSize(db) === 0
                ? { built: false, note: 'coverage-matrix не построена; `codeintel coverage` — тяжёлая L2, только по явному запросу' }
                : mode === 'compact'
                  ? tests.slice(0, k)
                  : tests;
            if (mode === 'compact' && tests.length > k) pack.sections.coveringTestsMeta = { total: tests.length, truncated: true };
        } catch (error) {
            pack.sections.coveringTests = { unavailable: error.message };
        }
    }
    if (sections.has('semanticNeighbors')) {
        try {
            const kinds = ['function', 'method'];
            const embedderVersion = activeEmbedderVersion(cfg);
            const anchors = resolved ? loadChunkVectors(db, cfg.embedDim, { symbols: [resolved.name], kinds, files: [resolved.file], embedderVersion }) : [];
            // Chunk start can precede the symbol line (for example a decorated Python
            // declaration), so bind the vector to the exact body chunk selected above.
            // Never borrow an embedding from an identically named sibling.
            const anchor = bodyRow?.chunk_id == null ? null : anchors.find((item) => String(item.id) === String(bodyRow.chunk_id));
            if (anchor) {
                const hits = knn(db, anchor.vec, Math.max(1, k + 1), { kinds, embedderVersion });
                const items = loadChunkVectors(db, cfg.embedDim, { ids: hits.map((hit) => hit.chunk_id), kinds, embedderVersion });
                const symbolLines = symbolLinesForChunks(db, items);
                pack.sections.semanticNeighbors = items
                    .filter((item) => item.id !== anchor.id)
                    .map((item) => {
                        const identity = structural.qualifiedSymbol({
                            name: item.symbol,
                            file: item.file,
                            kind: item.kind,
                            line: symbolLines.get(String(item.id)) ?? item.line,
                        });
                        return { symbol: item.symbol, identity, loc: `${item.file}:${identity.line}`, sim: +dot(anchor.vec, item.vec).toFixed(4) };
                    })
                    .sort((a, b) => b.sim - a.sim)
                    .slice(0, k);
            } else {
                pack.sections.semanticNeighbors = { note: 'qualified symbol не имеет эмбеддинга' };
            }
        } catch (error) {
            pack.sections.semanticNeighbors = { error: error.message };
        }
    }
    if (sections.has('churn')) {
        pack.sections.churn = resolved?.file
            ? { ...(churnEntry?.file || { totalCommits: 0, recent: [] }), symbol: churnEntry?.symbol || { count: null, status: 'unknown' } }
            : { totalCommits: 0, recent: [], symbol: { count: null, status: 'unknown' } };
    }
    if (sections.has('knowledge')) pack.sections.knowledge = knowledge;
    return fitBudget(pack, budgetChars);
}

// Одиночный контракт: contextPack(root,cfg,{symbol,file,k,db}) → прежняя форма pack.
// Batch-контракт: {symbols:[string|{name,file,kind,line}], mode, sections, budget_chars} → {count,packs}.
export async function contextPack(root: string, cfg: CodeIntelConfig, opts: Record<string, any> = {}) {
    const batchInputs = Array.isArray(opts.symbols) && opts.symbols.length
        ? opts.symbols
        : [typeof opts.symbol === 'object' ? opts.symbol : { name: opts.symbol, file: opts.file, kind: opts.kind, line: opts.line }];
    if (!batchInputs[0] || !(typeof batchInputs[0] === 'string' ? batchInputs[0] : batchInputs[0].name || batchInputs[0].symbol)) {
        throw new CodeIntelError(ErrorCode.BAD_ARGS, 'нужен symbol или непустой symbols[]');
    }
    const isBatch = Array.isArray(opts.symbols);
    const mode = opts.mode || (isBatch ? 'compact' : 'full');
    if (!['compact', 'full'].includes(mode)) throw new CodeIntelError(ErrorCode.BAD_ARGS, 'mode должен быть compact или full');
    const sections = selectedSections(opts.sections);
    const k = Math.max(1, Math.min(50, Number(opts.k) || 6));
    const requestedBudget = opts.budget_chars ?? opts.budgetChars;
    const totalBudget = checkedBudget(requestedBudget, isBatch ? 24000 : null);
    const wrapperReserve = isBatch ? 256 : 0;
    const perPackBudget = totalBudget == null
        ? null
        : Math.max(MIN_BUDGET_CHARS, Math.floor(Math.max(MIN_BUDGET_CHARS, totalBudget - wrapperReserve) / batchInputs.length));
    const db = opts.db || openIndexDb(root, { embedDim: cfg.embedDim });
    try {
        const prepared = batchInputs.map((input) => prepareOne(root, cfg, typeof input === 'string' ? { name: input } : input, db));
        const churnBatch = sections.has('churn')
            ? prefetchChurn(
                  root,
                  prepared.map((item) => ({
                      file: item.resolved?.file || null,
                      start: Number.isInteger(item.bodyRow?.s) ? item.bodyRow.s : null,
                      end: Number.isInteger(item.bodyRow?.e) ? item.bodyRow.e : null,
                  })),
              )
            : null;
        const knowledgeBatch = sections.has('knowledge')
            ? await Promise.all(prepared.map((item) => anchoredSection(root, item.resolved, mode === 'compact' ? k : undefined)))
            : null;
        const packs = [];
        for (let i = 0; i < prepared.length; i++) {
            packs.push(await buildOne(root, cfg, prepared[i], { k, mode, sections, budgetChars: perPackBudget, db, churnEntry: churnBatch?.entries[i], knowledge: knowledgeBatch?.[i] }));
        }
        if (!isBatch) return packs[0];
        const requestedCount = batchInputs.length;
        const batch = {
            mode,
            count: packs.length,
            requestedCount,
            returnedCount: packs.length,
            omittedCount: 0,
            packs,
            ...(churnBatch
                ? { diagnostics: { churnGitProcesses: churnBatch.gitProcesses, churnPatchProcesses: churnBatch.patchGitProcesses } }
                : {}),
            budget: { limit: totalBudget, used: 0, truncated: packs.some((pack) => pack.budget?.truncated) },
        };
        const result: typeof batch & { truncatedPacks?: number } = batch;
        refreshBudgetUsed(result);
        if (result.budget.used > totalBudget) {
            // If every identity cannot fit, counts remain exact: callers can retry omitted inputs
            // with a larger budget instead of assuming that a shortened array was complete.
            result.truncatedPacks = 0;
            result.budget.truncated = true;
            while (result.packs.length > 0 && refreshBudgetUsed(result) > totalBudget) {
                result.packs.pop();
                result.count = result.packs.length;
                result.returnedCount = result.packs.length;
                result.omittedCount = requestedCount - result.packs.length;
                result.truncatedPacks = result.omittedCount;
            }
            refreshBudgetUsed(result);
        }
        if (refreshBudgetUsed(result) > totalBudget) {
            return minimalBudgetResult(totalBudget, {
                mode,
                requestedCount,
                returnedCount: 0,
                omittedCount: requestedCount,
            });
        }
        return result;
    } finally {
        if (!opts.db) db.close();
    }
}
