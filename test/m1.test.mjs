// M1 DoD: инкремент по content-hash; symbols/file_deps; не-git индексация; idle-планировщик
// (bulk → один прогон); reconciliation; hash-стабильность.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const HOME = mkdtempSync(join(tmpdir(), 'ci-home-m1-'));
process.env.CODEINTEL_HOME = HOME;

const { loadConfig } = await import('../src/core/config.mjs');
const { projectConfigPath } = await import('../src/core/paths.mjs');
const { openIndexDb } = await import('../src/core/db.mjs');
const { main } = await import('../src/cli.mjs');
const { reindex } = await import('../src/index/indexer.mjs');
const { IdleScheduler } = await import('../src/index/scheduler.mjs');
const { makeIgnoredPredicate } = await import('../src/index/walker.mjs');

function tmpProject(files = {}) {
    const root = mkdtempSync(join(tmpdir(), 'ci-m1-'));
    for (const [rel, content] of Object.entries(files)) {
        const abs = join(root, rel);
        mkdirSync(join(abs, '..'), { recursive: true });
        writeFileSync(abs, content);
    }
    return root;
}
async function initAndReindex(root) {
    await main(['init', '--root', root]);
    const cfg = loadConfig(root);
    return reindex(root, cfg);
}
function openRO(root) {
    const cfg = loadConfig(root);
    return openIndexDb(root, { embedDim: cfg.embedDim });
}

test('reindex наполняет files, symbols, file_deps', async () => {
    const root = tmpProject({
        'a.mjs': "import './b.mjs';\nexport function foo(){ return 1; }\nexport class Bar { baz(){ return 2; } }\n",
        'b.mjs': 'export const answer = 42;\nexport const add = (x,y) => x+y;\n',
    });
    const st = await initAndReindex(root);
    assert.equal(st.added, 2);
    const db = openRO(root);
    const files = db.prepare('SELECT path FROM files ORDER BY path').all().map((r) => r.path);
    assert.deepEqual(files, ['a.mjs', 'b.mjs']);
    const syms = db.prepare('SELECT name, kind FROM symbols ORDER BY name').all();
    const names = syms.map((s) => s.name);
    assert.ok(names.includes('foo'));
    assert.ok(names.includes('Bar'));
    assert.ok(names.includes('baz'));
    assert.ok(names.includes('answer'));
    assert.ok(names.includes('add'));
    assert.equal(syms.find((s) => s.name === 'Bar').kind, 'class');
    assert.equal(syms.find((s) => s.name === 'baz').kind, 'method');
    assert.equal(syms.find((s) => s.name === 'add').kind, 'function'); // стрелочная const-функция
    // file_deps: a.mjs → b.mjs
    const deps = db
        .prepare('SELECT s.path src, d.path dst FROM file_deps fd JOIN files s ON s.file_id=fd.src_file_id JOIN files d ON d.file_id=fd.dst_file_id')
        .all();
    assert.ok(deps.some((e) => e.src === 'a.mjs' && e.dst === 'b.mjs'));
    db.close();
    rmSync(root, { recursive: true, force: true });
});

test('hash-стабильность: повторный reindex без изменений → нулевая дельта', async () => {
    const root = tmpProject({ 'x.mjs': 'export const a=1;\n' });
    await initAndReindex(root);
    const cfg = loadConfig(root);
    const st2 = reindex(root, cfg);
    assert.equal(st2.added, 0);
    assert.equal(st2.updated, 0);
    assert.equal(st2.removed, 0);
    assert.equal(st2.unchanged, 1);
    rmSync(root, { recursive: true, force: true });
});

test('инкремент: правка → updated=1, символы обновляются; удаление → removed=1 (CASCADE)', async () => {
    const root = tmpProject({ 'm.mjs': 'export function alpha(){}\n', 'n.mjs': 'export const z=0;\n' });
    await initAndReindex(root);
    const cfg = loadConfig(root);
    writeFileSync(join(root, 'm.mjs'), 'export function beta(){}\n');
    const st = reindex(root, cfg);
    assert.equal(st.updated, 1);
    assert.equal(st.unchanged, 1);
    let db = openRO(root);
    const names = db.prepare('SELECT name FROM symbols').all().map((r) => r.name);
    assert.ok(names.includes('beta') && !names.includes('alpha'));
    db.close();
    // удаление файла
    unlinkSync(join(root, 'n.mjs'));
    const st2 = reindex(root, cfg);
    assert.equal(st2.removed, 1);
    db = openRO(root);
    assert.equal(db.prepare("SELECT COUNT(*) c FROM files WHERE path='n.mjs'").get().c, 0);
    assert.equal(db.prepare('SELECT COUNT(*) c FROM symbols').get().c, 1); // только beta
    db.close();
    rmSync(root, { recursive: true, force: true });
});

test('CRLF-правка без смысловых изменений → нулевая дельта (нормализация перед хешем)', async () => {
    const root = tmpProject({ 'c.mjs': 'export const a=1;\nexport const b=2;\n' });
    await initAndReindex(root);
    const cfg = loadConfig(root);
    writeFileSync(join(root, 'c.mjs'), 'export const a=1;\r\nexport const b=2;\r\n'); // только EOL сменился
    const st = reindex(root, cfg);
    assert.equal(st.updated, 0, 'смена CRLF не должна давать дельту');
    assert.equal(st.unchanged, 1);
    rmSync(root, { recursive: true, force: true });
});

test('не-git папка (без .git) индексируется — снятие слепоты serena к git-tracked', async () => {
    const root = tmpProject({ 'lib.mjs': 'export function nonGit(){}\n' });
    // нет .git и нет .gitignore
    await initAndReindex(root);
    const db = openRO(root);
    assert.equal(db.prepare("SELECT COUNT(*) c FROM symbols WHERE name='nonGit'").get().c, 1);
    db.close();
    rmSync(root, { recursive: true, force: true });
});

test('.gitignore уважается; явный include пере-включает gitignored файл', async () => {
    const root = tmpProject({
        'keep.mjs': 'export const k=1;\n',
        'gen/out.mjs': 'export const g=1;\n',
        '.gitignore': 'gen/\n',
    });
    // по умолчанию gen/ игнорируется
    let st = await initAndReindex(root);
    let db = openRO(root);
    assert.equal(db.prepare("SELECT COUNT(*) c FROM files WHERE path='gen/out.mjs'").get().c, 0, 'gitignored не индексируется');
    assert.equal(db.prepare("SELECT COUNT(*) c FROM files WHERE path='keep.mjs'").get().c, 1);
    db.close();
    // с include gen/** — пере-включаем
    writeFileSync(projectConfigPath(root), JSON.stringify({ include: ['gen/'] }));
    const cfg = loadConfig(root);
    reindex(root, cfg);
    db = openRO(root);
    assert.equal(db.prepare("SELECT COUNT(*) c FROM files WHERE path='gen/out.mjs'").get().c, 1, 'include пере-включает gitignored');
    db.close();
    rmSync(root, { recursive: true, force: true });
});

test('вложенный .gitignore ограничивает свой subtree при индексации агрегатного корня', async () => {
    const root = tmpProject({
        'app/.gitignore': 'data/\n',
        'app/data/rates.tsv': 'ignored\trow\n',
        'app/src/main.mjs': 'export const nestedSource=1;\n',
        'root.tsv': 'kept\trow\n',
    });
    await initAndReindex(root);
    const db = openRO(root);
    const files = db.prepare('SELECT path FROM files ORDER BY path').all().map((row) => row.path);
    assert.deepEqual(files, ['app/.gitignore', 'app/src/main.mjs', 'root.tsv']);
    db.close();

    const cfg = loadConfig(root);
    const ignored = makeIgnoredPredicate(root, cfg);
    assert.equal(ignored(join(root, 'app', 'data'), { isDirectory: () => true }), true);
    assert.equal(ignored(join(root, 'app', 'data', 'rates.tsv'), { isDirectory: () => false }), true);
    assert.equal(ignored(join(root, 'app', 'src', 'main.mjs'), { isDirectory: () => false }), false);
    rmSync(root, { recursive: true, force: true });
});

test('вложенный include проходит сквозь gitignored parent, но exclude всегда побеждает', async () => {
    const root = tmpProject({
        'keep.mjs': 'export const rootKeep=1;\n',
        'gen/out.mjs': 'export const notIncluded=1;\n',
        'gen/deep/keep.mjs': 'export const nestedKeep=1;\n',
        'gen/deep/drop.mjs': 'export const nestedDrop=1;\n',
        '.gitignore': 'gen/\n',
    });
    await initAndReindex(root);
    writeFileSync(projectConfigPath(root), JSON.stringify({
        include: ['gen/deep/keep.mjs', 'gen/deep/drop.mjs'],
        exclude: ['gen/deep/drop.mjs'],
    }));
    const cfg = loadConfig(root);
    const ignored = makeIgnoredPredicate(root, cfg);
    assert.equal(ignored(join(root, 'gen'), { isDirectory: () => true }), false, 'watcher заходит в ignored parent');
    assert.equal(ignored(join(root, 'gen', 'deep'), { isDirectory: () => true }), false, 'watcher доходит до вложенного include');
    assert.equal(ignored(join(root, 'gen', 'deep', 'keep.mjs'), { isDirectory: () => false }), false);
    assert.equal(ignored(join(root, 'gen', 'deep', 'drop.mjs'), { isDirectory: () => false }), true, 'exclude сильнее include');

    reindex(root, cfg);
    const db = openRO(root);
    const files = db.prepare('SELECT path FROM files ORDER BY path').all().map((row) => row.path);
    assert.deepEqual(files, ['.gitignore', 'gen/deep/keep.mjs', 'keep.mjs']);
    db.close();
    rmSync(root, { recursive: true, force: true });
});

test('крупные и однострочные исходники индексируются, а служебные каталоги исключаются по пути', async () => {
    const longLine = `export const payload = "${'x'.repeat(5000)}";\n`;
    const largeFile = `export function hugeFileSymbol() { return 1; }\n${'// padding beyond the former size limit\n'.repeat(16000)}`;
    assert.ok(Buffer.byteLength(largeFile) > 512 * 1024, 'fixture должна превышать прежний лимит 512 КБ');
    const root = tmpProject({
        'long-line.mjs': longLine,
        'large.mjs': largeFile,
        'real.mjs': 'export const r=1;\n',
        'logs/ignored.mjs': 'export const noise=1;\n',
    });
    const st = await initAndReindex(root);
    assert.equal(st.skipped, 0);
    const db = openRO(root);
    const files = db.prepare('SELECT path FROM files ORDER BY path').all().map((row) => row.path);
    assert.deepEqual(files, ['large.mjs', 'long-line.mjs', 'real.mjs']);
    assert.equal(db.prepare("SELECT COUNT(*) c FROM symbols WHERE name='hugeFileSymbol'").get().c, 1);
    db.close();

    const cfg = loadConfig(root);
    const ignored = makeIgnoredPredicate(root, cfg);
    assert.equal(ignored(join(root, 'large.mjs'), { isDirectory: () => false }), false, 'watcher принимает крупный исходник');
    assert.equal(ignored(join(root, 'logs'), { isDirectory: () => true }), true, 'watcher исключает служебный каталог');
    rmSync(root, { recursive: true, force: true });
});

test('idle-планировщик: bulk-шторм → ровно один прогон', async () => {
    let runs = 0;
    let lastBatch = 0;
    const sch = new IdleScheduler({
        watermarkMs: 80,
        run: async (paths) => {
            runs++;
            lastBatch = paths.length;
        },
    });
    // имитация checkout: 200 событий подряд в пределах окна тишины
    for (let i = 0; i < 200; i++) sch.notify(`/f/file${i}.mjs`);
    await sch.waitIdle();
    assert.equal(runs, 1, 'весь шторм гасится в один прогон');
    assert.equal(lastBatch, 200, 'батч содержит все накопленные пути');
});

test('idle-планировщик: одиночная правка → один прогон после watermark', async () => {
    let runs = 0;
    const sch = new IdleScheduler({ watermarkMs: 60, run: async () => runs++ });
    const t0 = Date.now();
    sch.notify('/f/one.mjs');
    await sch.waitIdle();
    assert.equal(runs, 1);
    assert.ok(Date.now() - t0 >= 50, 'прогон не раньше watermark');
});

test('idle-планировщик: события во время прогона уходят в следующий батч', async () => {
    let runs = 0;
    const batches = [];
    let release;
    const sch = new IdleScheduler({
        watermarkMs: 40,
        run: async (paths) => {
            runs++;
            batches.push(paths.length);
            if (runs === 1) await new Promise((r) => (release = r)); // держим первый прогон
        },
    });
    sch.notify('/a');
    // дождёмся старта первого прогона
    await new Promise((r) => setTimeout(r, 70));
    sch.notify('/b'); // прилетело во время прогона
    sch.notify('/c');
    release(); // завершаем первый прогон
    await sch.waitIdle();
    assert.equal(runs, 2, 'второй батч обслуживается отдельным прогоном');
    assert.deepEqual(batches, [1, 2]);
});

test.after(() => rmSync(HOME, { recursive: true, force: true }));
