// M3 DoD: impact (CRG read-only) с пометкой what-may-break/not-for-affected-tests; callers/callees;
// symbols через serena (точные references) — на моке stdio-MCP; CRG не модифицируется (read-only).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openIndexDb } from '../src/core/db.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = mkdtempSync(join(tmpdir(), 'ci-m3-'));
mkdirSync(join(root, '.codeintel'));
openIndexDb(root, { create: true, embedDim: 768 }).close();
const graphDir = join(root, '.code-review-graph');
mkdirSync(graphDir);
const graph = new DatabaseSync(join(graphDir, 'graph.db'));
graph.exec(`
    CREATE TABLE nodes(qualified_name TEXT PRIMARY KEY, file_path TEXT, kind TEXT, name TEXT, line_start INTEGER);
    CREATE TABLE edges(kind TEXT, source_qualified TEXT, target_qualified TEXT);
`);
const node = graph.prepare('INSERT INTO nodes VALUES(?,?,?,?,?)');
for (const [file, kind, name] of [
    ['settings.mjs', 'Class', 'Settings'],
    ['settings.mjs', 'Function', 'loadSettings'],
    ['feature.mjs', 'Function', 'runFeature'],
    ['app.mjs', 'Function', 'startApp'],
    ['parser.mjs', 'Function', 'parseSettings'],
]) {
    node.run(`${file}::${name}`, join(root, file).replaceAll('/', '\\'), kind, name, 1);
}
const edge = graph.prepare('INSERT INTO edges VALUES(?,?,?)');
edge.run('CALLS', 'feature.mjs::runFeature', 'settings.mjs::loadSettings');
edge.run('IMPORTS_FROM', 'app.mjs::startApp', 'feature.mjs::runFeature');
edge.run('CALLS', 'settings.mjs::loadSettings', 'parser.mjs::parseSettings');
graph.close();
test.after(() => rmSync(root, { recursive: true, force: true }));

const crg = await import('../src/structural/crg.mjs');
const structural = await import('../src/structural/structural.mjs');
const { SerenaClient } = await import('../src/structural/serena.mjs');
const { CrgClient } = await import('../src/structural/crgClient.mjs');

test('impact (CRG) возвращает транзитивных потребителей с обязательной пометкой', () => {
    const r = crg.impact(root, { target: 'settings.mjs' });
    assert.equal(r.found, true);
    assert.equal(r.purpose, 'what-may-break');
    assert.equal(r.not_for, 'affected-tests'); // R7: НЕ селектор тестов
    assert.equal(r.fileCount, 3);
    assert.deepEqual(r.files, ['app.mjs', 'feature.mjs', 'settings.mjs']);
});

test('impact даёт меньший радиус для файла без потребителей', () => {
    const hub = crg.impact(root, { target: 'settings.mjs' });
    const leaf = crg.impact(root, { target: 'app.mjs' });
    assert.equal(leaf.purpose, 'what-may-break');
    assert.equal(leaf.fileCount, 1);
    assert.ok(leaf.fileCount < hub.fileCount);
});

test('callers/callees (CRG) сохраняют направление вызовов', () => {
    const callees = crg.callees(root, 'loadSettings');
    const callers = crg.callers(root, 'loadSettings');
    assert.deepEqual(callees.callees.map(item => item.symbol), ['parseSettings']);
    assert.deepEqual(callers.callers.map(item => item.symbol), ['runFeature']);
});

test('symbolGraph (CRG) возвращает определение класса', () => {
    const r = crg.symbolGraph(root, 'Settings');
    assert.equal(r.definitions.length, 1);
    assert.equal(r.definitions[0].kind, 'Class');
});

test('symbols через serena (mock): точные references, source=serena', async () => {
    const client = new SerenaClient({}, { command: process.execPath, args: [join(__dirname, 'fixtures', 'mock-serena.mjs')] });
    try {
        const r = await structural.symbols(root, { embedDim: 768 }, 'loadSettings', { serena: client, relativePath: 'settings.mjs' });
        assert.equal(r.source, 'serena');
        assert.match(r.references, /REF loadSettings/);
        assert.match(r.references, /callerA mock\.mjs:10/);
        assert.match(r.definitions, /DEFINITION loadSettings/);
    } finally {
        await client.stop();
    }
});

test('serena client: listTools видит инструменты мока', async () => {
    const client = new SerenaClient({}, { command: process.execPath, args: [join(__dirname, 'fixtures', 'mock-serena.mjs')] });
    try {
        await client.start();
        const tools = await client.listTools();
        assert.ok(tools.includes('find_referencing_symbols'));
        assert.ok(tools.includes('find_symbol'));
    } finally {
        await client.stop();
    }
});

test('symbols без Serena использует определения CRG', async () => {
    const r = await structural.symbols(root, { embedDim: 768 }, 'Settings', {});
    assert.equal(r.source, 'crg+local');
    assert.equal(r.definitions[0].name, 'Settings');
});

test('CrgClient.impactRadius (mock): нормализация get_impact_radius_tool → fileCount=132, помечено', async () => {
    const client = new CrgClient({}, root, { command: process.execPath, args: [join(__dirname, 'fixtures', 'mock-crg.mjs')] });
    try {
        const r = await client.impactRadius(['settings.mjs']);
        assert.equal(r.fileCount, 132);
        assert.equal(r.purpose, 'what-may-break');
        assert.equal(r.not_for, 'affected-tests');
        assert.equal(r.source, 'crg');
        assert.equal(r.risk, 'high');
    } finally {
        await client.stop();
    }
});

test('structural.impact делегирует в CRG-клиент при наличии (точное число живого графа)', async () => {
    const client = new CrgClient({}, root, { command: process.execPath, args: [join(__dirname, 'fixtures', 'mock-crg.mjs')] });
    try {
        const r = await structural.impact(root, 'settings.mjs', { crg: client });
        assert.equal(r.source, 'crg');
        assert.equal(r.fileCount, 132);
    } finally {
        await client.stop();
    }
});

test('CrgClient.buildOrUpdate (mock): триггер пересборки графа (когерентность §7.3)', async () => {
    const client = new CrgClient({}, root, { command: process.execPath, args: [join(__dirname, 'fixtures', 'mock-crg.mjs')] });
    try {
        const t = await client.buildOrUpdate({ full: false });
        assert.match(t, /graph updated/);
    } finally {
        await client.stop();
    }
});
