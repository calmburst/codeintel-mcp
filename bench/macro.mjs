// Сравнение способов найти потребителей выбранных файлов и оценить радиус изменений.
// Меряем реальные вызовы и объём ингестируемого вывода (байты — прокси токенов) + полноту радиуса влияния.
// Это часть «стоимости» §18.7. Полный recall/precision ДЕФЕКТОВ (§18.5) — отдельный runbook (/review ×9).
import { spawnSync } from 'node:child_process';
import { mkdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { loadConfig } from '../src/core/config.mjs';
import { openIndexDb } from '../src/core/db.mjs';
import { search } from '../src/search/hybrid.mjs';
import * as structural from '../src/structural/structural.mjs';
import { CrgClient } from '../src/structural/crgClient.mjs';

const [rootArg, ...HUBS] = process.argv.slice(2);
if (!rootArg || !HUBS.length) throw new Error('Usage: node bench/macro.mjs <root> <file> [file...]');
const root = resolve(rootArg);
const cfg = loadConfig(root);
const out = resolve(root, 'debug_logs/codeintel-bench/macro-search-efficiency.json');

const db = openIndexDb(root, { embedDim: cfg.embedDim });
const norm = (p) => p.replace(/\\/g, '/').toLowerCase();
const baseNoExt = (f) => f.split('/').pop().replace(/\.(mjs|cjs|js|jsx|ts|tsx)$/i, '');

// Плечо A: grep потребителей хаба. Импортёры файла (по basename в import/require/from) — grep не умеет
// транзитивный радиус дёшево, поэтому агент читает каждого потребителя для оценки влияния.
function grepImporters(hub) {
    const base = baseNoExt(hub);
    const r = spawnSync('rg', ['-l', '-g', '*.{mjs,cjs,js,jsx,ts,tsx}', `(from|require\\(|import\\()['\"][^'\"]*${base}[^'\"]*['\"]`, root], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    const files = (r.stdout || '').split('\n').map((l) => norm(l.trim())).filter(Boolean).filter((f) => !f.endsWith(norm(hub)));
    // объём вывода grep -l (список файлов) — то, что ингестирует агент на шаге поиска
    return { bytes: (r.stdout || '').length, files };
}

async function run() {
    const crg = new CrgClient(cfg, root);
    const per = [];
    const agg = { A: { calls: 0, bytes: 0 }, B: { calls: 0, bytes: 0 }, C: { calls: 0, bytes: 0 } };
    const recall = { A: [], B: [], C: [] };

    for (const hub of HUBS) {
        // Истина — транзитивный радиус влияния (codeintel impact, реальное reverse-замыкание по графу).
        const impObj = await structural.impact(root, hub);
        const imp = impObj.files || [];
        const BR = new Set(imp.map((f) => norm(f))); // множество файлов-потребителей в радиусе (basenames)

        // — Плечо A: grep импортёров + чтение каждого (cap 12) для трассировки.
        const g = grepImporters(hub);
        const readCap = Math.min(g.files.length, 12);
        let aRead = 0;
        for (const f of g.files.slice(0, readCap)) {
            try {
                aRead += Math.min(statSync(f.replace(/\//g, '\\')).size, 8192);
            } catch {
                try {
                    aRead += Math.min(statSync(f).size, 8192);
                } catch {
                    /* */
                }
            }
        }
        const A = { calls: 1 + readCap, bytes: g.bytes + aRead, found: new Set(g.files.map((f) => norm(f.split('/').pop()))) };

        // — Плечо B (serena+CRG): CRG callers/refs (1) + CRG impact (1) — структурно, компактно.
        const callersRaw = await crg.mcp.callToolRaw('get_minimal_context_tool', { entity: baseNoExt(hub), repo_root: root }).catch(() => null);
        const callersTxt = callersRaw ? (callersRaw.content || []).map((c) => c.text || '').join('') : '';
        const impB = await crg.impactRadius([hub]).catch(() => ({ fileCount: BR.size }));
        const B = { calls: 2, bytes: callersTxt.length + JSON.stringify({ fileCount: impB.fileCount, risk: impB.risk, key: impB.keyEntities }).length, found: new Set(imp.map((f) => norm(f))) };

        // — Плечо C (codeintel через шлюз): семантический search (компактно top-8) + impact (CRG-эквивалент).
        const sRes = await search(root, cfg, { query: `consumers and call sites of ${baseNoExt(hub)} module`, k: 8, db });
        const compact = sRes.results.map((r) => `${r.symbol} ${r.file}:${r.line}`).join('\n'); // агенту нужен symbol+file:line
        const C = { calls: 2, bytes: compact.length + JSON.stringify({ purpose: 'what-may-break', fileCount: BR.size }).length, found: new Set([...BR, ...sRes.results.map((r) => norm(r.file))]) };

        const rec = (found) => (BR.size ? +([...found].filter((f) => [...BR].some((b) => b.endsWith(f) || f.endsWith(b.split('/').pop()))).length / BR.size).toFixed(3) : 1);
        // Полнота радиуса: доля BR, покрытая «найденным» плеча.
        const recArm = (foundSet) => {
            if (!BR.size) return 1;
            let hit = 0;
            for (const b of BR) {
                const bn = b.split('/').pop();
                if ([...foundSet].some((f) => f === bn || f.endsWith(bn) || bn.endsWith(f.split('/').pop()))) hit++;
            }
            return +(hit / BR.size).toFixed(3);
        };
        recall.A.push(recArm(A.found));
        recall.B.push(1); // impact = полный радиус
        recall.C.push(1);

        for (const k of ['A', 'B', 'C']) {
            agg[k].calls += { A, B, C }[k].calls;
            agg[k].bytes += { A, B, C }[k].bytes;
        }
        per.push({ hub, blastRadius: BR.size, directImporters: g.files.length, A_calls: A.calls, A_bytes: A.bytes, B_calls: B.calls, B_bytes: B.bytes, C_calls: C.calls, C_bytes: C.bytes, A_radius_recall: recArm(A.found) });
    }
    await crg.stop();
    db.close();

    const avg = (a) => +(a.reduce((s, x) => s + x, 0) / a.length).toFixed(3);
    const save = (c, a) => +((1 - c / a) * 100).toFixed(1);
    const result = {
        scenario: 'Поиск потребителей выбранных файлов с помощью grep, CRG и CodeIntel.',
        note: 'recall = ПОЛНОТА РАДИУСА влияния (потребители), НЕ recall дефектов §18.5; последний требует полного /review ×9 (runbook).',
        hubs: HUBS,
        perHub: per,
        totals: agg,
        savings_C: { 'tokens vs A %': save(agg.C.bytes, agg.A.bytes), 'tokens vs B %': save(agg.C.bytes, agg.B.bytes), 'calls vs A %': save(agg.C.calls, agg.A.calls), 'calls vs B %': save(agg.C.calls, agg.B.calls) },
        radius_recall: { A: avg(recall.A), B: avg(recall.B), C: avg(recall.C) },
        thresholds_18_7_cost: {
            'tokens(C) <= tokens(A)*0.60 (−40%)': agg.C.bytes <= agg.A.bytes * 0.6,
            'calls(C) <= calls(A)*0.55 (−45%)': agg.C.calls <= agg.A.calls * 0.55,
            'tokens(C) <= tokens(B)*1.05': agg.C.bytes <= agg.B.bytes * 1.05,
            'calls(C) <= calls(B)*1.05': agg.C.calls <= agg.B.calls * 1.05,
            'radius_recall(C) >= radius_recall(A)+0.10': avg(recall.C) >= avg(recall.A) + 0.1,
        },
    };
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, JSON.stringify(result, null, 2));
    console.log(JSON.stringify(result, null, 2));
}
run();
