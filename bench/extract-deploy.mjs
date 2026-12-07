// Извлечь чистый result-JSON из вывода workflow + собрать консолидированный список реальных дефектов для деплоя.
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const [source, output] = process.argv.slice(2);
if (!source) throw new Error('Usage: node bench/extract-deploy.mjs <review.json> [output-dir]');
const SRC = resolve(source);
const OUT = output ? resolve(output) : dirname(SRC);
const sourceFile = statSync(SRC, { bigint: true });
const outputs = ['macro-canonical-3arm.json', 'deploy-findings.md'].map(name => join(OUT, name));
for (const path of outputs) {
    const target = statSync(path, { bigint: true, throwIfNoEntry: false });
    if (target && target.dev === sourceFile.dev && target.ino === sourceFile.ino) throw new Error('Output would replace the input; choose another output directory.');
}
const raw = readFileSync(SRC, 'utf8');
let obj;
try {
    const env = JSON.parse(raw);
    obj = env.result || env;
} catch (e) {
    console.log('parse fail:', e.message);
    process.exit(1);
}
if (!Array.isArray(obj?.ground_truth?.unified) || !Array.isArray(obj.arms) || !obj.arms.every(a => a?.calls)) {
    throw new Error('Incomplete review input');
}

const real = obj.ground_truth.unified.filter((u) => u.real);
const order = { critical: 0, warning: 1, note: 2 };
real.sort((a, b) => order[a.severity] - order[b.severity]);
const cnt = { critical: 0, warning: 0, note: 0 };
for (const r of real) cnt[r.severity]++;

let md = '# Подтверждённые находки ревью\n\n';
md += `Всего находок: ${real.length} (critical ${cnt.critical}, warning ${cnt.warning}, note ${cnt.note}).\n\n`;
let n = 1;
for (const r of real) {
    md += `## ${n}. [${r.severity.toUpperCase()}] ${r.title}\n`;
    md += `- Файл: ${r.file}\n`;
    md += `- Нашли: плечи ${r.found_by.join(', ')}\n`;
    md += `- Суть/вердикт: ${r.verdict_reason}\n\n`;
    n++;
}
mkdirSync(OUT, { recursive: true });
writeFileSync(outputs[0], JSON.stringify(obj, null, 2));
writeFileSync(outputs[1], md);
console.log('real defects:', real.length, 'of', obj.ground_truth.unified.length);
console.log('severity:', JSON.stringify(cnt));
console.log('arms tokens/calls:', JSON.stringify(obj.arms.map((a) => ({ arm: a.arm, tok: a.outputTokens, search: a.totalSearch, codeintel: a.calls.codeintel }))));
console.log('metrics:', JSON.stringify(obj.metrics));
console.log('thresholds:', JSON.stringify(obj.thresholds_18_7, null, 1));
