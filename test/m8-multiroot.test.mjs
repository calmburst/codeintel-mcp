import { unusedPort } from './fixtures/unused-port.mjs';
// M8 multi-root (доработка 2026-06-04): один демон обслуживает НЕСКОЛЬКО репозиториев одновременно.
// Root запроса выбирается по заголовку X-Codeintel-Root; для каждого root — своя федерация (свой индекс).
// Доказываем: запрос с заголовком репо B видит символы B и НЕ видит символы A, и наоборот; /health
// показывает обе федерации; вторая федерация поднимается ЛЕНИВО при первом обращении.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

const __dirname = dirname(fileURLToPath(import.meta.url));
const BIN_MCP = join(__dirname, '..', 'bin', 'codeintel-mcp.mjs');
const HOME = mkdtempSync(join(tmpdir(), 'ci-home-m8mr-'));
process.env.CODEINTEL_HOME = HOME;
const PORT = await unusedPort();

const { loadConfig } = await import('../src/core/config.mjs');
const { projectConfigPath } = await import('../src/core/paths.mjs');
const { main } = await import('../src/cli.mjs');
const { reindex } = await import('../src/index/indexer.mjs');
const { buildChunkWriter, embedPending } = await import('../src/search/chunkPipeline.mjs');
const { startGateway } = await import('../src/gateway/daemon.mjs');
const { serviceToken } = await import('../src/core/serviceAuth.mjs');
const requestAuth = () => ({ Authorization: `Bearer ${serviceToken('gateway')}` });

// Два независимых репозитория с РАЗНЫМИ символами.
async function mkRepo(symbol) {
    const root = mkdtempSync(join(tmpdir(), 'ci-m8mr-'));
    writeFileSync(join(root, 'code.mjs'), `export function ${symbol}(x){ return x+1; }\n`);
    await main(['init', '--root', root]);
    writeFileSync(projectConfigPath(root), JSON.stringify({ embedder: 'hash' }));
    const cfg = loadConfig(root);
    reindex(root, cfg, { onChangedFile: buildChunkWriter() });
    await embedPending(root, cfg);
    return root;
}

const ROOT_A = await mkRepo('dirtyBanknoteCommission');
const ROOT_B = await mkRepo('crispMelonLevy');

// Федерация на каждый root — только utility, привязанный к индексу этого root (без serena/CRG, легко).
const starts = [];
const downstreamFactory = (root) => {
    starts.push(root);
    return [{ name: 'utility', command: process.execPath, args: [BIN_MCP], env: { ...process.env, CODEINTEL_PROJECT: root, CODEINTEL_HOME: HOME } }];
};

let gw;
function mkClient(rootHeader, auth = requestAuth()) {
    const c = new Client({ name: 'm8mr-test', version: '1.0.0' }, {
        capabilities: {}, versionNegotiation: { mode: { pin: '2026-07-28' } },
    });
    const opts = { requestInit: { headers: { ...auth, ...(rootHeader ? { 'X-Codeintel-Root': rootHeader } : {}) } } };
    return c.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${PORT}/mcp`), opts)).then(() => c);
}
async function search(c, query) {
    const r = await c.callTool({ name: 'search', arguments: { query } });
    return JSON.parse(r.content[0].text).results.map((x) => x.symbol);
}
async function searchAtRoot(c, query, root) {
    const r = await c.callTool({ name: 'search', arguments: { query, root } });
    return JSON.parse(r.content[0].text).results.map((x) => x.symbol);
}

test('старт: демон поднят на дефолтном root A', async () => {
    process.env.CODEINTEL_CLIENT_READER_TOKEN = 'fixture-reader-token-for-gateway-tests';
    writeFileSync(join(HOME, 'config.json'), JSON.stringify({gatewayClients: [{id: 'reader', roots: [ROOT_B], tools: ['search']}] }));
    gw = await startGateway([], { root: ROOT_A, allowedRoots: [ROOT_B], port: PORT, watch: false, downstreamFactory });
    assert.equal(gw.federations.size, 0);
    assert.deepEqual(starts, []);
});

test('auth, origin and permitted project are checked before loading a new federation', async () => {
    const url = `http://127.0.0.1:${PORT}/mcp`;
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
    const req = headers => fetch(url, { method: 'POST', headers, body });
    const before = starts.length;
    assert.equal((await req({ 'Content-Type': 'application/json' })).status, 401);
    assert.equal((await req({ ...requestAuth(), Origin: 'https://other.invalid' })).status, 403);
    assert.equal((await req({ ...requestAuth(), 'X-Codeintel-Root': HOME })).status, 403);
    assert.equal((await fetch(url, { method: 'POST', headers: { ...requestAuth(), 'X-Codeintel-Root': ROOT_B }, body: '{' })).status, 400);
    assert.equal((await fetch(url, { method: 'POST', headers: { ...requestAuth(), 'X-Codeintel-Root': ROOT_B },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: {} }) })).status, 400);
    const denied = await fetch(url, { method: 'POST', headers: {
        Authorization: `Bearer ${process.env.CODEINTEL_CLIENT_READER_TOKEN}`, 'X-Codeintel-Root': ROOT_B,
        'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
        'MCP-Protocol-Version': '2026-07-28', 'Mcp-Method': 'tools/call', 'Mcp-Name': 'index_status',
    }, body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'index_status', arguments: {}, _meta: {
        'io.modelcontextprotocol/protocolVersion': '2026-07-28',
        'io.modelcontextprotocol/clientInfo': { name: 'cold-acl-test', version: '1' },
        'io.modelcontextprotocol/clientCapabilities': {},
    } } }) });
    assert.equal(denied.status, 200);
    assert.equal((await denied.json()).result.isError, true);
    assert.equal(starts.length, before);
});

test('заголовок A → видит символ A, НЕ видит символ B (изоляция индексов)', async () => {
    const c = await mkClient(ROOT_A);
    try {
        assert.ok((await search(c, 'dirty banknote commission')).includes('dirtyBanknoteCommission'), 'A видит свой символ');
        assert.ok(!(await search(c, 'crisp melon levy')).includes('crispMelonLevy'), 'A НЕ видит символ B');
    } finally { await c.close(); }
});

test('заголовок B → ЛЕНИВО поднимает федерацию B и видит символ B, НЕ видит A', async () => {
    const before = gw.federations.size;
    const c = await mkClient(ROOT_B);
    try {
        assert.ok((await search(c, 'crisp melon levy')).includes('crispMelonLevy'), 'B видит свой символ через свою федерацию');
        assert.ok(!(await search(c, 'dirty banknote commission')).includes('dirtyBanknoteCommission'), 'B НЕ видит символ A');
    } finally { await c.close(); }
    assert.ok(gw.federations.size === before + 1, 'федерация B поднялась лениво (по заголовку)');
});

test('явный arguments.root имеет приоритет над header/default root', async () => {
    const withConflictingHeader = await mkClient(ROOT_A);
    const withoutHeader = await mkClient(null);
    try {
        assert.ok((await searchAtRoot(withConflictingHeader, 'crisp melon levy', ROOT_B)).includes('crispMelonLevy'));
        assert.ok((await searchAtRoot(withoutHeader, 'crisp melon levy', ROOT_B)).includes('crispMelonLevy'));
    } finally {
        await withConflictingHeader.close();
        await withoutHeader.close();
    }
});

test('reader credential has its own default project and tool permissions', async () => {
    const headers = { Authorization: `Bearer ${process.env.CODEINTEL_CLIENT_READER_TOKEN}` };
    const client = await mkClient(undefined, headers);
    try {
        assert.deepEqual((await client.listTools()).tools.map(t => t.name), ['search']);
        assert.ok((await search(client, 'crispMelonLevy')).includes('crispMelonLevy'));
        assert.equal((await client.callTool({ name: 'index_status', arguments: {} })).isError, true);
        assert.equal((await fetch(`http://127.0.0.1:${PORT}/health`, { headers })).status, 403);
        await assert.rejects(() => mkClient(ROOT_A, headers));
    } finally { await client.close(); }
});

test('/health показывает обе активные федерации (multi-root)', async () => {
    const h = await (await fetch(`http://127.0.0.1:${PORT}/health`, { headers: requestAuth() })).json();
    assert.equal(h.ok, true);
    assert.equal(h.roots.length, 2, 'две активные федерации');
    const roots = h.roots.map((r) => r.root.toLowerCase());
    assert.ok(roots.includes(ROOT_A.toLowerCase()) && roots.includes(ROOT_B.toLowerCase()), 'обе репы в health');
});

test('запрос без заголовка обслуживается дефолтным root A (обратная совместимость)', async () => {
    const c = await mkClient(null);
    try {
        assert.ok((await search(c, 'dirty banknote commission')).includes('dirtyBanknoteCommission'), 'без заголовка → дефолтный root A');
    } finally { await c.close(); }
});

test.after(async () => {
    if (gw) await gw.stop();
    rmSync(HOME, { recursive: true, force: true });
    rmSync(ROOT_A, { recursive: true, force: true });
    rmSync(ROOT_B, { recursive: true, force: true });
});
