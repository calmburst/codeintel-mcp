import type { CodeIntelConfig } from '../core/config.mjs';
// knowledge: код и записи notepad (разобранные .agents/*.md, заметки агентов) одним ответом.
// Notepad — внешний HTTP-сервис: его отказ уходит в поле degraded, код отдаётся всё равно.
import { request } from 'node:http';
import { isAbsolute, relative } from 'node:path';
import { search } from '../search/hybrid.mjs';
import * as structural from '../structural/structural.mjs';
import { openIndexDb } from '../core/db.mjs';
import { CodeIntelError, ErrorCode } from '../core/log.mjs';

const DEFAULT_URL = 'http://127.0.0.1:7095';
const TIMEOUT_MS = 3000;
const QUERY_ANCHOR_FRAGMENTS = 3;
const QUERY_ANCHOR_LIMIT = 3;
const FILE_LIMIT = 20;

// node:http без пула, не fetch: параллельные fetch + process.exit CLI роняют Node 24 на Windows (assert uv async.c, код 127).
export function kbPost(root: string, path: string, body) {
    const base = (process.env.CODEINTEL_NOTEPAD_URL || DEFAULT_URL).replace(/\/+$/, '');
    return new Promise<{ units?: any[]; results?: any[] }>((resolve, reject) => {
        const headers = { 'content-type': 'application/json; charset=utf-8' };
        const req = request(`${base}${path}`, { method: 'POST', agent: false, headers, signal: AbortSignal.timeout(TIMEOUT_MS) }, (res) => {
            const chunks = [];
            let bytes = 0;
            res.on('data', chunk => {
                bytes += chunk.length;
                if (bytes > 1024 * 1024) res.destroy(new Error('notepad response exceeds 1 MiB'));
                else chunks.push(chunk);
            });
            res.on('error', reject);
            res.on('end', () => {
                const text = Buffer.concat(chunks).toString('utf8');
                if (res.statusCode >= 400) {
                    let detail = text.slice(0, 120);
                    try {
                        detail = String(JSON.parse(text)?.error ?? detail).slice(0, 120);
                    } catch {}
                    return reject(new Error(`notepad ${path}: HTTP ${res.statusCode} ${detail}`));
                }
                try {
                    resolve(JSON.parse(text));
                } catch (e) {
                    reject(e);
                }
            });
        });
        req.on('error', (e: NodeJS.ErrnoException) => reject(new Error(`notepad недоступен (${base}): ${e.code || e.message}`)));
        req.end(JSON.stringify({ ...body, project: root }));
    });
}

const compactUnit = (unit) => Object.fromEntries(Object.entries(unit).filter(([, v]) => v != null && !(Array.isArray(v) && !v.length)));

// Одна запись может прийти из нескольких источников: остаётся первое вхождение, via копит источники.
// Ключ уникален только внутри области: проектная и глобальная запись с одним ключом — разные записи.
export function mergeNotes(groups) {
    const byKey = new Map();
    for (const { via, units } of groups) {
        for (const unit of units) {
            const id = `${unit.scope ?? 'project'}\u0000${unit.key}`;
            const seen = byKey.get(id);
            if (!seen) byKey.set(id, compactUnit({ ...unit, via: via && [via] }));
            else if (via && !seen.via?.includes(via)) (seen.via ??= []).push(via);
        }
    }
    return [...byKey.values()];
}

const anchored = (file: string, symbol: string, limit?: number, via = symbol ? `${file}::${symbol}` : file) => ({
    via,
    path: '/kb/anchored',
    body: { file, symbol: symbol || undefined, limit },
});
const kbSearch = (query, k) => ({ via: 'search', path: '/kb/search', body: { query, k } });

// Частичный отказ (один из запросов) не выбрасывает уже полученные записи.
async function gather(root: string, requests) {
    const settled = await Promise.allSettled(requests.map(async r => {
        const response = await kbPost(root, r.path, r.body);
        const units = response?.units ?? response?.results;
        if (!Array.isArray(units) || !units.every(unit => unit && typeof unit.key === 'string'
            && (unit.symbols == null || (Array.isArray(unit.symbols) && unit.symbols.every(s => typeof s === 'string'))))) {
            throw new Error('notepad: invalid notes response');
        }
        return { via: r.via, units };
    }));
    const failed = settled.find((s) => s.status === 'rejected');
    const groups = settled.flatMap(s => s.status === 'fulfilled' ? [s.value] : []);
    return { notes: mergeNotes(groups), ...(failed ? { degraded: failed.reason.message } : {}) };
}

async function byQuery(root: string, cfg: CodeIntelConfig, query: string, k: number) {
    const found = await search(root, cfg, { query, k });
    const code = found.results.map(({ symbol, file, line, score }) => ({ symbol, file, line, score }));
    const anchors = new Map(found.results.slice(0, QUERY_ANCHOR_FRAGMENTS).map((r) => anchored(r.file, r.symbol, QUERY_ANCHOR_LIMIT)).map((req) => [req.via, req]));
    return { query, mode: found.mode, code, ...(await gather(root, [kbSearch(query, k), ...anchors.values()])) };
}

async function bySymbol(root: string, cfg: CodeIntelConfig, symbol, k: number) {
    const definitions = structural.localSymbolDefs(root, cfg, symbol).map(({ file, kind, line }) => ({ file, kind, line }));
    const files = [...new Set<string>(definitions.map((d) => d.file))].slice(0, k);
    return { symbol, definitions, ...(await gather(root, [...files.map((file) => anchored(file, symbol)), kbSearch(symbol, k)])) };
}

// line: null — привязка к символу, которого в файле по индексу уже нет.
async function byFile(root: string, cfg: CodeIntelConfig, file, limit: number) {
    const rel = (isAbsolute(file) ? relative(root, file) : file).replace(/\\/g, '/').replace(/^\.\//, '');
    const { notes, degraded } = await gather(root, [anchored(rel, null, limit, null)]);
    const names = [...new Set(notes.flatMap((n) => n.symbols || []))];
    const db = openIndexDb(root, { embedDim: cfg.embedDim });
    try {
        const symbols = names.map((name) => ({ name, line: structural.localSymbolDefs(root, cfg, name, { file: rel, db })[0]?.line ?? null }));
        return { file: rel, symbols, notes, ...(degraded ? { degraded } : {}) };
    } finally {
        db.close();
    }
}

export async function knowledge(root: string, cfg: CodeIntelConfig, { query, symbol, file, k }: { query?: string; symbol?: any; file?: string; k?: number } = {}) {
    const given = Object.entries({ query, symbol, file }).filter(([, v]) => typeof v === 'string' && v.trim());
    if (given.length !== 1) throw new CodeIntelError(ErrorCode.BAD_ARGS, 'нужен ровно один из query | symbol | file');
    const limit = Math.max(1, Math.min(50, Number(k) || 5));
    const [[by, value]] = given;
    if (by === 'query') return byQuery(root, cfg, value, limit);
    if (by === 'symbol') return bySymbol(root, cfg, value, limit);
    return byFile(root, cfg, value, k == null ? FILE_LIMIT : limit);
}

// Раздел context_pack: записи, привязанные к определению; отказ notepad не роняет пакет.
export async function anchoredSection(root: string, ref, limit: number) {
    if (!ref?.file) return [];
    try {
        const { units } = await kbPost(root, '/kb/anchored', { file: ref.file, symbol: ref.name, limit });
        return units.map(({ key, kind, tier, preview }) => compactUnit({ key, kind, tier, preview }));
    } catch (e) {
        return { unavailable: e.message };
    }
}
