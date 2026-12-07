import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const HOME = mkdtempSync(join(tmpdir(), 'ci-home-reconcile-v2-'));
process.env.CODEINTEL_HOME = HOME;

const { main } = await import('../src/cli.mjs');
const { loadConfig } = await import('../src/core/config.mjs');
const { projectConfigPath } = await import('../src/core/paths.mjs');
const { openIndexDb, getMeta, setMeta } = await import('../src/core/db.mjs');
const { hashContent } = await import('../src/core/hash.mjs');
const { reindex } = await import('../src/index/indexer.mjs');
const { walk } = await import('../src/index/walker.mjs');
const { CHUNKER_VERSION } = await import('../src/index/chunker.mjs');
const { buildChunkWriter, embedPending } = await import('../src/search/chunkPipeline.mjs');

function tmpProject(files) {
    const root = mkdtempSync(join(tmpdir(), 'ci-reconcile-v2-'));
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

function functionWindowCounts(db) {
    return db
        .prepare(
            `SELECT p.chunk_id, p.content, COUNT(w.chunk_id) AS windows
             FROM chunks p
             LEFT JOIN chunks w ON w.parent_chunk_id=p.chunk_id AND w.kind='window'
             WHERE p.kind='function' AND p.symbol_name='same'
             GROUP BY p.chunk_id ORDER BY p.chunk_id`,
        )
        .all()
        .map((row) => ({ ...row, chunk_id: Number(row.chunk_id), windows: Number(row.windows) }));
}

test('incremental window re-key claims every old row at most once', async () => {
    const common = Array.from({ length: 900 }, (_, i) => `const v${i}=step(${i});`).join('');
    const declaration = (marker) => `function same(){${common}const marker=${marker};}`;
    const root = tmpProject({ 'same.mjs': declaration(1) + declaration(1) });
    try {
        const cfg = await initHashProject(root);
        const writer = buildChunkWriter(cfg);
        reindex(root, cfg, { onChangedFile: writer });

        let db = openIndexDb(root, { embedDim: cfg.embedDim });
        const before = functionWindowCounts(db);
        db.close();
        assert.equal(before.length, 2);
        assert.ok(before[0].windows > 1);
        assert.equal(before[0].windows, before[1].windows);

        // The first parent hash changes, while all of its early windows remain byte-identical.
        // The second occurrence stays exact-hash identical and must not steal those claimed ids.
        writeFileSync(join(root, 'same.mjs'), declaration(2) + declaration(1));
        reindex(root, cfg, { onChangedFile: writer });

        db = openIndexDb(root, { embedDim: cfg.embedDim });
        const after = functionWindowCounts(db);
        db.close();
        assert.equal(after.length, 2);
        assert.ok(after.some((row) => row.content.includes('marker=2')));
        assert.ok(after.every((row) => row.windows === before[0].windows), JSON.stringify({ before, after }));
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test('writer fault rolls back file SHA and the next normal reconcile repairs derived state', async () => {
    const oldSource = 'export function value(){ return "OLD"; }\n';
    const newSource = 'export function value(){ return "NEW"; }\n';
    const root = tmpProject({ 'value.mjs': oldSource });
    try {
        const cfg = await initHashProject(root);
        const writer = buildChunkWriter(cfg);
        reindex(root, cfg, { onChangedFile: writer });
        writeFileSync(join(root, 'value.mjs'), newSource);

        assert.throws(
            () => reindex(root, cfg, {
                onChangedFile(args) {
                    writer(args);
                    throw new Error('fault after derived write');
                },
            }),
            /fault after derived write/,
        );

        let db = openIndexDb(root, { embedDim: cfg.embedDim });
        assert.equal(db.prepare("SELECT sha256 FROM files WHERE path='value.mjs'").get().sha256, hashContent(oldSource));
        assert.match(db.prepare("SELECT content FROM chunks WHERE symbol_name='value'").get().content, /OLD/);
        db.close();

        const retry = reindex(root, cfg, { onChangedFile: writer });
        assert.deepEqual(retry.changedRels, ['value.mjs']);
        db = openIndexDb(root, { embedDim: cfg.embedDim });
        assert.equal(db.prepare("SELECT sha256 FROM files WHERE path='value.mjs'").get().sha256, hashContent(newSource));
        assert.match(db.prepare("SELECT content FROM chunks WHERE symbol_name='value'").get().content, /NEW/);
        db.close();
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test('structural-only reindex leaves a durable writer retry watermark', async () => {
    const root = tmpProject({ 'value.mjs': 'export function value(){ return "OLD"; }\n' });
    try {
        const cfg = await initHashProject(root);
        const writer = buildChunkWriter(cfg);
        reindex(root, cfg, { onChangedFile: writer });
        writeFileSync(join(root, 'value.mjs'), 'export function value(){ return "NEW"; }\n');

        reindex(root, cfg);
        let db = openIndexDb(root, { embedDim: cfg.embedDim });
        assert.match(db.prepare("SELECT content FROM chunks WHERE symbol_name='value'").get().content, /OLD/);
        assert.deepEqual(JSON.parse(getMeta(db, 'reconcile_dirty_files')), ['value.mjs']);
        db.close();

        const retry = reindex(root, cfg, { onChangedFile: writer });
        assert.deepEqual(retry.changedRels, ['value.mjs']);
        db = openIndexDb(root, { embedDim: cfg.embedDim });
        assert.match(db.prepare("SELECT content FROM chunks WHERE symbol_name='value'").get().content, /NEW/);
        assert.deepEqual(JSON.parse(getMeta(db, 'reconcile_dirty_files')), []);
        db.close();
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test('read/readdir/stat traversal failures preserve last-known-good rows and freshness watermark', async () => {
    const root = tmpProject({
        'src/a.mjs': 'export function alpha(){ return "ALPHA"; }\n',
        'src/b.mjs': 'export function beta(){ return "BETA"; }\n',
        'ok.mjs': 'export function ok(){ return "OLD"; }\n',
    });
    try {
        const cfg = await initHashProject(root);
        const writer = buildChunkWriter(cfg);
        reindex(root, cfg, { onChangedFile: writer });
        await embedPending(root, cfg);

        let db = openIndexDb(root, { embedDim: cfg.embedDim });
        const initialReconcile = getMeta(db, 'last_reconcile_at');
        const protectedChunkIds = db
            .prepare("SELECT c.chunk_id FROM chunks c JOIN files f ON f.file_id=c.file_id WHERE f.path LIKE 'src/%'")
            .all()
            .map((row) => Number(row.chunk_id));
        assert.ok(protectedChunkIds.length > 0);
        assert.ok(protectedChunkIds.every((id) => db.prepare('SELECT 1 FROM vec_chunks WHERE chunk_id=?').get(BigInt(id))));
        setMeta(db, 'chunker_version', 'legacy');
        db.close();

        writeFileSync(join(root, 'ok.mjs'), 'export function ok(){ return "NEW"; }\n');
        const deniedDir = join(root, 'src');
        const permissionError = Object.assign(new Error('permission denied'), { code: 'EACCES' });
        const failedDirWalk = (projectRoot, projectCfg) => walk(projectRoot, projectCfg, {
            readdir(dir, options) {
                if (dir === deniedDir) throw permissionError;
                return readdirSync(dir, options);
            },
            stat: statSync,
        });
        const partial = reindex(root, cfg, { onChangedFile: writer, walkFn: failedDirWalk });
        assert.equal(partial.traversalErrors, 1);
        assert.equal(partial.readErrors, 1);
        assert.equal(partial.removed, 0);
        assert.equal(partial.skipped, 2);

        db = openIndexDb(root, { embedDim: cfg.embedDim });
        assert.equal(db.prepare('SELECT COUNT(*) AS n FROM files').get().n, 3);
        assert.equal(getMeta(db, 'last_reconcile_at'), initialReconcile, 'partial traversal must not advance freshness');
        assert.equal(getMeta(db, 'chunker_version'), 'legacy', 'partial traversal must not bless the new format');
        assert.equal(Number(getMeta(db, 'chunker_upgrade_target')), CHUNKER_VERSION);
        assert.deepEqual(JSON.parse(getMeta(db, 'reconcile_dirty_files')), ['src/a.mjs', 'src/b.mjs']);
        assert.ok(protectedChunkIds.every((id) => db.prepare('SELECT 1 FROM vec_chunks WHERE chunk_id=?').get(BigInt(id))));
        assert.ok(protectedChunkIds.every((id) => db.prepare('SELECT 1 FROM fts_chunks WHERE rowid=?').get(id)));
        assert.equal(JSON.parse(getMeta(db, 'last_parse_errors'))[0].stage, 'readdir');
        db.close();

        const recovered = reindex(root, cfg, { onChangedFile: writer });
        assert.equal(recovered.traversalErrors, 0);
        assert.equal(recovered.forcedFull, false, 'upgrade continuation retries only the durable dirty ledger');
        assert.deepEqual(recovered.changedRels.sort(), ['src/a.mjs', 'src/b.mjs']);
        db = openIndexDb(root, { embedDim: cfg.embedDim });
        assert.equal(Number(getMeta(db, 'chunker_version')), CHUNKER_VERSION);
        assert.equal(getMeta(db, 'chunker_upgrade_target'), null);
        assert.match(db.prepare("SELECT content FROM chunks WHERE symbol_name='ok'").get().content, /NEW/);
        const recoveredReconcile = getMeta(db, 'last_reconcile_at');
        db.close();

        const failedReadWalk = (projectRoot, projectCfg) => {
            const snapshot = walk(projectRoot, projectCfg);
            const unreadable = snapshot.find((entry) => entry.rel === 'src/a.mjs');
            unreadable.abs = join(root, 'missing-src-a.mjs');
            return snapshot;
        };
        const readPartial = reindex(root, cfg, { onChangedFile: writer, walkFn: failedReadWalk });
        assert.equal(readPartial.traversalErrors, 0);
        assert.equal(readPartial.readErrors, 1);
        assert.equal(readPartial.removed, 0);
        db = openIndexDb(root, { embedDim: cfg.embedDim });
        assert.equal(db.prepare("SELECT COUNT(*) AS n FROM files WHERE path='src/a.mjs'").get().n, 1);
        assert.equal(getMeta(db, 'last_reconcile_at'), recoveredReconcile, 'partial content read must not advance freshness');
        assert.equal(JSON.parse(getMeta(db, 'last_parse_errors'))[0].stage, 'read');
        assert.deepEqual(JSON.parse(getMeta(db, 'reconcile_dirty_files')), ['src/a.mjs']);
        db.close();

        const failedFile = join(root, 'src', 'a.mjs');
        const failedStatWalk = (projectRoot, projectCfg) => walk(projectRoot, projectCfg, {
            readdir: readdirSync,
            stat(abs) {
                if (abs === failedFile) throw permissionError;
                return statSync(abs);
            },
        });
        const statPartial = reindex(root, cfg, { onChangedFile: writer, walkFn: failedStatWalk });
        assert.equal(statPartial.traversalErrors, 1);
        assert.equal(statPartial.removed, 0);
        assert.equal(statPartial.skipped, 1);
        db = openIndexDb(root, { embedDim: cfg.embedDim });
        assert.equal(db.prepare("SELECT COUNT(*) AS n FROM files WHERE path='src/a.mjs'").get().n, 1);
        assert.equal(getMeta(db, 'last_reconcile_at'), recoveredReconcile);
        assert.equal(JSON.parse(getMeta(db, 'last_parse_errors'))[0].stage, 'stat');
        db.close();

        writeFileSync(join(root, '.gitignore'), 'src/\n');
        const gitignorePath = join(root, '.gitignore');
        const failedGitignoreWalk = (projectRoot, projectCfg) => walk(projectRoot, projectCfg, {
            readdir: readdirSync,
            stat: statSync,
            readFile(abs, encoding) {
                if (abs === gitignorePath) throw permissionError;
                return readFileSync(abs, encoding);
            },
        });
        const ignorePartial = reindex(root, cfg, { onChangedFile: writer, walkFn: failedGitignoreWalk });
        assert.equal(ignorePartial.traversalErrors, 1);
        assert.equal(ignorePartial.removed, 0);
        assert.equal(ignorePartial.skipped, 3);
        db = openIndexDb(root, { embedDim: cfg.embedDim });
        assert.equal(db.prepare('SELECT COUNT(*) AS n FROM files').get().n, 3);
        assert.equal(getMeta(db, 'last_reconcile_at'), recoveredReconcile);
        assert.equal(JSON.parse(getMeta(db, 'last_parse_errors'))[0].stage, 'gitignore');
        db.close();
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test.after(() => rmSync(HOME, { recursive: true, force: true }));
