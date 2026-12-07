// Калибровка find_existing на индексе и размеченной выборке запросов.
// Три режима ввода: английское намерение, русское намерение, черновик кода (code→code).
// Метрики: recall@1/@3/@5 по режимам + «пол» ложных срабатываний на заведомо отсутствующих концепциях.
// Цель — раздельные пороги вердикта по режимам (NL-query сжат, code-draft дискриминативен).
import { loadConfig } from '../src/core/config.mjs';
import { openIndexDb } from '../src/core/db.mjs';
import { findExisting } from '../src/search/findExisting.mjs';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const [rootArg, fixtureArg, outputArg] = process.argv.slice(2);
if (!rootArg || !fixtureArg) throw new Error('Usage: node bench/find-existing-eval.mjs <root> <fixture.json> [output.json]');
const root = resolve(rootArg);
const outPath = resolve(outputArg || resolve(root, 'debug_logs/codeintel-bench/find-existing-eval.json'));
const { known: KNOWN, novel: NOVEL } = JSON.parse(readFileSync(fixtureArg, 'utf8'));
if (!Array.isArray(KNOWN) || !KNOWN.length || !Array.isArray(NOVEL) || !NOVEL.length) {
    throw new Error('The fixture must contain non-empty known and novel arrays');
}
const cfg = loadConfig(root);
const db = openIndexDb(root, { embedDim: cfg.embedDim });
const K = 10;

const rankOf = (matches, sym) => {
    const i = matches.findIndex((m) => m.symbol === sym);
    return i < 0 ? null : i + 1;
};
const fieldOf = (matches, sym, f) => {
    const m = matches.find((x) => x.symbol === sym);
    return m ? m[f] : null;
};

async function run(payload) {
    const r = await findExisting(root, cfg, { ...payload, k: K, db });
    return { topSim: r.topSim, topLex: r.topLex, verdict: r.verdict, matches: r.matches };
}
const rowFor = (res, sym) => ({ topSim: res.topSim, topLex: res.topLex, rank: rankOf(res.matches, sym), simTrue: fieldOf(res.matches, sym, 'sim'), lexTrue: fieldOf(res.matches, sym, 'lex'), verdict: res.verdict });

const knownRows = [];
for (const c of KNOWN) {
    knownRows.push({
        sym: c.sym,
        en: rowFor(await run({ intent: c.en }), c.sym),
        ru: rowFor(await run({ intent: c.ru }), c.sym),
        code: rowFor(await run({ code: c.code }), c.sym),
    });
}

const novelRows = [];
for (const c of NOVEL) {
    const en = await run({ intent: c.en });
    const code = await run({ code: c.code });
    novelRows.push({ label: c.label, enTopSim: en.topSim, enTopLex: en.topLex, enVerdict: en.verdict, codeTopSim: code.topSim, codeTopLex: code.topLex, codeVerdict: code.verdict });
}
db.close();

// Агрегаты.
const recall = (rows, mode, n) => +(rows.filter((r) => r[mode].rank != null && r[mode].rank <= n).length / rows.length).toFixed(3);
const stat = (xs) => {
    const a = xs.filter((x) => x != null).sort((p, q) => p - q);
    return a.length ? { min: +a[0].toFixed(4), median: +a[Math.floor(a.length / 2)].toFixed(4), max: +a[a.length - 1].toFixed(4) } : null;
};
const tally = (rows, getV) => rows.reduce((m, r) => ((m[getV(r)] = (m[getV(r)] || 0) + 1), m), {});

const summary = {
    modes: {
        en: { recall1: recall(knownRows, 'en', 1), recall3: recall(knownRows, 'en', 3), recall5: recall(knownRows, 'en', 5), simTrue: stat(knownRows.map((r) => r.en.simTrue)), lexTrue: stat(knownRows.map((r) => r.en.lexTrue)) },
        ru: { recall1: recall(knownRows, 'ru', 1), recall3: recall(knownRows, 'ru', 3), recall5: recall(knownRows, 'ru', 5), simTrue: stat(knownRows.map((r) => r.ru.simTrue)), lexTrue: stat(knownRows.map((r) => r.ru.lexTrue)) },
        code: { recall1: recall(knownRows, 'code', 1), recall3: recall(knownRows, 'code', 3), recall5: recall(knownRows, 'code', 5), simTrue: stat(knownRows.map((r) => r.code.simTrue)), lexTrue: stat(knownRows.map((r) => r.code.lexTrue)) },
    },
    // Ключевая разделимость: лексическая корроборация истинной цели против «пола» novel.
    separation: {
        knownTrueLex_en: stat(knownRows.map((r) => r.en.lexTrue)),
        knownTrueLex_code: stat(knownRows.map((r) => r.code.lexTrue)),
        novelTopLex_en: stat(novelRows.map((r) => r.enTopLex)),
        novelTopLex_code: stat(novelRows.map((r) => r.codeTopLex)),
        novelTopSim_en: stat(novelRows.map((r) => r.enTopSim)),
        novelTopSim_code: stat(novelRows.map((r) => r.codeTopSim)),
    },
    verdicts: {
        known_en: tally(knownRows, (r) => r.en.verdict),
        known_code: tally(knownRows, (r) => r.code.verdict),
        novel_en: tally(novelRows, (r) => r.enVerdict),
        novel_code: tally(novelRows, (r) => r.codeVerdict),
    },
};

const out = { model: cfg.embedderVersion, summary, knownRows, novelRows };
mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, JSON.stringify(out, null, 2));
console.log(JSON.stringify(summary, null, 2));
