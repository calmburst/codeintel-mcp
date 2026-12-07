// Сравнение способов найти потребителей выбранных файлов и оценить радиус изменений.
// Меряем реальные вызовы и объём ингестируемого вывода (байты — прокси токенов) + полноту радиуса влияния.
// Это часть «стоимости» §18.7. Полный recall/precision ДЕФЕКТОВ (§18.5) — отдельный runbook (/review ×9).
import { spawnSync } from 'node:child_process';
import { mkdirSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, relative, resolve, sep } from 'node:path';
import { loadConfig } from '../src/core/config.mjs';
import { openIndexDb } from '../src/core/db.mjs';
import { search } from '../src/search/hybrid.mjs';
import * as structural from '../src/structural/structural.mjs';
import { radiusRecall } from './retrieval-metrics.mjs';
import { CrgClient } from '../src/structural/crgClient.mjs';

const [rootArg, ...HUBS] = process.argv.slice(2);
if (!rootArg || !HUBS.length) throw new Error('Usage: node bench/macro.mjs <root> <file> [file...]');
const root = resolve(rootArg);
const cfg = loadConfig(root);
const out = resolve(root, 'debug_logs/codeintel-bench/macro-search-efficiency.json');

const db = openIndexDb(root, { embedDim: cfg.embedDim });
const normalize = path => relative(root, resolve(root, path)).split(sep).join('/');
const known = new Set(db.prepare('SELECT path FROM files').all().map(row => row.path));
const byBasename = new Map();
for (const path of known) {
    const name = basename(path);
    byBasename.set(name, byBasename.has(name) ? null : path);
}
function observed(paths) {
    if (!Array.isArray(paths) || !paths.length) return null;
    const files = new Set();
    for (const path of paths) {
        const rel = normalize(path);
        if (known.has(rel)) files.add(rel);
        else if (rel === basename(rel) && byBasename.get(rel)) files.add(byBasename.get(rel));
        else return null;
    }
    return files;
}

// Независимый эталон — достижимые импортёры по индексированным рёбрам, без самого хаба.
const dependents = db.prepare(`WITH RECURSIVE reach(id) AS (
    SELECT file_id FROM files WHERE path=?
    UNION SELECT src_file_id FROM file_deps JOIN reach ON dst_file_id=reach.id
) SELECT path FROM files JOIN reach ON file_id=reach.id WHERE path<>?`);

function pathsInReply(value) {
    const paths = [];
    function visit(node) {
        if (Array.isArray(node)) { node.forEach(visit); return; }
        if (!node || typeof node !== 'object') return;
        for (const [key, item] of Object.entries(node)) {
            if (['path', 'file', 'file_path'].includes(key) && typeof item === 'string') paths.push(item);
            else if (['files', 'impacted_files', 'affected_files'].includes(key) && Array.isArray(item)) {
                for (const child of item) typeof child === 'string' ? paths.push(child) : visit(child);
            } else visit(item);
        }
    }
    visit(value);
    return observed(paths);
}

async function crgReply(crg, name, args) {
    try {
        const { text } = await crg.mcp.callTool(name, args);
        return { bytes: Buffer.byteLength(text), files: pathsInReply(JSON.parse(text)) };
    } catch (error) {
        return { bytes: Buffer.byteLength(String(error.message)), files: null };
    }
}
const baseNoExt = (f) => basename(f).replace(/\.(?:[cm]?[jt]s|[jt]sx)$/i, '');

// Плечо A: grep потребителей хаба. Импортёры файла (по basename в import/require/from) — grep не умеет
// транзитивный радиус дёшево, поэтому агент читает каждого потребителя для оценки влияния.
function grepImporters(hub) {
    const base = baseNoExt(hub);
    const escaped = base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const r = spawnSync('rg', ['-0', '-l', '-g', '*.{mjs,cjs,js,jsx,ts,tsx,mts,cts}', `(?:from\\s+|(?:require|import)\\(\\s*)['"][^'"]*${escaped}[^'"]*['"]`, '.'],
        { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    const files = (r.stdout || '').split('\0').filter(Boolean).map(normalize).filter(f => f !== normalize(hub));
    return { bytes: Buffer.byteLength(r.stdout || ''), files, measured: r.status === 0 || r.status === 1 };
}

async function run() {
    const crg = new CrgClient(cfg, root);
    const per = [];
    const agg = { A: { calls: 0, bytes: 0 }, B: { calls: 0, bytes: 0 }, C: { calls: 0, bytes: 0 } };
    const recall = { A: [], B: [], C: [] };

    try {
        for (const hub of HUBS) {
            const source = normalize(hub);
            const BR = new Set(dependents.all(source, source).map(row => row.path));

            // — Плечо A: grep импортёров + чтение каждого (cap 12) для трассировки.
            const g = grepImporters(hub);
            const readCap = Math.min(g.files.length, 12);
            let aRead = 0;
            for (const f of g.files.slice(0, readCap)) {
                aRead += Math.min(statSync(resolve(root, f)).size, 8192);
            }
            const A = { calls: 1 + readCap, bytes: g.bytes + aRead, found: g.measured ? new Set(g.files) : null };

            const context = await crgReply(crg, 'get_minimal_context_tool', { entity: baseNoExt(hub), repo_root: root });
            const impact = await crgReply(crg, 'get_impact_radius_tool', { changed_files: [hub], repo_root: root });
            const B = { calls: 2, bytes: context.bytes + impact.bytes,
                found: context.files && impact.files ? new Set([...context.files, ...impact.files]) : null };

            const sRes = await search(root, cfg, { query: `consumers and call sites of ${baseNoExt(hub)} module`, k: 8, db }).catch(() => null);
            const compact = sRes?.results.map(r => `${r.symbol} ${r.file}:${r.line}`).join('\n') ?? '';
            const impactC = await structural.impact(root, hub).catch(() => null);
            const searchPaths = observed(sRes?.results.map(r => r.file));
            const impactPaths = impactC?.found ? observed(impactC.files) : null;
            const C = { calls: 2, bytes: Buffer.byteLength(compact) + Buffer.byteLength(JSON.stringify(impactC)),
                found: searchPaths && impactPaths ? new Set([...searchPaths, ...impactPaths]) : null };

            for (const [arm, result] of Object.entries({ A, B, C })) recall[arm].push(radiusRecall(BR, result.found));
            for (const k of ['A', 'B', 'C']) {
                agg[k].calls += { A, B, C }[k].calls;
                agg[k].bytes += { A, B, C }[k].bytes;
            }
            per.push({ hub, blastRadius: BR.size, directImporters: g.files.length, A_calls: A.calls, A_bytes: A.bytes, B_calls: B.calls, B_bytes: B.bytes, C_calls: C.calls, C_bytes: C.bytes, A_radius_recall: recall.A.at(-1), B_radius_recall: recall.B.at(-1), C_radius_recall: recall.C.at(-1) });
        }
    } finally {
        await crg.stop();
        db.close();
    }

    const avg = values => values.length && values.every(Number.isFinite) ? values.reduce((sum, n) => sum + n, 0) / values.length : null;
    const radius_recall = Object.fromEntries(Object.entries(recall).map(([arm, values]) => [arm, avg(values)]));
    const save = (c, a) => +((1 - c / a) * 100).toFixed(1);
    const result = {
        scenario: 'Поиск потребителей выбранных файлов с помощью grep, CRG и CodeIntel.',
        note: 'Эталон — транзитивные импортёры по file_deps. Полнота считается по путям из фактической выдачи; null означает отсутствие измерения.',
        hubs: HUBS,
        perHub: per,
        totals: agg,
        savings_C: { 'tokens vs A %': save(agg.C.bytes, agg.A.bytes), 'tokens vs B %': save(agg.C.bytes, agg.B.bytes), 'calls vs A %': save(agg.C.calls, agg.A.calls), 'calls vs B %': save(agg.C.calls, agg.B.calls) },
        radius_recall,
        thresholds_18_7_cost: {
            'tokens(C) <= tokens(A)*0.60 (−40%)': agg.C.bytes <= agg.A.bytes * 0.6,
            'calls(C) <= calls(A)*0.55 (−45%)': agg.C.calls <= agg.A.calls * 0.55,
            'tokens(C) <= tokens(B)*1.05': agg.C.bytes <= agg.B.bytes * 1.05,
            'calls(C) <= calls(B)*1.05': agg.C.calls <= agg.B.calls * 1.05,
            'radius_recall(C) >= radius_recall(A)+0.10': Object.values(radius_recall).every(Number.isFinite) && radius_recall.C >= radius_recall.A + 0.1,
        },
    };
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, JSON.stringify(result, null, 2));
    console.log(JSON.stringify(result, null, 2));
    if (!Object.values(result.thresholds_18_7_cost).every(Boolean)) process.exitCode = 1;
}
run();
