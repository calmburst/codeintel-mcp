import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const HOME = mkdtempSync(join(tmpdir(), 'ci-home-knowledge-'));
process.env.CODEINTEL_HOME = HOME;

const { main } = await import('../src/cli.mjs');
const { loadConfig } = await import('../src/core/config.mjs');
const { projectConfigPath } = await import('../src/core/paths.mjs');
const { reindex } = await import('../src/index/indexer.mjs');
const { buildChunkWriter } = await import('../src/search/chunkPipeline.mjs');
const { knowledge } = await import('../src/agent/knowledge.mjs');
const { contextPack } = await import('../src/structural/contextPack.mjs');

const ROOT = mkdtempSync(join(tmpdir(), 'ci-knowledge-'));
const files = {
    'mail.mjs': 'export function pickStableJson(data) {\n  return JSON.stringify({ rate: data.rate });\n}\n',
    'other.mjs': 'export function unrelatedHelper(v) {\n  return v * 2;\n}\n',
    'moved.mjs': '\n\nexport function removedFn() {}\n',
};
for (const [rel, content] of Object.entries(files)) {
    mkdirSync(join(ROOT, rel, '..'), { recursive: true });
    writeFileSync(join(ROOT, rel), content);
}
await main(['init', '--root', ROOT, '--no-catalog']);
writeFileSync(projectConfigPath(ROOT), JSON.stringify({ embedder: 'hash' }));
const CFG = loadConfig(ROOT);
reindex(ROOT, CFG, { onChangedFile: buildChunkWriter(CFG) });

let routes = {};
let calls = [];
const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk)).on('end', () => {
        const body = JSON.parse(raw);
        calls.push({ path: req.url, body });
        const [status, payload] = routes[req.url]?.(body) ?? [404, 'Not Found'];
        res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
        res.end(typeof payload === 'string' ? payload : JSON.stringify(payload));
    });
});
const listen = (srv) => new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${srv.address().port}`)));
const NOTEPAD = await listen(server);
const closed = createServer();
const CLOSED = await listen(closed);
await new Promise((resolve) => closed.close(resolve));

function stubNotepad(next) {
    routes = next;
    calls = [];
    process.env.CODEINTEL_NOTEPAD_URL = NOTEPAD;
}
function notepadDown() {
    process.env.CODEINTEL_NOTEPAD_URL = CLOSED;
}

const seam = { key: 'seam:2', kind: 'seam', source_file: '.agents/system-map.md', preview: 'Отпечаток письма один' };
const searchHit = (unit) => ({ ...unit, scope: 'project', score: 0.03, anchors: ['mail.mjs::pickStableJson'] });
const anchorHit = (unit, tier = 0) => ({ ...unit, priority: 0.8, symbols: ['pickStableJson'], tier });

test('malformed or oversized Notepad response preserves code and other sources', async () => {
    for (const payload of [null, { results: {} }, { results: [null] }]) {
        stubNotepad({ '/kb/search': () => [200, payload], '/kb/anchored': () => [200, { units: [anchorHit(seam)] }] });
        const out = await knowledge(ROOT, CFG, { query: 'pickStableJson', k: 2 });
        assert.ok(out.code.length && out.degraded);
        assert.deepEqual(out.notes.map(note => note.key), ['seam:2']);
    }
});

test('valid Notepad JSON only degrades when the response crosses the byte cap', async () => {
    const response = JSON.stringify({ results: [searchHit({ ...seam, key: 'within-limit' })] });
    for (const oversized of [false, true]) {
        stubNotepad({
            '/kb/search': () => [200, oversized ? response.padEnd(1024 * 1024 + 1, ' ') : response],
            '/kb/anchored': () => [200, { units: [anchorHit(seam)] }],
        });
        const out = await knowledge(ROOT, CFG, { query: 'pickStableJson', k: 2 });
        assert.ok(out.code.length && out.notes.some(n => n.key === seam.key));
        assert.equal(out.notes.some(n => n.key === 'within-limit'), !oversized);
        assert.equal(Boolean(out.degraded), oversized);
    }
});

test('query: код, записи поиска и привязки первых фрагментов склеены без повторов', async () => {
    stubNotepad({
        '/kb/search': () => [200, { results: [searchHit(seam), searchHit({ key: 'note-a', kind: null, source_file: null, preview: 'заметка' })] }],
        '/kb/anchored': () => [200, { units: [anchorHit(seam), anchorHit({ key: 'inv:mail.x', kind: 'inv', source_file: '.agents/invariants.md', preview: 'инвариант' })] }],
    });
    const out = await knowledge(ROOT, CFG, { query: 'pickStableJson', k: 2 });
    assert.deepEqual(out.code[0], { symbol: 'pickStableJson', file: 'mail.mjs', line: 1, score: out.code[0].score });
    assert.deepEqual(out.notes.map((n) => n.key), ['seam:2', 'note-a', 'inv:mail.x']);
    assert.deepEqual(out.notes[0].via, ['search', 'mail.mjs::pickStableJson']);
    assert.equal('kind' in out.notes[1], false, 'пустые поля notepad не раздувают ответ');
    assert.equal(out.degraded, undefined);
    const anchoredCalls = calls.filter((c) => c.path === '/kb/anchored');
    assert.ok(anchoredCalls.some((c) => c.body.file === 'mail.mjs' && c.body.symbol === 'pickStableJson'));
    assert.ok(calls.every((c) => c.body.project === ROOT));
});

test('недоступный notepad: код отдаётся, причина в degraded; частичный отказ сохраняет полученное', async () => {
    notepadDown();
    const down = await knowledge(ROOT, CFG, { query: 'pickStableJson' });
    assert.equal(down.code[0].symbol, 'pickStableJson');
    assert.deepEqual(down.notes, []);
    assert.match(down.degraded, /notepad недоступен .*ECONNREFUSED/);

    stubNotepad({ '/kb/search': () => [404, 'Not Found'], '/kb/anchored': () => [200, { units: [anchorHit(seam)] }] });
    const partial = await knowledge(ROOT, CFG, { symbol: 'pickStableJson' });
    assert.deepEqual(partial.definitions, [{ file: 'mail.mjs', kind: 'function', line: 1 }]);
    assert.deepEqual(partial.notes.map((n) => n.key), ['seam:2']);
    assert.match(partial.degraded, /\/kb\/search: HTTP 404 Not Found/);
});

test('file: записи файла и символы с привязками; символ, ушедший из файла, получает line null', async () => {
    stubNotepad({
        '/kb/anchored': () => [200, { units: [{ ...seam, tier: 1, symbols: [] }, anchorHit({ key: 'inv:gone', kind: 'inv', preview: 'x' }, 2), { ...anchorHit({ key: 'inv:old', kind: 'inv', preview: 'y' }, 2), symbols: ['removedFn'] }] }],
    });
    const out = await knowledge(ROOT, CFG, { file: join(ROOT, 'mail.mjs') });
    assert.deepEqual(calls.map((c) => c.body), [{ file: 'mail.mjs', limit: 20, project: ROOT }]);
    assert.deepEqual(out.symbols, [{ name: 'pickStableJson', line: 1 }, { name: 'removedFn', line: null }]);
    assert.deepEqual(out.notes.map((n) => n.key), ['seam:2', 'inv:gone', 'inv:old']);
});

test('склейка: проектная и глобальная запись с одним ключом остаются разными', async () => {
    const { mergeNotes } = await import('../src/agent/knowledge.mjs');
    const merged = mergeNotes([
        { via: 'search', units: [{ key: 'rule', scope: 'project', preview: 'проект' }, { key: 'rule', scope: 'global', preview: 'общее' }] },
        { via: 'a.mjs', units: [{ key: 'rule', preview: 'проект' }] },
    ]);
    assert.deepEqual(merged.map((n) => [n.scope ?? 'project', n.preview, n.via]), [
        ['project', 'проект', ['search', 'a.mjs']],
        ['global', 'общее', ['search']],
    ]);
});

test('ровно один из query | symbol | file', async () => {
    await assert.rejects(knowledge(ROOT, CFG, {}), /ровно один/);
    await assert.rejects(knowledge(ROOT, CFG, { query: 'x', file: 'mail.mjs' }), /ровно один/);
});

test('context_pack: раздел knowledge с привязками символа, деградация и бюджет', async () => {
    const units = Array.from({ length: 5 }, (_, i) => anchorHit({ key: `inv:${i}`, kind: 'inv', source_file: '.agents/invariants.md', preview: 'п'.repeat(300) }));
    stubNotepad({ '/kb/anchored': () => [200, { units }] });
    const pack = await contextPack(ROOT, CFG, { symbol: 'pickStableJson', sections: ['definition', 'knowledge'] });
    assert.deepEqual(calls.map((c) => c.body), [{ file: 'mail.mjs', symbol: 'pickStableJson', project: ROOT }]);
    assert.deepEqual(pack.sections.knowledge[0], { key: 'inv:0', kind: 'inv', tier: 0, preview: 'п'.repeat(300) });

    const bounded = await contextPack(ROOT, CFG, { symbol: 'pickStableJson', sections: ['definition', 'knowledge'], budget_chars: 1200 });
    assert.ok(JSON.stringify(bounded).length <= 1200);
    assert.deepEqual(bounded.sections.knowledgeMeta, { total: 5, truncated: true });
    assert.equal(bounded.sections.knowledge.length, 1);

    notepadDown();
    const down = await contextPack(ROOT, CFG, { symbol: 'pickStableJson', sections: ['definition', 'knowledge'] });
    assert.match(down.sections.knowledge.unavailable, /notepad недоступен/);
    assert.ok(down.sections.definition.body.includes('JSON.stringify'));
});

test.after(() => {
    server.close();
    rmSync(ROOT, { recursive: true, force: true });
    rmSync(HOME, { recursive: true, force: true });
});
