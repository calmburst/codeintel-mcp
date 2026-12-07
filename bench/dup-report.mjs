// Отчёт о семантических дублях, сгруппированных по приоритету
// разбора (кросс-файловые семейства → внутрифайловые → тест-фикстуры) с рекомендациями на вынос.
import { loadConfig } from '../src/core/config.mjs';
import { findDuplicates } from '../src/search/duplicates.mjs';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const root = resolve(process.argv[2] || process.cwd());
const threshold = Number(process.argv[3] || 0.88);
const minLen = Number(process.argv[4] || 200);
const output = resolve(process.argv[5] || resolve(root, 'debug_logs/codeintel-bench/dry-findings.md'));
const cfg = loadConfig(root);
const isTest = (p) => /(^|\/)test\/|__tests__|\.test\.|\.spec\.|\/fixtures\//.test(p);

const res = findDuplicates(root, cfg, { threshold, minLen, maxClusters: 300 });
const prod = res.clusters.filter((c) => c.members.every((m) => !isTest(m.loc)));
const tests = res.clusters.filter((c) => c.members.some((m) => isTest(m.loc)));
const crossFile = prod.filter((c) => c.files > 1).sort((a, b) => b.size - a.size || b.maxSim - a.maxSim);
const sameFile = prod.filter((c) => c.files === 1);

const hint = (c) => {
    if (c.maxSim >= 0.98) return 'идентичные/почти идентичные тела — вынести в общий модуль, оставить тонкие обёртки';
    if (c.maxSim >= 0.93) return 'очень близкие — выделить общую часть в хелпер, параметризовать различия';
    return 'близкие по смыслу — проверить, оправдано ли дублирование, по возможности объединить';
};
const fam = (c) => {
    const names = [...new Set(c.members.map((m) => (m.symbol || '').replace(/[0-9]+$/, '')))];
    return names.length === 1 ? names[0] : c.members.map((m) => m.symbol).join(' / ');
};

let md = '# Семантические дубликаты для разбора\n\n';
md += `Источник: codeintel duplicates (косинус ${cfg.embedderVersion}, клики Bron–Kerbosch). `;
md += `Порог ${threshold}, мин. длина тела ${minLen}. Просканировано чанков ${res.scannedChunks}, пар ${res.pairsAboveThreshold}.\n`;
md += `Кросс-файловых семейств: ${crossFile.length}; внутрифайловых кластеров: ${sameFile.length}; тест-фикстур: ${tests.length}.\n\n`;
md += `> Семантические дубли (по смыслу, не по точному совпадению) — кандидаты на DRY. Часть внутрифайловых и SSoT-пар намеренна (edge/node, sibling-геттеры) — нужна ручная оценка.\n\n`;

md += `## A. Кросс-файловые семейства — приоритет на вынос в общий хелпер\n\n`;
let n = 1;
for (const c of crossFile) {
    md += `### A${n}. ${fam(c)} — ${c.size} копий в ${c.files} файлах (sim ${c.maxSim}, когезия ${c.avgSim})\n`;
    for (const m of c.members) md += `- \`${m.symbol || '(anon)'}\` [${m.kind}] — ${m.loc} (${m.len} симв.)\n`;
    md += `→ ${hint(c)}\n\n`;
    n++;
}

md += `## B. Внутрифайловые кластеры — проверить (часть намеренные sibling-функции)\n\n`;
n = 1;
for (const c of sameFile.sort((a, b) => b.maxSim - a.maxSim).slice(0, 40)) {
    md += `### B${n}. ${c.members[0].loc.split(':')[0]} — ${c.size} близких (sim ${c.maxSim})\n`;
    for (const m of c.members) md += `- \`${m.symbol || '(anon)'}\` — ${m.loc}\n`;
    md += '\n';
    n++;
}

md += `## C. Тест-фикстуры — дублирующийся бойлерплейт (общий setup/factory, по желанию)\n\n`;
for (const c of tests.sort((a, b) => b.size - a.size).slice(0, 15)) {
    md += `- sim ${c.maxSim}, ${c.size} блоков: ${c.members.slice(0, 5).map((m) => (m.symbol || '?') + '@' + m.loc.split('/').pop()).join(', ')}${c.size > 5 ? ' …' : ''}\n`;
}

// D. Фрагмент-дубли ВНУТРИ функций (суб-чанковые окна) — кросс-файловые, не видны на уровне целых функций.
const fragRes = findDuplicates(root, cfg, { threshold: 0.93, minLen: 250, kinds: ['window'], maxClusters: 300 });
const fragCross = fragRes.clusters
    .filter((c) => c.members.every((m) => !isTest(m.loc)) && new Set(c.members.map((m) => m.loc.split(':')[0])).size > 1)
    .sort((a, b) => b.maxSim - a.maxSim)
    .slice(0, 25);
md += `\n## D. Фрагмент-дубли ВНУТРИ функций (суб-чанковые окна, кросс-файловые)\n\n`;
md += `Идентичные участки кода внутри (возможно разных) функций — не видны на уровне целых функций. Локация = строка фрагмента.\n\n`;
let f = 1;
for (const c of fragCross) {
    md += `### D${f}. sim ${c.maxSim} — ${c.size} фрагментов\n`;
    for (const m of c.members) md += `- \`${m.symbol}\` — ${m.loc}\n`;
    md += '\n';
    f++;
}

mkdirSync(dirname(output), { recursive: true });
writeFileSync(output, md);
console.log('written', output, '| кросс-файл:', crossFile.length, '| внутрифайл:', sameFile.length, '| тесты:', tests.length, '| фрагмент-дубли:', fragCross.length);
