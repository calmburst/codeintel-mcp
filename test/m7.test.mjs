// M7 DoD: все инструменты §14 доступны по MCP; лёгкие отвечают синхронно <100мс; тяжёлые возвращают jobId
// и не блокируют; полный цикл search → impact → check_status → test_affected(jobId) → job_status.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

const __dirname = dirname(fileURLToPath(import.meta.url));
const BIN_MCP = join(__dirname, '..', 'bin', 'codeintel-mcp.mjs');
const HOME = mkdtempSync(join(tmpdir(), 'ci-home-m7-'));
process.env.CODEINTEL_HOME = HOME;

const { loadConfig } = await import('../src/core/config.mjs');
const { projectConfigPath } = await import('../src/core/paths.mjs');
const { main } = await import('../src/cli.mjs');
const { reindex } = await import('../src/index/indexer.mjs');
const { buildChunkWriter, embedPending } = await import('../src/search/chunkPipeline.mjs');
const { McpStdioClient } = await import('../src/structural/mcpClient.mjs');
const { coordinatorSnapshot } = await import('../src/coordinator/store.mjs');

const root = mkdtempSync(join(tmpdir(), 'ci-m7-'));
mkdirSync(join(root, 'test'), { recursive: true });
writeFileSync(join(root, 'comm.mjs'), 'export function dirtyBanknoteCommission(rate){ return rate*0.9; }\n');
writeFileSync(join(root, 'test', 'comm.test.mjs'), "import { test } from 'node:test';\nimport assert from 'node:assert';\nimport { dirtyBanknoteCommission } from '../comm.mjs';\ntest('c',()=>assert.ok(dirtyBanknoteCommission(1)));\n");
await main(['init', '--root', root]);
writeFileSync(projectConfigPath(root), JSON.stringify({ embedder: 'hash' }));
const cfg = loadConfig(root);
reindex(root, cfg, { onChangedFile: buildChunkWriter() });
await embedPending(root, cfg);

function mkClient() {
    return new McpStdioClient({ command: process.execPath, args: [BIN_MCP], env: { ...process.env, CODEINTEL_PROJECT: root, CODEINTEL_HOME: HOME }, name: 'm7-test' });
}
async function callJson(client, name, args) {
    const { text } = await client.callTool(name, args || {});
    return JSON.parse(text);
}

test('MCP: все инструменты §14 зарегистрированы', async () => {
    const c = mkClient();
    try {
        const tools = await c.listTools();
        for (const t of ['search', 'symbols', 'impact', 'catalog_search', 'check_status', 'index_status', 'check_run', 'test_affected', 'test_full', 'build', 'e2e', 'reindex', 'embed_rebuild', 'catalog_scan', 'cache_invalidate', 'job_status', 'knowledge']) {
            assert.ok(tools.includes(t), `инструмент ${t} должен быть доступен по MCP`);
        }
    } finally {
        await c.stop();
    }
});

test('MCP 2026-07-28 по stdio: discovery и search без initialize', async () => {
    const client = new Client({ name: 'm7-modern', version: '1.0.0' }, {
        versionNegotiation: { mode: { pin: '2026-07-28' } },
    });
    try {
        await client.connect(new StdioClientTransport({
            command: process.execPath,
            args: [BIN_MCP],
            env: { ...process.env, CODEINTEL_PROJECT: root, CODEINTEL_HOME: HOME },
            windowsHide: true,
        }));
        assert.ok((await client.listTools()).tools.some((tool) => tool.name === 'search'));
        const result = await client.callTool({ name: 'search', arguments: { query: 'dirty banknote commission' } });
        assert.equal(JSON.parse(result.content[0].text).results[0].symbol, 'dirtyBanknoteCommission');
    } finally {
        await client.close();
    }
});

test('MCP лёгкие: index_status, search, impact, check_status отвечают синхронно', async () => {
    const c = mkClient();
    try {
        const st = await callJson(c, 'index_status', {});
        assert.equal(st.initialized, true);
        assert.ok(st.files >= 1);

        const s = await callJson(c, 'search', { query: 'dirty banknote commission' });
        assert.ok(s.results.length >= 1);
        assert.equal(s.results[0].symbol, 'dirtyBanknoteCommission');

        const imp = await callJson(c, 'impact', { file: 'comm.mjs' });
        assert.equal(imp.purpose, 'what-may-break');
        assert.equal(imp.not_for, 'affected-tests');

        const cs = await callJson(c, 'check_status', {});
        assert.ok(typeof cs.count === 'number');
    } finally {
        await c.stop();
    }
});

test('job_status marks an unknown job as an MCP error but listing remains successful', async () => {
    const client = mkClient();
    try {
        const missing = await client.callToolRaw('job_status', { jobId: 'missing-job-fixture' });
        assert.equal(missing.isError, true);
        assert.equal(JSON.parse(missing.content[0].text).code, 'JOB_NOT_FOUND');
        const listed = await callJson(client, 'job_status', {});
        assert.ok(Array.isArray(listed.jobs));
    } finally { await client.stop(); }
});

test('MCP тяжёлые: test_affected возвращает jobId и не блокирует; job_status доходит до done', async () => {
    const c = mkClient();
    try {
        const t0 = performance.now();
        const job = await callJson(c, 'test_affected', { changed_files: ['comm.mjs'], symbols: ['dirtyBanknoteCommission'] });
        const elapsed = performance.now() - t0;
        assert.ok(job.jobId, 'возвращён jobId');
        assert.ok(['queued', 'running'].includes(job.status));
        // Under the full parallel suite on Windows, spawning the detached Node worker can take
        // several seconds. The MCP contract is that the tool returns a running jobId, not that it
        // waits for the L2 result.
        assert.ok(elapsed < 10000, `тяжёлый инструмент не должен ждать L2-результат (${elapsed.toFixed(0)}ms)`);
        // опрос
        let done;
        const tStart = Date.now();
        for (;;) {
            done = await callJson(c, 'job_status', { jobId: job.jobId });
            if (['done', 'error', 'cancelled'].includes(done.status)) break;
            if (Date.now() - tStart > 30000) break;
            await new Promise((r) => setTimeout(r, 200));
        }
        assert.equal(done.status, 'done', `задача завершилась: ${JSON.stringify(done).slice(0, 200)}`);
    } finally {
        await c.stop();
    }
});

test.after(async () => {
    const deadline = Date.now() + 10_000;
    while (coordinatorSnapshot().leader && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(coordinatorSnapshot().leader, null, 'drain должен закрыть coordinator.db после idle-exit');
    rmSync(HOME, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
});
