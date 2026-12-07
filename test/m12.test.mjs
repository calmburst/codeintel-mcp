// Суб-чанковое окно: window-чанки для крупных тел, изоляция от FTS/символов, фрагмент-дубли через --fragments.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const HOME = mkdtempSync(join(tmpdir(), 'ci-home-m12-'));
process.env.CODEINTEL_HOME = HOME;

const { loadConfig } = await import('../src/core/config.mjs');
const { projectConfigPath } = await import('../src/core/paths.mjs');
const { openIndexDb } = await import('../src/core/db.mjs');
const { main } = await import('../src/cli.mjs');
const { reindex } = await import('../src/index/indexer.mjs');
const { parse } = await import('../src/index/parser.mjs');
const { chunkFile, CHUNKER_VERSION } = await import('../src/index/chunker.mjs');
const { buildChunkWriter, embedPending } = await import('../src/search/chunkPipeline.mjs');
const { findDuplicates } = await import('../src/search/duplicates.mjs');
const { search } = await import('../src/search/hybrid.mjs');

// Большое тело: уникальная «шапка» + общий 30-строчный блок (идентичен между функциями).
const sharedBlock = Array.from({ length: 30 }, (_, i) => `  const step${i} = computeStage(prevValue${i}, scaleFactor${i}) + baseOffset${i} * tierWeight${i};`).join('\n');
const bigFn = (name, head) => {
    const headLines = Array.from({ length: 8 }, (_, i) => `  const ${head}Seed${i} = initialize${head}Source(${i}, "${head}-config-${i}");`).join('\n');
    return `export function ${name}(input) {\n${headLines}\n${sharedBlock}\n  return step29;\n}\n`;
};

function tmpProject(files) {
    const root = mkdtempSync(join(tmpdir(), 'ci-m12-'));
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
    return loadConfig(root); // subChunk наследуется из DEFAULTS
}

test('chunkFile: window-чанки для крупного тела; нет для мелкого; нет без opts.subChunk', () => {
    const raw = bigFn('processAlpha', 'alpha') + '\nexport function tiny(){ return 1; }\n';
    const sf = parse('a.mjs', raw);
    const cfg = loadConfig(); // DEFAULTS.subChunk
    const withWin = chunkFile('a.mjs', raw, sf, { subChunk: cfg.subChunk });
    const wins = withWin.filter((c) => c.kind === 'window');
    assert.ok(wins.length >= 1, 'у крупной функции есть окна');
    assert.ok(wins.every((w) => /#L\d+/.test(w.symbol_name)), 'символ окна вида name#Lxx');
    assert.ok(!wins.some((w) => /\btiny\b/.test(w.symbol_name || '')), 'мелкая функция не окнуется');
    const noOpts = chunkFile('a.mjs', raw, sf);
    assert.equal(noOpts.filter((c) => c.kind === 'window').length, 0, 'без opts.subChunk окон нет');
});

test('minified/однострочное тело покрывается перекрывающимися character-window целиком', () => {
    const payload = Array.from({ length: 900 }, (_, i) => `const value${i}=transform(input,${i});`).join('');
    const raw = `export function minifiedWorker(input){${payload}return value899;}`;
    const parsed = parse('minified.mjs', raw);
    const cfg = loadConfig();
    const windows = chunkFile('minified.mjs', raw, parsed, { subChunk: cfg.subChunk }).filter((chunk) => chunk.kind === 'window');
    assert.ok(windows.length > 1);
    assert.ok(windows.every((chunk) => /#C\d+-\d+$/.test(chunk.symbol_name)));
    assert.ok(windows[0].content.includes('value0'));
    assert.ok(windows.at(-1).content.includes('value899'), 'последний window покрывает хвост minified source');
    assert.ok(windows.every((chunk) => Number.isInteger(chunk.parent_ordinal)), 'character-window связан с уникальным parent occurrence');

    const longLines = Array.from({ length: 30 }, (_, i) => `  const row${i}='${'x'.repeat(420)}';`).join('\n');
    const multiline = `export function wideWorker(){\n${longLines}\n}`;
    const wideWindows = chunkFile('wide.mjs', multiline, parse('wide.mjs', multiline), { subChunk: cfg.subChunk })
        .filter((chunk) => chunk.kind === 'window');
    assert.ok(wideWindows.length > 1);
    assert.ok(wideWindows.every((chunk) => /#C\d+-\d+$/.test(chunk.symbol_name)), 'oversized line-window заменён char-window сеткой');
    assert.ok(wideWindows.every((chunk) => chunk.content.length <= cfg.subChunk.windowChars));
});

test('длинный module-preamble не обрезается и полностью покрывается character-window', () => {
    const jsTail = 'JS_TAIL_SENTINEL';
    const jsRaw = `export const payload = "${'x'.repeat(12_000)}${jsTail}";`;
    const cfg = loadConfig();
    const jsChunks = chunkFile('payload.mjs', jsRaw, parse('payload.mjs', jsRaw), { subChunk: cfg.subChunk });
    const jsParent = jsChunks.find((chunk) => chunk.kind === 'file');
    assert.ok(jsParent.content.length > 12_000);
    assert.ok(jsParent.content.endsWith(`${jsTail}";`));
    assert.ok(jsChunks.filter((chunk) => chunk.kind === 'window').at(-1).content.includes(jsTail));

    const pyTail = 'PY_TAIL_SENTINEL';
    const pyRaw = `PAYLOAD = "${'y'.repeat(12_000)}${pyTail}"`;
    const pyChunks = chunkFile('payload.py', pyRaw, parse('payload.py', pyRaw), { subChunk: cfg.subChunk });
    const pyParent = pyChunks.find((chunk) => chunk.kind === 'file');
    assert.ok(pyParent.content.length > 12_000);
    assert.ok(pyParent.content.includes(pyTail));
    assert.ok(pyChunks.filter((chunk) => chunk.kind === 'window').at(-1).content.includes(pyTail));
});

test('mixed declarator и anonymous default declarations не теряются из file chunks', () => {
    const cfg = loadConfig();
    const mixed = "export const worker = () => 1, marker = 'MIXED_TAIL_SENTINEL';";
    const mixedChunks = chunkFile('mixed.mjs', mixed, parse('mixed.mjs', mixed), { subChunk: cfg.subChunk });
    assert.ok(mixedChunks.some((chunk) => chunk.kind === 'function' && chunk.symbol_name === 'worker'));
    assert.ok(mixedChunks.some((chunk) => chunk.kind === 'file' && chunk.content.includes('MIXED_TAIL_SENTINEL')));

    const anonymousFn = "export default function(){ return 'ANON_FN_SENTINEL'; }";
    assert.ok(chunkFile('anonymous-fn.mjs', anonymousFn, parse('anonymous-fn.mjs', anonymousFn), { subChunk: cfg.subChunk })
        .some((chunk) => chunk.kind === 'file' && chunk.content.includes('ANON_FN_SENTINEL')));
    const anonymousClass = "export default class { static { const marker = 'ANON_CLASS_SENTINEL'; } }";
    assert.ok(chunkFile('anonymous-class.mjs', anonymousClass, parse('anonymous-class.mjs', anonymousClass), { subChunk: cfg.subChunk })
        .some((chunk) => chunk.kind === 'file' && chunk.content.includes('ANON_CLASS_SENTINEL')));
});

test('большие TS/Python class headers получают windows без обрезания хвоста', () => {
    const cfg = loadConfig();
    const tsFields = Array.from({ length: 320 }, (_, i) => `  field${i} = '${'x'.repeat(32)}';`).join('\n');
    const tsRaw = `export class Huge {\n  static { const marker = 'STATIC_BLOCK_SENTINEL'; }\n${tsFields}\n}`;
    const tsChunks = chunkFile('huge.ts', tsRaw, parse('huge.ts', tsRaw), { subChunk: cfg.subChunk });
    const tsClass = tsChunks.find((chunk) => chunk.kind === 'class');
    assert.ok(tsClass.content.includes('STATIC_BLOCK_SENTINEL'));
    assert.ok(tsClass.content.includes('field319'));
    assert.ok(tsChunks.some((chunk) => chunk.kind === 'window' && chunk.content.includes('field319')));

    const pyFields = Array.from({ length: 320 }, (_, i) => `    field${i} = '${'y'.repeat(32)}'`).join('\n');
    const pyRaw = `class Huge:\n${pyFields}\n`;
    const pyChunks = chunkFile('huge.py', pyRaw, parse('huge.py', pyRaw), { subChunk: cfg.subChunk });
    const pyClass = pyChunks.find((chunk) => chunk.kind === 'class');
    assert.ok(pyClass.content.length > 4_000);
    assert.ok(pyClass.content.includes('field319'));
    assert.ok(pyChunks.some((chunk) => chunk.kind === 'window' && chunk.content.includes('field319')));
});

test('window hash меняется вместе с enclosing semantic trail', () => {
    const cfg = loadConfig();
    const body = Array.from({ length: 500 }, (_, i) => `const value${i}=step(${i});`).join('');
    const make = (outer) => `function ${outer}(){function inner(){${body}}}`;
    const a = make('outerA');
    const b = make('outerB');
    const aWindow = chunkFile('trail.mjs', a, parse('trail.mjs', a), { subChunk: cfg.subChunk })
        .find((chunk) => chunk.kind === 'window' && chunk.symbol_name.startsWith('inner#'));
    const bWindow = chunkFile('trail.mjs', b, parse('trail.mjs', b), { subChunk: cfg.subChunk })
        .find((chunk) => chunk.kind === 'window' && chunk.symbol_name.startsWith('inner#'));
    assert.ok(aWindow && bWindow);
    assert.equal(aWindow.content, bWindow.content);
    assert.notEqual(aWindow.chunk_hash, bWindow.chunk_hash);
});

test('window cap ограничивает pathological nesting/index growth', () => {
    const payload = Array.from({ length: 1_200 }, (_, i) => `const v${i}=step(${i});`).join('');
    const raw = `function capped(){${payload}}`;
    const cfg = loadConfig();
    const subChunk = { ...cfg.subChunk, maxWindowsPerFile: 3 };
    const windows = chunkFile('cap.mjs', raw, parse('cap.mjs', raw), { subChunk }).filter((chunk) => chunk.kind === 'window');
    assert.equal(windows.length, 3);
});

test('одинаковые minified declarations на одной строке сохраняют разные parent links', async () => {
    const body = Array.from({ length: 500 }, (_, i) => `const value${i}=step(${i});`).join('');
    const declaration = `function same(){${body}}`;
    const root = tmpProject({ 'same.mjs': `${declaration}${declaration}` });
    const cfg = await initHashProject(root);
    reindex(root, cfg, { onChangedFile: buildChunkWriter(cfg) });
    const db = openIndexDb(root, { embedDim: cfg.embedDim });
    const parents = db.prepare("SELECT chunk_id FROM chunks WHERE kind='function' AND symbol_name='same' ORDER BY chunk_id").all();
    const linked = db
        .prepare("SELECT parent_chunk_id,COUNT(*) AS n FROM chunks WHERE kind='window' GROUP BY parent_chunk_id ORDER BY parent_chunk_id")
        .all();
    assert.equal(parents.length, 2);
    assert.deepEqual(linked.map((row) => Number(row.parent_chunk_id)), parents.map((row) => Number(row.chunk_id)));
    assert.ok(linked.every((row) => Number(row.n) > 0));
    db.close();
    rmSync(root, { recursive: true, force: true });
});

test('chunker_version mismatch автоматически включает full reconcile', async () => {
    const root = tmpProject({ 'stable.mjs': 'export function stable(){ return 1; }\n' });
    const cfg = await initHashProject(root);
    reindex(root, cfg, { onChangedFile: buildChunkWriter(cfg) });
    let db = openIndexDb(root, { embedDim: cfg.embedDim });
    db.prepare("INSERT OR REPLACE INTO meta(key,value) VALUES('chunker_version','legacy')").run();
    db.close();

    const stats = reindex(root, cfg, { onChangedFile: buildChunkWriter(cfg) });
    assert.equal(stats.forcedFull, true);
    assert.deepEqual(stats.changedRels, ['stable.mjs']);
    db = openIndexDb(root, { embedDim: cfg.embedDim });
    assert.equal(Number(db.prepare("SELECT value FROM meta WHERE key='chunker_version'").get().value), CHUNKER_VERSION);
    db.close();
    rmSync(root, { recursive: true, force: true });
});

test('окна только в vec, НЕ в fts (фрагменты не засоряют лексический поиск)', async () => {
    const root = tmpProject({ 'big.mjs': bigFn('processAlpha', 'alpha') });
    const cfg = await initHashProject(root);
    reindex(root, cfg, { onChangedFile: buildChunkWriter(cfg) });
    await embedPending(root, cfg);
    const db = openIndexDb(root, { embedDim: cfg.embedDim });
    const winIds = db.prepare("SELECT chunk_id FROM chunks WHERE kind='window'").all().map((r) => r.chunk_id);
    assert.ok(winIds.length >= 1, 'окна записаны в chunks');
    const vector = db.prepare('SELECT chunk_id FROM vec_chunks WHERE chunk_id=?');
    assert.ok(winIds.every(id => vector.get(BigInt(id))), 'каждое окно имеет вектор');
    // Ни один window chunk_id не должен присутствовать в fts_chunks.
    const inFts = winIds.filter((id) => db.prepare('SELECT 1 FROM fts_chunks WHERE rowid=?').get(id));
    assert.equal(inFts.length, 0, 'окна отсутствуют в fts_chunks');
    db.close();
    // Гибридный search не возвращает kind=window.
    const r = await search(root, cfg, { query: 'computeStage prevValue scaleFactor tierWeight' });
    assert.ok(!r.results.some((x) => x.kind === 'window'), 'search не отдаёт окна');
    rmSync(root, { recursive: true, force: true });
});

test('duplicates --fragments ловит дубль-фрагмент ВНУТРИ разных функций', async () => {
    const root = tmpProject({ 'a.mjs': bigFn('processAlpha', 'alpha'), 'b.mjs': bigFn('processBeta', 'beta') });
    const cfg = await initHashProject(root);
    reindex(root, cfg, { onChangedFile: buildChunkWriter(cfg) });
    await embedPending(root, cfg);
    // Без окон (function/method) — фрагмент-дубль не виден как отдельная единица.
    const noFrag = findDuplicates(root, cfg, { threshold: 0.85, minLen: 120, kinds: ['function', 'method'] });
    assert.ok(!noFrag.clusters.some((c) => c.members.some((m) => m.kind === 'window')), 'без --fragments окон в кластерах нет');
    // С окнами — общий блок двух разных функций кластеризуется.
    const frag = findDuplicates(root, cfg, { threshold: 0.85, minLen: 120, kinds: ['function', 'method', 'window'] });
    const winCluster = frag.clusters.find((c) => {
        const wins = c.members.filter((m) => m.kind === 'window');
        const files = new Set(wins.map((m) => m.loc.split(':')[0]));
        return wins.length >= 2 && files.size >= 2;
    });
    assert.ok(winCluster, 'кросс-файловый кластер окон (общий фрагмент a.mjs ↔ b.mjs) найден');
    rmSync(root, { recursive: true, force: true });
});

test.after(() => rmSync(HOME, { recursive: true, force: true }));
