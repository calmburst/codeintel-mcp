import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HOME = mkdtempSync(join(tmpdir(), 'ci-home-final-perf-compat-'));
process.env.CODEINTEL_HOME = HOME;

const __dirname = dirname(fileURLToPath(import.meta.url));
const BIN_MCP = join(__dirname, '..', 'bin', 'codeintel-mcp.mjs');
const { main } = await import('../src/cli.mjs');
const { loadConfig } = await import('../src/core/config.mjs');
const { projectConfigPath } = await import('../src/core/paths.mjs');
const { openIndexDb } = await import('../src/core/db.mjs');
const { expandForFts } = await import('../src/core/ftsText.mjs');
const { reindex } = await import('../src/index/indexer.mjs');
const { buildChunkWriter, embedPending } = await import('../src/search/chunkPipeline.mjs');
const { McpStdioClient } = await import('../src/structural/mcpClient.mjs');

async function indexedProject() {
    const root = mkdtempSync(join(tmpdir(), 'ci-final-perf-compat-'));
    writeFileSync(
        join(root, 'many.mjs'),
        Array.from({ length: 8 }, (_, i) => `export function worker${i}() { return 'value-${i}'; }`).join('\n'),
    );
    await main(['init', '--root', root]);
    writeFileSync(projectConfigPath(root), JSON.stringify({ embedder: 'hash' }));
    const cfg = loadConfig(root);
    reindex(root, cfg, { onChangedFile: buildChunkWriter(cfg) });
    await embedPending(root, cfg);
    return { root, cfg };
}

function tracePrepare(db, queries) {
    return new Proxy(db, {
        get(target, prop) {
            if (prop === 'prepare') {
                return (sql) => {
                    queries.push(String(sql).replace(/\s+/g, ' ').trim());
                    return target.prepare(sql);
                };
            }
            const value = Reflect.get(target, prop, target);
            return typeof value === 'function' ? value.bind(target) : value;
        },
    });
}

test('FTS expansion сохраняет документ один раз и добавляет camel/snake/acronym токены', () => {
    assert.equal(
        expandForFts('prefix cacheWarmup URLParser snake_case suffix'),
        'prefix cacheWarmup URLParser snake_case suffix cache Warmup URL Parser snake case',
    );
    assert.equal(expandForFts('plain words only'), 'plain words only');
    assert.equal(expandForFts('URLParser URLParser'), 'URLParser URLParser URL Parser', 'одно expansion не дублируется');
});

test('schema migration пересобирает legacy FTS из chunks с v8 expansion', async () => {
    const { root, cfg } = await indexedProject();
    let db = openIndexDb(root, { embedDim: cfg.embedDim });
    const source = db
        .prepare("SELECT chunk_id,symbol_name,breadcrumb,content FROM chunks WHERE kind<>'window' ORDER BY chunk_id LIMIT 1")
        .get();
    db.prepare('DELETE FROM fts_chunks WHERE rowid=?').run(source.chunk_id);
    db.prepare('INSERT INTO fts_chunks(rowid,symbol_name,breadcrumb,content) VALUES(?,?,?,?)')
        .run(source.chunk_id, source.symbol_name, source.breadcrumb, 'LEGACY_DUPLICATED_SENTINEL LEGACY_DUPLICATED_SENTINEL');
    db.prepare("INSERT OR REPLACE INTO meta(key,value) VALUES('schema_version','7')").run();
    db.close();

    db = openIndexDb(root, { embedDim: cfg.embedDim });
    try {
        assert.equal(Number(db.prepare("SELECT value FROM meta WHERE key='schema_version'").get().value), 10);
        assert.equal(db.prepare('SELECT content FROM fts_chunks WHERE rowid=?').get(source.chunk_id).content, expandForFts(source.content));
    } finally {
        db.close();
        rmSync(root, { recursive: true, force: true });
    }
});

test('embedPending(limit) ограничивает content SQL и missing-current занимает только остаток batch', async () => {
    const { root, cfg } = await indexedProject();
    const db = openIndexDb(root, { embedDim: cfg.embedDim });
    try {
        const ids = db.prepare('SELECT chunk_id FROM chunks ORDER BY chunk_id').all().map((row) => Number(row.chunk_id));
        assert.ok(ids.length >= 4);

        db.prepare('UPDATE chunks SET embedder_version=NULL').run();
        const limitedQueries = [];
        const limited = await embedPending(root, cfg, { db: tracePrepare(db, limitedQueries), lease: false, limit: 1 });
        assert.equal(limited.attempted, 1);
        assert.equal(limited.embedded, 1);
        assert.equal(limited.pending, ids.length - 1, 'итоговая статистика остаётся точной для всего корпуса');
        assert.ok(
            limitedQueries.some((sql) => /embedder_version IS NULL.+ORDER BY chunk_id LIMIT \?/i.test(sql)),
            'stale ids выбираются SQL LIMIT до materialization content',
        );
        assert.ok(
            !limitedQueries.some((sql) => /^SELECT chunk_id FROM chunks WHERE embedder_version=\?/i.test(sql)),
            'при заполненном stale batch missing-current даже не сканируется',
        );

        await embedPending(root, cfg, { db, lease: false });
        db.prepare('UPDATE chunks SET embedder_version=NULL WHERE chunk_id=?').run(ids[0]);
        db.prepare('DELETE FROM vec_chunks WHERE chunk_id=?').run(BigInt(ids[1]));
        const repairQueries = [];
        const repaired = await embedPending(root, cfg, { db: tracePrepare(db, repairQueries), lease: false, limit: 2 });
        assert.equal(repaired.attempted, 2);
        assert.equal(repaired.embedded, 2);
        assert.equal(repaired.pending, 0);
        assert.ok(
            repairQueries.some((sql) => /^SELECT chunk_id FROM chunks WHERE embedder_version=\? ORDER BY chunk_id$/i.test(sql)),
            'missing-current проверяется snapshot-ом ids только на незаполненный остаток',
        );
        const contentRepair = repairQueries.find((sql) => /FROM chunks WHERE chunk_id IN \(/i.test(sql));
        assert.match(contentRepair || '', /IN \(\?,\?\)$/i, 'content materialized одним bounded batch только для двух выбранных ids');
    } finally {
        db.close();
        rmSync(root, { recursive: true, force: true });
    }
});

test('MCP reindex рекламирует deprecated scope как optional compatibility argument', async () => {
    const { root } = await indexedProject();
    const client = new McpStdioClient({
        command: process.execPath,
        args: [BIN_MCP],
        env: { ...process.env, CODEINTEL_PROJECT: root, CODEINTEL_HOME: HOME },
        name: 'final-perf-compat-test',
    });
    try {
        const definition = (await client.listToolDefs()).find((tool) => tool.name === 'reindex');
        assert.ok(definition?.inputSchema?.properties?.scope, 'scope остаётся в MCP input schema');
        assert.ok(!(definition.inputSchema.required || []).includes('scope'), 'scope остаётся optional');
    } finally {
        await client.stop();
        rmSync(root, { recursive: true, force: true });
    }
});

test.after(() => rmSync(HOME, { recursive: true, force: true }));
