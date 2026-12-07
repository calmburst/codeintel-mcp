// Eval-гейт per-symbol churn: проверяет, несёт ли churn по границам символа сигнал СВЕРХ per-FILE churn.
// Для каждого function/method-чанка целевых файлов берёт (start_line,end_line) из индекса и считает,
// сколько коммитов трогали именно этот диапазон строк (git log -L start,end:path). Сравнивает с общим
// числом коммитов файла. Гейт ценности: внутрифайловый разброс между горячими и холодными ≥3×.
import { spawnSync } from 'node:child_process';
import { writeFileSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadConfig } from '../src/core/config.mjs';
import { openIndexDb } from '../src/core/db.mjs';

const [rootArg, filesArg, capArg] = process.argv.slice(2);
if (!rootArg || !filesArg) throw new Error('Usage: node bench/churn-eval.mjs <root> <file[,file...]> [symbol-cap]');
const root = resolve(rootArg);
const fileArgs = filesArg.split(',').map((s) => s.trim()).filter(Boolean);
if (!fileArgs.length) throw new Error('At least one file is required');
const cap = Number(capArg || 80); // потолок числа символов (git log -L дорог на больших файлах)
const cfg = loadConfig(root);

// Число коммитов, трогавших диапазон строк символа. Sentinel-подсчёт устойчив к режиму вывода -L (патч/нет).
// status:'unknown' — git не смог проследить диапазон (новый/переименованный символ, сдвинутые строки).
function symbolChurn(start, end, path) {
    const r = spawnSync('git', ['-C', root, 'log', '-s', '-L', `${start},${end}:${path}`, '--format=__CIC__%H'], {
        encoding: 'utf8',
        timeout: 20000,
        maxBuffer: 64 * 1024 * 1024,
        windowsHide: true,
    });
    if (r.status !== 0 || r.error) return { count: null, status: 'unknown', err: (r.stderr || r.error?.message || '').slice(0, 120) };
    const count = (r.stdout || '').split('\n').filter((l) => l.startsWith('__CIC__')).length;
    return { count, status: 'ok' };
}

function fileChurn(path) {
    const r = spawnSync('git', ['-C', root, 'log', '--format=%H', '--', path], { encoding: 'utf8', timeout: 20000, maxBuffer: 16 * 1024 * 1024, windowsHide: true });
    if (r.status !== 0) return null;
    return (r.stdout || '').split('\n').filter(Boolean).length;
}

const db = openIndexDb(root, { embedDim: cfg.embedDim });
const median = (arr) => (arr.length ? [...arr].sort((a, b) => a - b)[Math.floor(arr.length / 2)] : 0);
const mean = (arr) => (arr.length ? arr.reduce((s, x) => s + x, 0) / arr.length : 0);

let md = `# Eval-гейт: per-symbol churn vs per-file churn (${root})\n\n`;
md += `Модель индекса: ${cfg.embedderVersion}. Цель — подтвердить цифрой, что churn по границам символа разделяет внутри файла (горячие/холодные ≥3×) и несёт сигнал сверх общего churn файла.\n\n`;

let verdictPass = true;
const summaryRows = [];

for (const fa of fileArgs) {
    // Точный путь из индекса (хранится относительным, со слешами). Берём самый короткий матч по basename.
    const fileRow = db.prepare('SELECT DISTINCT f.path FROM files f WHERE f.path = ? OR f.path LIKE ? ORDER BY length(f.path) ASC LIMIT 1').get(fa, `%/${fa}`);
    if (!fileRow) {
        md += `## ${fa}\n\n_файл не найден в индексе_\n\n`;
        verdictPass = false;
        continue;
    }
    const path = fileRow.path;
    const rows = db
        .prepare(
            "SELECT symbol_name AS name, start_line AS s, end_line AS e FROM chunks c JOIN files f ON f.file_id=c.file_id WHERE f.path=? AND c.kind IN ('function','method') AND c.symbol_name IS NOT NULL AND c.start_line IS NOT NULL AND c.end_line IS NOT NULL ORDER BY c.start_line",
        )
        .all(path);

    const fch = fileChurn(path);
    const measured = [];
    for (const row of rows.slice(0, cap)) {
        const { count, status } = symbolChurn(row.s, row.e, path);
        measured.push({ name: row.name, s: row.s, e: row.e, lines: row.e - row.s + 1, count, status });
    }

    const ok = measured.filter((m) => m.status === 'ok' && m.count != null);
    const counts = ok.map((m) => m.count).sort((a, b) => b - a);
    const med = median(counts);
    const mx = counts[0] || 0;
    const q = Math.max(1, Math.floor(counts.length / 4));
    const hot = counts.slice(0, q);
    const cold = counts.slice(-q);
    const ratioHotCold = mean(cold) > 0 ? mean(hot) / mean(cold) : mean(hot) > 0 ? Infinity : 0;
    const ratioMaxFile = fch ? mx / fch : null;
    const unknowns = measured.filter((m) => m.status !== 'ok').length;
    const pass = ok.length >= 6 && ratioHotCold >= 3;
    if (!pass) verdictPass = false;

    summaryRows.push({ file: fa, symbols: rows.length, measured: ok.length, fileChurn: fch, max: mx, median: med, ratioHotCold: +ratioHotCold.toFixed(2), maxVsFile: ratioMaxFile != null ? +ratioMaxFile.toFixed(2) : 'н/д', unknowns, pass });

    md += `## ${fa}  (\`${path}\`)\n\n`;
    md += `- function/method-символов в индексе: **${rows.length}** (измерено ${ok.length}${rows.length > cap ? `, потолок ${cap}` : ''})\n`;
    md += `- **per-FILE churn**: ${fch} коммитов (общий для ВСЕХ символов файла — бесполезен как прицел)\n`;
    md += `- **per-SYMBOL churn**: max ${mx}, медиана ${med}\n`;
    md += `- **горячие/холодные** (mean верхней четверти / нижней четверти): **${ratioHotCold === Infinity ? '∞' : ratioHotCold.toFixed(2)}×** ${ratioHotCold >= 3 ? '✅ ≥3×' : '❌ <3×'}\n`;
    md += `- max-symbol vs file: ${ratioMaxFile != null ? (ratioMaxFile * 100).toFixed(0) + '%' : 'н/д'} (насколько даже самый горячий символ ниже общего churn файла)\n`;
    md += `- unknown (история не прослежена): ${unknowns}\n\n`;
    md += `| символ | строки | churn |\n|---|---:|---:|\n`;
    for (const m of [...measured].sort((a, b) => (b.count ?? -1) - (a.count ?? -1))) {
        md += `| \`${m.name}\` | ${m.s}–${m.e} (${m.lines}) | ${m.status === 'ok' ? m.count : 'unknown'} |\n`;
    }
    md += '\n';
}

db.close();

md += `## Итог\n\n`;
md += `| файл | симв. | изм. | file-churn | max | медиана | гор/хол | max/file | unknown | гейт |\n|---|---:|---:|---:|---:|---:|---:|---:|---:|:--:|\n`;
for (const r of summaryRows) md += `| ${r.file} | ${r.symbols} | ${r.measured} | ${r.fileChurn} | ${r.max} | ${r.median} | ${r.ratioHotCold === Infinity ? '∞' : r.ratioHotCold}× | ${r.maxVsFile === 'н/д' ? 'н/д' : (r.maxVsFile * 100).toFixed(0) + '%'} | ${r.unknowns} | ${r.pass ? '✅' : '❌'} |\n`;
md += `\n**ВЕРДИКТ ГЕЙТА: ${verdictPass ? '✅ PASS — per-symbol churn несёт сигнал сверх per-file, разброс ≥3×. Реализуем.' : '❌ FAIL — разброс недостаточен, примитив не оправдан.'}**\n`;

const outDir = `${root}/debug_logs/codeintel-bench`;
mkdirSync(outDir, { recursive: true });
const outPath = `${outDir}/churn-eval.md`;
writeFileSync(outPath, md);
console.log(`written ${outPath}`);
console.log(`VERDICT: ${verdictPass ? 'PASS' : 'FAIL'}`);
process.exitCode = verdictPass ? 0 : 1;
for (const r of summaryRows) console.log(`  ${r.file}: file=${r.fileChurn} max=${r.max} median=${r.median} hot/cold=${r.ratioHotCold === Infinity ? 'inf' : r.ratioHotCold}x maxVsFile=${r.maxVsFile} unknown=${r.unknowns} ${r.pass ? 'PASS' : 'FAIL'}`);
