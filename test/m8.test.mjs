import { unusedPort } from './fixtures/unused-port.mjs';
// M8 DoD: единый MCP-канал к шлюзу с федеративным тулсетом (утилита + проксируемые источники);
// тёплое состояние один раз; маршрутизация по инструменту; singleton по порту; корректный stop.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:http';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

const __dirname = dirname(fileURLToPath(import.meta.url));
const BIN_MCP = join(__dirname, '..', 'bin', 'codeintel-mcp.mjs');
const MOCK_CRG = join(__dirname, 'fixtures', 'mock-crg.mjs');
const MOCK_SERENA = join(__dirname, 'fixtures', 'mock-serena.mjs');
const HOME = mkdtempSync(join(tmpdir(), 'ci-home-m8-'));
process.env.CODEINTEL_HOME = HOME;
const PORT = await unusedPort();

const { loadConfig } = await import('../src/core/config.mjs');
const { projectConfigPath } = await import('../src/core/paths.mjs');
const { main } = await import('../src/cli.mjs');
const { reindex } = await import('../src/index/indexer.mjs');
const { buildChunkWriter, embedPending } = await import('../src/search/chunkPipeline.mjs');
const { startGateway, readGatewayLock } = await import('../src/gateway/daemon.mjs');
const { serviceToken } = await import('../src/core/serviceAuth.mjs');
const requestAuth = () => ({ Authorization: `Bearer ${serviceToken('gateway')}` });

const root = mkdtempSync(join(tmpdir(), 'ci-m8-'));
writeFileSync(join(root, 'comm.mjs'), 'export function dirtyBanknoteCommission(rate){ return rate*0.9; }\n');
await main(['init', '--root', root]);
writeFileSync(projectConfigPath(root), JSON.stringify({ embedder: 'hash' }));
const cfg = loadConfig(root);
reindex(root, cfg, { onChangedFile: buildChunkWriter() });
await embedPending(root, cfg);

let gw;
async function mkHttpClient() {
    const c = new Client({ name: 'm8-test', version: '1.0.0' }, {
        capabilities: {}, versionNegotiation: { mode: { pin: '2026-07-28' } },
    });
    await c.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${PORT}/mcp`), { requestInit: { headers: requestAuth() } }));
    return c;
}

test('шлюз поднимается и федерирует утилиту + проксируемый источник в один тулсет', async () => {
    gw = await startGateway([], {
        root,
        port: PORT,
        globalTools: true,
        watch: false,
        downstreams: [
            { name: 'utility', command: process.execPath, args: [BIN_MCP], env: { ...process.env, CODEINTEL_PROJECT: root, CODEINTEL_HOME: HOME } },
            { name: 'crg', command: process.execPath, args: [MOCK_CRG] },
            { name: 'serena', command: process.execPath, args: [MOCK_SERENA] },
        ],
    });
    const c = await mkHttpClient();
    try {
        const tools = (await c.listTools()).tools.map((t) => t.name);
        assert.ok(tools.includes('search'), 'нативный инструмент утилиты в тулсете');
        assert.ok(tools.includes('get_impact_radius_tool'), 'проксируемый инструмент CRG в том же тулсете');
        assert.ok(tools.includes('test_affected'), 'тяжёлые инструменты утилиты тоже федерированы');
    } finally {
        await c.close();
    }
});

test('gateway reactivates Serena without interrupting an active CRG call', { timeout: 15_000 }, async () => {
    const previous = gw.state.downstreams.find(d => d.name === 'serena');
    assert.ok(previous.up);
    const client = await mkHttpClient();
    const crgDownstream = gw.state.downstreams.find(d => d.name === 'crg');
    const crgTool = { name: 'get_impact_radius_tool', arguments: { changed_files: ['comm.mjs'] } };
    await crgDownstream.client.stop();
    await client.callTool(crgTool);
    const crg = crgDownstream.client.client;
    assert.ok(crg && crg !== crgDownstream.connection);
    const original = crg.callTool;
    const received = Promise.withResolvers();
    const release = Promise.withResolvers();
    crg.callTool = async function (...args) {
        const result = await original.apply(this, args);
        received.resolve();
        await release.promise;
        return result;
    };
    const active = client.callTool(crgTool);
    try {
        await Promise.race([received.promise, active.then(() => { throw new Error('test did not hold the CRG response'); })]);
        await previous.client.stop();
        const result = await client.callTool({ name: 'find_symbol', arguments: { name_path: 'testSymbol' } });
        assert.match(result.content[0].text, /DEFINITION testSymbol/);
        assert.notEqual(gw.state.downstreams.find(d => d.name === 'serena').connection, previous.connection);
        assert.equal(gw.state.downstreams.find(d => d.name === 'crg').connection, crg);
        release.resolve();
        const impact = JSON.parse((await active).content[0].text);
        assert.equal(impact.impacted_file_count, 132);
    } finally {
        release.resolve();
        crg.callTool = original;
        await client.close();
    }
});

test('federation-allowlist: get_wiki_page_tool скрыт из каталога, но прямой вызов по имени работает', async () => {
    const c = await mkHttpClient();
    try {
        const tools = (await c.listTools()).tools.map((t) => t.name);
        assert.ok(!tools.includes('get_wiki_page_tool'), 'вне allowlist → не рекламируется в tools/list');
        const r = JSON.parse((await c.callTool({ name: 'get_wiki_page_tool', arguments: { page_id: 'arch' } })).content[0].text);
        assert.equal(r.status, 'ok', 'скрытый инструмент обслужен по имени (обратная совместимость вызова)');
        assert.equal(r.page, 'arch');
    } finally {
        await c.close();
    }
});

test('маршрутизация: search → утилита; get_impact_radius_tool → проксируемый источник', async () => {
    const c = await mkHttpClient();
    try {
        const s = JSON.parse((await c.callTool({ name: 'search', arguments: { query: 'dirty banknote commission' } })).content[0].text);
        assert.ok(s.results.length >= 1 && s.results[0].symbol === 'dirtyBanknoteCommission', 'search обслужен утилитой');
        const imp = JSON.parse((await c.callTool({ name: 'get_impact_radius_tool', arguments: { changed_files: ['comm.mjs'] } })).content[0].text);
        assert.equal(imp.impacted_file_count, 132, 'impact обслужен проксируемым CRG-источником');
    } finally {
        await c.close();
    }
});

test('2026-07-28: discovery и вызов инструмента без initialize', async () => {
    const meta = {
        'io.modelcontextprotocol/protocolVersion': '2026-07-28',
        'io.modelcontextprotocol/clientInfo': { name: 'm8-wire', version: '1.0.0' },
        'io.modelcontextprotocol/clientCapabilities': {},
    };
    for (const [method, params] of [
        ['server/discover', {}],
        ['tools/call', { name: 'search', arguments: { query: 'dirty banknote commission' } }],
    ]) {
        const response = await fetch(`http://127.0.0.1:${PORT}/mcp`, {
            method: 'POST',
            headers: {
                ...requestAuth(),
                'Content-Type': 'application/json',
                Accept: 'application/json, text/event-stream',
                'MCP-Protocol-Version': '2026-07-28',
                'Mcp-Method': method,
                ...(params.name ? { 'Mcp-Name': params.name } : {}),
            },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: { ...params, _meta: meta } }),
        });
        assert.equal(response.status, 200);
        assert.equal(response.headers.get('mcp-session-id'), null);
        const body = await response.json();
        assert.equal(body.error, undefined, JSON.stringify(body));
        if (method === 'server/discover') assert.equal(body.result._meta['io.modelcontextprotocol/serverInfo'].name, 'codeintel-gateway');
        else assert.equal(JSON.parse(body.result.content[0].text).results[0].symbol, 'dirtyBanknoteCommission');
    }
});

test('2025-11-25: старый initialize и tools/call продолжают работать', async () => {
    const c = new Client({ name: 'm8-legacy', version: '1.0.0' }, {
        capabilities: {},
        versionNegotiation: { mode: 'legacy' },
    });
    try {
        await c.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${PORT}/mcp`), { requestInit: { headers: requestAuth() } }));
        const result = await c.callTool({ name: 'search', arguments: { query: 'dirty banknote commission' } });
        assert.equal(JSON.parse(result.content[0].text).results[0].symbol, 'dirtyBanknoteCommission');
    } finally {
        await c.close();
    }
});

test('live-эндпоинт даёт дешёвую liveness без coordinator/SQLite и lock-файл для хука', async () => {
    const r = await fetch(`http://127.0.0.1:${PORT}/live`);
    const live = await r.json();
    assert.equal(live.ok, true);
    assert.equal(live.port, PORT);
    assert.equal(live.pid, process.pid);
    assert.equal('coordinator' in live, false);
    assert.equal('roots' in live, false);
    const lock = readGatewayLock(PORT);
    assert.equal(lock.port, PORT);
    assert.equal(lock.pid, process.pid);
});

test('health-эндпоинт сохраняет расширенную диагностическую сводку', async () => {
    const r = await fetch(`http://127.0.0.1:${PORT}/health`, { headers: requestAuth() });
    const h = await r.json();
    assert.equal(h.ok, true);
    assert.ok(h.tools >= 2);
    assert.ok(h.downstreams.some((d) => d.name === 'utility' && d.up));
    assert.ok(h.coordinator);
});

test('singleton: порт занят — второй слушатель получает EADDRINUSE', async () => {
    await new Promise((resolve) => {
        const s = createServer();
        s.on('error', (e) => {
            assert.equal(e.code, 'EADDRINUSE', 'порт занят демоном (singleton)');
            resolve();
        });
        s.listen(PORT, '127.0.0.1', () => {
            s.close();
            assert.fail('порт не должен быть свободен, пока демон жив');
        });
    });
});

test('stop освобождает ресурсы (порт снова свободен)', async () => {
    await gw.stop();
    gw = undefined;
    assert.equal(readGatewayLock(PORT), null, 'lock снят');
    await new Promise((resolve, reject) => {
        const s = createServer();
        s.on('error', reject);
        s.listen(PORT, '127.0.0.1', () => {
            s.close(resolve); // порт освободился после stop
        });
    });
});

test.after(async () => {
    if (gw) await gw.stop();
    rmSync(HOME, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
});
