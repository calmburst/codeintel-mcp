// M2 DoD: AST-чанкинг + breadcrumb; bm25-деградация; гибрид RRF; двухуровневый skip re-embed.
// Используем offline 'hash'-эмбеддер — полный конвейер chunk→embed→vec→KNN→RRF без сети.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const HOME = mkdtempSync(join(tmpdir(), 'ci-home-m2-'));
process.env.CODEINTEL_HOME = HOME;

const { loadConfig } = await import('../src/core/config.mjs');
const { projectConfigPath } = await import('../src/core/paths.mjs');
const { openIndexDb } = await import('../src/core/db.mjs');
const { main } = await import('../src/cli.mjs');
const { reindex } = await import('../src/index/indexer.mjs');
const { parse } = await import('../src/index/parser.mjs');
const { chunkFile } = await import('../src/index/chunker.mjs');
const { buildChunkWriter, embedPending } = await import('../src/search/chunkPipeline.mjs');
const { search } = await import('../src/search/hybrid.mjs');
const { vectorCount } = await import('../src/search/vector.mjs');

function tmpProject(files) {
    const root = mkdtempSync(join(tmpdir(), 'ci-m2-'));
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

test('AST-чанкинг: function/class-header/method/interface/type + module-preamble', () => {
    const raw = [
        "import { x } from './x.mjs';",
        '/** Считает сумму */',
        'export function sumIt(a, b) {',
        '  function normalize(v) { return Number(v); }',
        '  return normalize(a) + normalize(b);',
        '}',
        'export class Wallet {',
        '  balance = 0;',
        '  deposit(amount) { this.balance += amount; }',
        '}',
        'export interface Money { value: number }',
        'export type Id = string;',
        'const SMALL = 1;',
        '',
    ].join('\n');
    const sf = parse('w.ts', raw);
    const chunks = chunkFile('w.ts', raw, sf);
    const byKind = {};
    for (const c of chunks) byKind[c.kind] = (byKind[c.kind] || 0) + 1;
    assert.ok(byKind.function >= 1, 'есть function-чанк');
    assert.ok(byKind.class >= 1, 'есть class-header чанк');
    assert.ok(byKind.method >= 1, 'есть method-чанк');
    assert.ok(byKind.interface >= 1);
    assert.ok(byKind.type >= 1);
    assert.ok(byKind.file >= 1, 'module-preamble (imports + мелкие const)');
    const fn = chunks.find((c) => c.symbol_name === 'sumIt');
    assert.match(fn.breadcrumb, /file: w\.ts/);
    assert.match(fn.breadcrumb, /signature: sumIt\(a, b\)/);
    assert.match(fn.breadcrumb, /doc: Считает сумму/);
    const nested = chunks.find((c) => c.symbol_name === 'normalize');
    assert.ok(nested, 'вложенная named function получает отдельный чанк и embedding');
    assert.match(nested.breadcrumb, /function sumIt/);
    // class-header не содержит тела метода
    const cls = chunks.find((c) => c.kind === 'class' && c.symbol_name === 'Wallet');
    assert.ok(!cls.content.includes('this.balance += amount'), 'тело метода не в заголовке класса');
    assert.ok(cls.content.includes('balance = 0'), 'поле в заголовке класса');
    const method = chunks.find((c) => c.kind === 'method' && c.symbol_name === 'deposit');
    assert.match(method.breadcrumb, /class Wallet/);
});

test('bm25-деградация: до embed-прогона search возвращает результаты с mode=bm25-only', async () => {
    const root = tmpProject({ 'comm.mjs': 'export function dirtyBanknoteCommission(rate){ return rate*0.9; }\n' });
    const cfg = await initHashProject(root);
    // reindex с чанкингом, но БЕЗ эмбеддинга
    reindex(root, cfg, { onChangedFile: buildChunkWriter() });
    const db = openIndexDb(root, { embedDim: cfg.embedDim });
    assert.equal(vectorCount(db), 0, 'векторов ещё нет');
    db.close();
    const r = await search(root, cfg, { query: 'dirty banknote commission' });
    assert.equal(r.mode, 'bm25-only');
    assert.ok(r.results.length >= 1);
    assert.equal(r.results[0].symbol, 'dirtyBanknoteCommission');
    assert.match(r.results[0].breadcrumb, /file: comm\.mjs/);
    rmSync(root, { recursive: true, force: true });
});

test('гибрид: после embedPending векторы есть, mode=hybrid, релевантная выдача', async () => {
    const root = tmpProject({
        'a.mjs': 'export function computeRouteMinutes(dist){ return dist*6; }\n',
        'b.mjs': 'export function formatCurrencyRate(v){ return v.toFixed(2); }\n',
        'c.mjs': 'export function dirtyBanknoteTier(rate, amount){ return rate<0.5 && amount<1000; }\n',
    });
    const cfg = await initHashProject(root);
    reindex(root, cfg, { onChangedFile: buildChunkWriter() });
    const emb = await embedPending(root, cfg);
    assert.equal(emb.mode, 'hybrid');
    assert.ok(emb.embedded >= 3);
    const db = openIndexDb(root, { embedDim: cfg.embedDim });
    assert.ok(vectorCount(db) >= 3);
    db.close();
    const r = await search(root, cfg, { query: 'dirty banknote tier rate amount' });
    assert.equal(r.mode, 'hybrid');
    assert.equal(r.results[0].symbol, 'dirtyBanknoteTier');
    rmSync(root, { recursive: true, force: true });
});

test('двухуровневый skip: правка одной функции → re-embed только её чанка', async () => {
    const root = tmpProject({
        'multi.mjs': 'export function alpha(){ return 1; }\nexport function beta(){ return 2; }\n',
    });
    const cfg = await initHashProject(root);
    reindex(root, cfg, { onChangedFile: buildChunkWriter() });
    const first = await embedPending(root, cfg);
    assert.ok(first.embedded >= 2, 'первый прогон эмбеддит все чанки');
    // фиксируем chunk_id функции beta (неизменной)
    let db = openIndexDb(root, { embedDim: cfg.embedDim });
    const betaIdBefore = db.prepare("SELECT chunk_id FROM chunks WHERE symbol_name='beta'").get().chunk_id;
    db.close();
    // правим только alpha
    writeFileSync(join(root, 'multi.mjs'), 'export function alpha(){ return 999; }\nexport function beta(){ return 2; }\n');
    reindex(root, cfg, { onChangedFile: buildChunkWriter() });
    const second = await embedPending(root, cfg);
    assert.equal(second.embedded, 1, 're-embed только изменённого чанка alpha');
    db = openIndexDb(root, { embedDim: cfg.embedDim });
    const betaIdAfter = db.prepare("SELECT chunk_id FROM chunks WHERE symbol_name='beta'").get().chunk_id;
    assert.equal(betaIdAfter, betaIdBefore, 'чанк beta переиспользован (chunk_id стабилен)');
    db.close();
    rmSync(root, { recursive: true, force: true });
});

test('удаление файла → sweep чистит осиротевшие vec/fts', async () => {
    const root = tmpProject({ 'keep.mjs': 'export function retainedNeedle(){}\n', 'gone.mjs': 'export function deletedNeedle(){}\n' });
    const cfg = await initHashProject(root);
    reindex(root, cfg, { onChangedFile: buildChunkWriter() });
    await embedPending(root, cfg);
    let db = openIndexDb(root, { embedDim: cfg.embedDim });
    const ftsRows = (db, term) => db.prepare('SELECT rowid FROM fts_chunks WHERE fts_chunks MATCH ? ORDER BY rowid').all(term).map(r => r.rowid);
    const gone = ftsRows(db, 'deletedNeedle');
    const kept = ftsRows(db, 'retainedNeedle');
    assert.ok(gone.length && kept.length);
    const ids = db => db.prepare('SELECT chunk_id FROM vec_chunks ORDER BY chunk_id').all().map(r => r.chunk_id);
    const before = ids(db);
    assert.ok([...gone, ...kept].every(id => before.includes(id)));
    db.close();
    rmSync(join(root, 'gone.mjs'));
    reindex(root, cfg, { onChangedFile: buildChunkWriter() });
    await embedPending(root, cfg);
    db = openIndexDb(root, { embedDim: cfg.embedDim });
    assert.deepEqual(ftsRows(db, 'deletedNeedle'), []);
    assert.deepEqual(ftsRows(db, 'retainedNeedle'), kept);
    const after = ids(db);
    assert.ok(gone.every(id => !after.includes(id)) && kept.every(id => after.includes(id)));
    assert.deepEqual(after, db.prepare('SELECT chunk_id FROM chunks ORDER BY chunk_id').all().map(r => r.chunk_id));
    db.close();
    rmSync(root, { recursive: true, force: true });
});

test.after(() => rmSync(HOME, { recursive: true, force: true }));
