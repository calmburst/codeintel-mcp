// F1 clone-family drift-guard, F5 odd-one-out, F9 context_pack. Offline 'hash'-эмбеддер.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const HOME = mkdtempSync(join(tmpdir(), 'ci-home-m13-'));
process.env.CODEINTEL_HOME = HOME;
// Раздел knowledge context_pack не должен ходить в живой notepad: на закрытом порту он деградирует.
process.env.CODEINTEL_NOTEPAD_URL = 'http://127.0.0.1:9';

const { loadConfig } = await import('../src/core/config.mjs');
const { projectConfigPath } = await import('../src/core/paths.mjs');
const { main } = await import('../src/cli.mjs');
const { reindex } = await import('../src/index/indexer.mjs');
const { buildChunkWriter, embedPending } = await import('../src/search/chunkPipeline.mjs');
const { cloneFamily } = await import('../src/search/cloneFamily.mjs');
const { findInconsistencies } = await import('../src/search/inconsistencies.mjs');
const { contextPack } = await import('../src/structural/contextPack.mjs');

// Общее тело расписания (≥15 строк), чтобы функции были семантически близки даже при мелких различиях.
const schedBody = [
    '  const parts = s.split(",").map((x) => x.trim()).filter(Boolean);',
    '  const ranges = parts.map((p) => { const [a, b] = p.split("-"); return { from: Number(a), to: Number(b) }; });',
    '  const open = ranges.filter((r) => now >= r.from && now <= r.to);',
    '  const upcoming = ranges.find((r) => r.from > now);',
    '  const total = ranges.reduce((acc, r) => acc + (r.to - r.from), 0);',
    '  const avg = total / (ranges.length || 1);',
    '  const label = open.length ? "open" : "closed";',
    '  const nextAt = upcoming ? upcoming.from : null;',
    '  const summary = { label, nextAt, total, avg, count: ranges.length };',
    '  return summary;',
].join('\n');
const fn = (name, guard) => `export function ${name}(s, now) {\n${guard ? '  if (!s) throw new Error("empty schedule");\n' : ''}${schedBody}\n}\n`;

function tmpProject(files) {
    const root = mkdtempSync(join(tmpdir(), 'ci-m13-'));
    for (const [rel, content] of Object.entries(files)) {
        const abs = join(root, rel);
        mkdirSync(join(abs, '..'), { recursive: true });
        writeFileSync(abs, content);
    }
    return root;
}
async function initHashProject(root) {
    await main(['init', '--root', root]);
    writeFileSync(projectConfigPath(root), JSON.stringify({ embedder: 'hash' }));
    return loadConfig(root);
}
async function indexAndEmbed(root, cfg) {
    reindex(root, cfg, { onChangedFile: buildChunkWriter(cfg) });
    await embedPending(root, cfg);
}

test('F1 clone-family: находит сиблинга и показывает расхождение (drift)', async () => {
    // a.mjs имеет guard-строку, b.mjs — нет (как будто guard добавили только в одну копию).
    const root = tmpProject({ 'a.mjs': fn('parseScheduleA', true), 'b.mjs': fn('parseScheduleB', false) });
    const cfg = await initHashProject(root);
    await indexAndEmbed(root, cfg);
    const r = await cloneFamily(root, cfg, { symbol: 'parseScheduleA', file: 'a.mjs', threshold: 0.85 });
    assert.ok(r.familySize >= 1, 'семейство найдено');
    const sib = r.family.find((m) => m.symbol === 'parseScheduleB');
    assert.ok(sib, 'parseScheduleB — сиблинг');
    // Guard-строка есть у anchor (a.mjs), но нет у sibling (b.mjs) → попадает в anchorHasSiblingLacks.
    assert.ok(sib.anchorHasSiblingLacks.some((l) => /throw new Error\("empty schedule"\)/.test(l)), 'diff показывает недостающий у сиблинга guard');
    rmSync(root, { recursive: true, force: true });
});

test('F5 odd-one-out: функция без guard, который есть у близнецов', async () => {
    // g1,g2 с guard; g3 без — должен стать oddOne.
    const root = tmpProject({ 'g1.mjs': fn('scheduleG1', true), 'g2.mjs': fn('scheduleG2', true), 'g3.mjs': fn('scheduleG3', false) });
    const cfg = await initHashProject(root);
    await indexAndEmbed(root, cfg);
    const r = findInconsistencies(root, cfg, { threshold: 0.85, minGroup: 3 });
    assert.ok(r.found >= 1, 'несогласованность найдена');
    const inc = r.inconsistencies.find((x) => x.oddOne.symbol === 'scheduleG3');
    assert.ok(inc, 'oddOne = scheduleG3 (без guard)');
    assert.ok(inc.missingGuardTokens.length >= 1, 'перечислены недостающие guard-токены (throw/error/...)');
    rmSync(root, { recursive: true, force: true });
});

test('F9 context_pack: definition+тело + семантические соседи; деградация секций без CRG/coverage', async () => {
    const root = tmpProject({
        'lib.mjs': 'export function helperFormat(v) { return (v * 1.05).toFixed(2) + " RUB"; }\nexport function callerOne() { return helperFormat(10); }\n',
        'sib.mjs': 'export function helperFormatAlt(v) { return (v * 1.05).toFixed(2) + " USD"; }\n',
    });
    assert.equal(spawnSync('git', ['init'], { cwd: root, windowsHide: true }).status, 0);
    assert.equal(spawnSync('git', ['add', '.'], { cwd: root, windowsHide: true }).status, 0);
    assert.equal(
        spawnSync('git', ['-c', 'user.name=CodeIntel Test', '-c', 'user.email=codeintel@example.invalid', 'commit', '-m', 'fixture'], { cwd: root, windowsHide: true }).status,
        0,
    );
    const cfg = await initHashProject(root);
    await indexAndEmbed(root, cfg);
    const pack = await contextPack(root, cfg, { symbol: 'helperFormat', file: 'lib.mjs', k: 5 });
    assert.equal(pack.symbol, 'helperFormat');
    assert.ok(pack.sections.definition.body && /toFixed\(2\)/.test(pack.sections.definition.body), 'тело функции в пакете');
    assert.ok(Array.isArray(pack.sections.semanticNeighbors), 'семантические соседи — массив');
    assert.ok(pack.sections.semanticNeighbors.some((n) => n.symbol === 'helperFormatAlt'), 'близнец helperFormatAlt в соседях');
    const staleFilePack = await contextPack(root, cfg, { symbol: 'helperFormat', file: 'stale/path.mjs', k: 5 });
    assert.ok(staleFilePack.sections.semanticNeighbors.some((n) => n.symbol === 'helperFormatAlt'), 'устаревший file откатывается к найденному определению');
    assert.equal(pack.sections.churn.totalCommits, 1, 'реальный definition-файл имеет git churn');
    assert.deepEqual(staleFilePack.sections.churn, pack.sections.churn, 'churn при stale file следует fallback-определению');
    // Секции без источника не роняют пакет (CRG-граф/coverage отсутствуют в tmp-проекте).
    assert.ok('callers' in pack.sections && 'coveringTests' in pack.sections && 'churn' in pack.sections, 'все секции присутствуют (возможно пустые/unavailable)');
    rmSync(root, { recursive: true, force: true });
});

test.after(() => rmSync(HOME, { recursive: true, force: true }));
