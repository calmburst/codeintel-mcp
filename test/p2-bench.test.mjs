import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { radiusRecall, scoreRanking } from '../bench/retrieval-metrics.mjs';
import { openIndexDb } from '../src/core/db.mjs';
import { loadConfig } from '../src/core/config.mjs';
import { reindex } from '../src/index/indexer.mjs';
import { buildChunkWriter, embedPending } from '../src/search/chunkPipeline.mjs';
import { putResult } from '../src/checks/cache.mjs';
import { runnerVersion } from '../src/checks/policy.mjs';
import { search } from '../src/search/hybrid.mjs';

test('nDCG normalizes against the labelled top-K, and radius recall requires measured paths', () => {
    const metric = scoreRanking(['found', 'found'], ['found', 'missed'], 2, (a, b) => a === b);
    assert.equal(metric.ndcg, 1 / (1 + 1 / Math.log2(3)));
    assert.equal(metric.recall, 0.5);
    const expected = new Set(['a/index.mjs', 'b/index.mjs']);
    assert.equal(radiusRecall(expected, new Set(['a/index.mjs', 'irrelevant/index.mjs'])), 0.5);
    assert.equal(radiusRecall(expected, null), null);
    assert.equal(radiusRecall(new Set(), new Set()), null);
});

test('benchmark CLIs measure real coverage, fail on absent churn inputs and isolate cache writes', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'ci-bench-regression-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const home = join(dir, 'home'), root = join(dir, 'project');
    process.env.CODEINTEL_HOME = home;
    mkdirSync(home);
    mkdirSync(join(root, 'a'), { recursive: true });
    mkdirSync(join(root, 'b'));
    const mock = join(dir, 'crg.mjs');
    const impactFixture = join(dir, 'impact.json');
    writeFileSync(impactFixture, JSON.stringify({ status: 'ok', impacted_files: ['a/consumer.mjs'] }));
    writeFileSync(mock, `
        import { McpServer } from ${JSON.stringify(import.meta.resolve('@modelcontextprotocol/server'))};
        import { StdioServerTransport } from ${JSON.stringify(import.meta.resolve('@modelcontextprotocol/server/stdio'))};
        import { z } from ${JSON.stringify(import.meta.resolve('zod'))};
        import { readFileSync } from 'node:fs';
        const server = new McpServer({ name: 'bench-fixture', version: '1' });
        for (const name of ['get_minimal_context_tool', 'get_impact_radius_tool']) {
            server.registerTool(name, { inputSchema: z.object({}) }, async () => ({
                content: [{ type: 'text', text: name === 'get_impact_radius_tool'
                    ? readFileSync(${JSON.stringify(impactFixture)}, 'utf8') : JSON.stringify({ status: 'ok', metadata: { file: 'b/consumer.mjs' } }) }],
            }));
        }
        await server.connect(new StdioServerTransport());
    `);
    writeFileSync(join(home, 'config.json'), JSON.stringify({ embedder: 'hash', embedDim: 8, crgCommand: process.execPath, crgArgs: [mock] }));
    writeFileSync(join(root, 'hub.mjs'), 'export function hub(value) { return value; }');
    for (const sub of ['a','b']) writeFileSync(join(root, sub, 'consumer.mjs'), "import { hub } from '../hub.mjs';\nexport function consumer(input) { return hub(input); }\n");
    const cfg = loadConfig(root);
    openIndexDb(root, { create: true, embedDim: cfg.embedDim, embedder: cfg.embedder }).close();
    reindex(root, cfg, { onChangedFile: buildChunkWriter(cfg) });
    await embedPending(root, cfg);
    const run = (file, args) => spawnSync(process.execPath, [fileURLToPath(new URL('../bench/' + file, import.meta.url)), root, ...args],
        { encoding: 'utf8', windowsHide: true, timeout: 30000 });
    const macro = run('macro.mjs', ['hub.mjs']);
    assert.equal(macro.status, 1, macro.stderr);
    const report = JSON.parse(readFileSync(join(root, 'debug_logs/codeintel-bench/macro-search-efficiency.json'), 'utf8'));
    assert.equal(report.perHub[0].blastRadius, 2);
    assert.equal(report.radius_recall.B, 0.5);
    assert.equal(report.radius_recall.C, null);
    assert.equal(report.thresholds_18_7_cost['radius_recall(C) >= radius_recall(A)+0.10'], false);
    writeFileSync(impactFixture, JSON.stringify({ status: 'ok', impacted_files: [], changed_files: ['a/consumer.mjs'],
        metadata: { file: 'b/consumer.mjs', paths: ['a/consumer.mjs'] } }));
    const empty = run('macro.mjs', ['hub.mjs']);
    assert.equal(empty.status, 1, empty.stderr);
    const missing = JSON.parse(readFileSync(join(root, 'debug_logs/codeintel-bench/macro-search-efficiency.json'), 'utf8'));
    assert.equal(missing.radius_recall.B, null);
    assert.equal(missing.thresholds_18_7_cost['radius_recall(C) >= radius_recall(A)+0.10'], false);

    const churn = run('churn-eval.mjs', ['missing.mjs']);
    assert.equal(churn.status, 1, churn.stderr);
    assert.match(churn.stdout, /VERDICT: FAIL/);
    const db = openIndexDb(root);
    try {
        const target = 'a/consumer.mjs';
        putResult(db, root, { target, checkType: 'eslint', runnerVersion: runnerVersion(root, 'eslint', target), diagnostics: [], ttlMs: cfg.checkTtlMs });
        const rows = () => db.prepare('SELECT * FROM check_cache ORDER BY cache_key').all();
        const before = rows();
        const micro = run('micro.mjs', [join(dir, 'micro.json'), 'hub']);
        assert.equal(micro.status, 0, micro.stderr);
        assert.equal(JSON.parse(readFileSync(join(dir, 'micro.json'), 'utf8')).metrics.l0_check_status_ms.n, 60);
        assert.deepEqual(rows(), before);
    } finally { db.close(); }

    // Give C more importers than its top-8 search budget and exactly one graph-only hit.
    // The expected recall then differs from the CRG-only, search-only and perfect scores.
    const importers = new Set(['a/consumer.mjs', 'b/consumer.mjs']);
    for (let i = 0; i < 12; i++) {
        const file = 'caller-' + i + '.mjs';
        importers.add(file);
        writeFileSync(join(root, file), `import { hub } from './hub.mjs';\nexport function consumer${i}(input) { return hub(input); }\n`);
    }
    reindex(root, cfg, { onChangedFile: buildChunkWriter(cfg) });
    await embedPending(root, cfg);
    const response = await search(root, cfg, { query: 'consumers and call sites of hub module', k: 8 });
    const searchHits = new Set(response.results.map(r => r.file).filter(file => importers.has(file)));
    assert.ok(searchHits.size > 0 && searchHits.size < importers.size - 1);
    const graphOnly = [...importers].find(file => file.startsWith('caller-') && !searchHits.has(file));
    assert.ok(graphOnly);
    mkdirSync(join(root, '.code-review-graph'));
    const graph = new DatabaseSync(join(root, '.code-review-graph', 'graph.db'));
    try {
        graph.exec('CREATE TABLE nodes(qualified_name,file_path,kind,name,line_start); CREATE TABLE edges(source_qualified,target_qualified,kind)');
        const node = graph.prepare("INSERT INTO nodes VALUES(?,?,'function',?,1)");
        node.run('hub', 'hub.mjs', 'hub');
        node.run('graphOnly', graphOnly, 'consumer');
        graph.exec("INSERT INTO edges VALUES('graphOnly','hub','CALLS')");
    } finally { graph.close(); }
    const positive = run('macro.mjs', ['hub.mjs']);
    assert.equal(positive.status, 1, positive.stderr); // B still has an empty impacted_files response.
    const combined = JSON.parse(readFileSync(join(root, 'debug_logs/codeintel-bench/macro-search-efficiency.json'), 'utf8'));
    assert.equal(combined.perHub[0].blastRadius, importers.size);
    assert.equal(combined.radius_recall.C, (searchHits.size + 1) / importers.size);
});
