import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import fs, { mkdirSync, mkdtempSync, readFileSync, renameSync, rmdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { basename, dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { canonicalProjectRoot, indexDbPath, projectDir, resolveProjectPath, withProjectState } from '../src/core/paths.mjs';
import { loadConfig } from '../src/core/config.mjs';
import { applyIndexSchema, getMeta, openCatalogDb, openDb, openIndexDb, setMeta } from '../src/core/db.mjs';
import { sha256 } from '../src/core/hash.mjs';
import { catalogSearch, registerProject, scanRoots } from '../src/catalog/catalog.mjs';
import { runJobWork } from '../src/checks/l2runners.mjs';
import { cloneFamily } from '../src/search/cloneFamily.mjs';
import { doctor } from '../src/agent/doctor.mjs';
import { SerenaClient } from '../src/structural/serena.mjs';
import { McpStdioClient } from '../src/structural/mcpClient.mjs';

const home = mkdtempSync(join(tmpdir(), 'ci-boundary-home-'));
process.env.CODEINTEL_HOME = home;
test.after(() => rmSync(home, { recursive: true, force: true }));

test('one project key for aliases, safe inline state, and physical file boundaries', async () => {
    const root = mkdtempSync(join(home, 'project-'));
    const outside = mkdtempSync(join(home, 'other-'));
    const file = join(outside, 'marker.mjs');
    writeFileSync(file, 'export const marker = true');
    writeFileSync(join(outside, 'index.db'), 'independent state');
    const link = (target, path) => symlinkSync(target, path, process.platform === 'win32' ? 'junction' : 'dir');
    const alias = join(home, 'root-alias');
    link(root, alias);
    assert.deepEqual(canonicalProjectRoot(root), canonicalProjectRoot(alias));
    const unrelated = join(root, 'outside');
    link(outside, unrelated);
    assert.equal(resolveProjectPath(root, 'absent.mjs', { missing: true }).exists, false);
    assert.throws(() => resolveProjectPath(root, 'outside/marker.mjs'), { code: 'BAD_ARGS' });
    const cfg = { embedder: 'hash', embedDim: 8 };
    await assert.rejects(() => cloneFamily(root, cfg, { symbol: 'marker', file: 'outside/marker.mjs' }), { code: 'BAD_ARGS' });
    await assert.rejects(() => doctor(root, cfg, { file: 'outside/marker.mjs' }), { code: 'BAD_ARGS' });
    const legacy = join(root, '.codeintel');
    link(outside, legacy);
    assert.throws(() => openIndexDb(root, { create: true }), { code: 'IO' });
    assert.equal(readFileSync(join(outside, 'index.db'), 'utf8'), 'independent state');
    if (process.platform === 'win32') rmdirSync(legacy);
    else unlinkSync(legacy);
    withProjectState(() => {
        projectDir(root);
        mkdirSync(legacy);
        assert.throws(() => projectDir(root), { code: 'IO' });
    });
    assert.equal(projectDir(root), legacy);
});

test('a registered alias keeps its existing index and catalog ID', () => {
    const root = mkdtempSync(join(home, 'physical-'));
    const alias = join(home, 'legacy-registry-alias');
    symlinkSync(root, alias, process.platform === 'win32' ? 'junction' : 'dir');
    const oldKey = process.platform === 'win32' ? alias.toLowerCase() : alias;
    const oldIndex = join(home, 'projects', `${basename(oldKey)}-${sha256(oldKey).slice(0, 20)}`, 'index.db');
    const legacy = openDb(oldIndex, { create: true });
    try { applyIndexSchema(legacy, 8); setMeta(legacy, 'legacy-key', 'retained'); setMeta(legacy, 'source_root', canonicalProjectRoot(root).rootKey); }
    finally { legacy.close(); }
    const catalog = openCatalogDb();
    let id;
    try {
        id = Number(catalog.prepare('INSERT INTO projects(name,root_path,index_db,is_git,registered_at,last_seen_at) VALUES(?,?,?,0,1,1)')
            .run('legacy-registry-alias', alias, oldIndex).lastInsertRowid);
    } finally { catalog.close(); }
    assert.equal(indexDbPath(root), oldIndex);
    assert.equal(registerProject(root), id);
    assert.equal(indexDbPath(root), oldIndex);
    const emptyInline = join(root, '.codeintel');
    mkdirSync(emptyInline);
    try { assert.equal(indexDbPath(root), oldIndex); }
    finally { rmdirSync(emptyInline); }
    const existing = openIndexDb(root, { embedDim: 8 });
    try { assert.equal(getMeta(existing, 'legacy-key'), 'retained'); }
    finally { existing.close(); }
    const state = dirname(oldIndex);
    const originalState = state + '-saved';
    const foreignState = mkdtempSync(join(home, 'foreign-index-state-'));
    const foreignIndex = join(foreignState, 'index.db');
    writeFileSync(foreignIndex, 'independent');
    renameSync(state, originalState);
    symlinkSync(foreignState, state, process.platform === 'win32' ? 'junction' : 'dir');
    try {
        assert.throws(() => openIndexDb(root, { create: true, embedDim: 8 }), { code: 'IO' });
        assert.equal(readFileSync(foreignIndex, 'utf8'), 'independent');
    } finally {
        if (process.platform === 'win32') rmdirSync(state);
        else unlinkSync(state);
        renameSync(originalState, state);
    }
    renameSync(oldIndex, oldIndex + '.saved');
    writeFileSync(join(state, 'config.json'), '{}');
    try { assert.throws(() => openIndexDb(root, { create: true, embedDim: 8 }), { code: 'IO' }); }
    finally {
        unlinkSync(join(state, 'config.json'));
        renameSync(oldIndex + '.saved', oldIndex);
    }
    const anotherRoot = mkdtempSync(join(home, 'redirected-'));
    if (process.platform === 'win32') rmdirSync(alias);
    else unlinkSync(alias);
    symlinkSync(anotherRoot, alias, process.platform === 'win32' ? 'junction' : 'dir');
    assert.throws(() => indexDbPath(anotherRoot), { code: 'IO' });
    const unchanged = openDb(oldIndex, { readonly: true });
    try { assert.equal(getMeta(unchanged, 'legacy-key'), 'retained'); }
    finally { unchanged.close(); }
    rmdirSync(anotherRoot);
    const unrelated = mkdtempSync(join(home, 'unrelated-'));
    assert.doesNotThrow(() => projectDir(unrelated));
});

test('pinned state allows a new SQLite sidecar generation between connections', () => {
    const root = mkdtempSync(join(home, 'index-sidecar-'));
    const state = join(root, '.codeintel');
    mkdirSync(state);
    const wal = join(state, 'index.db-wal');
    writeFileSync(wal, 'ordinary fixture');
    withProjectState(() => {
        assert.equal(projectDir(root), state);
        renameSync(wal, wal + '.saved');
        writeFileSync(wal, 'another ordinary fixture');
        assert.equal(projectDir(root), state);
    });
});

test('pinned state refuses replacement of its parent before creating an external index', () => {
    const root = mkdtempSync(join(home, 'index-parent-'));
    const parent = dirname(projectDir(root));
    const saved = parent + '-saved';
    mkdirSync(parent, { recursive: true });
    withProjectState(() => {
        projectDir(root);
        renameSync(parent, saved);
        mkdirSync(parent);
        try { assert.throws(() => projectDir(root), { code: 'IO' }); }
        finally {
            rmdirSync(parent);
            renameSync(saved, parent);
        }
    });
});

test('an alias changed during index initialization cannot become owner of the previous index', () => {
    const root = mkdtempSync(join(home, 'index-owner-'));
    const replacement = mkdtempSync(join(home, 'index-replacement-'));
    const alias = join(home, 'index-owner-alias');
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    symlinkSync(root, alias, linkType);
    const source = openIndexDb(root, { create: true, embedDim: 8 });
    source.exec("DELETE FROM meta WHERE key='source_root'");
    setMeta(source, 'schema_version', 7);
    source.close();
    const exec = DatabaseSync.prototype.exec;
    let replaced = false;
    const spy = mock.method(DatabaseSync.prototype, 'exec', function (sql) {
        if (sql === 'BEGIN IMMEDIATE' && !replaced) {
            if (process.platform === 'win32') rmdirSync(alias);
            else unlinkSync(alias);
            symlinkSync(replacement, alias, linkType);
            replaced = true;
        }
        return exec.call(this, sql);
    });
    try { assert.throws(() => openIndexDb(alias, { create: true, embedDim: 8 }), { code: 'IO' }); }
    finally { spy.mock.restore(); }
    assert.ok(replaced);
    const intact = openDb(indexDbPath(root), { readonly: true });
    try {
        assert.equal(getMeta(intact, 'source_root'), null);
        assert.equal(getMeta(intact, 'schema_version'), '7');
    }
    finally { intact.close(); }
});

test('catalog skips unreadable neighbors and reports access failures for an explicitly selected root', async () => {
    const scanRoot = mkdtempSync(join(home, 'catalog-scope-'));
    const blockedRoot = join(scanRoot, '00-unavailable');
    const root = join(scanRoot, '99-accessible');
    mkdirSync(blockedRoot);
    mkdirSync(root);
    const id = registerProject(blockedRoot);
    const original = fs.lstatSync;
    const stat = mock.method(fs, 'lstatSync', (path, options) => {
        if (path === blockedRoot) throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
        return original(path, options);
    });
    syncBuiltinESMExports();
    try {
        assert.throws(() => registerProject(blockedRoot), { code: 'EACCES' });
        assert.deepEqual(scanRoots({ roots: [scanRoot], blacklist: [] }).projects, [basename(root)]);
        assert.notEqual(registerProject(root), id);
        await assert.rejects(() => catalogSearch(root, { project: basename(blockedRoot), query: 'example' }), { code: 'EACCES' });
    } finally {
        stat.mock.restore();
        syncBuiltinESMExports();
    }
    assert.equal(registerProject(blockedRoot), id);
});

test('trusted config owns executables and remote destinations, project still selects its GPU profile', async () => {
    const root = mkdtempSync(join(home, 'config-'));
    const state = join(root, '.codeintel');
    mkdirSync(state);
    writeFileSync(join(state, 'config.json'), JSON.stringify({
        embedder: 'local', ollamaUrl: 'https://other.invalid', serenaCommand: 'untrusted-setting',
        localEmbedding: { device: 'cuda', modelPath: 'local-model.gguf', worker: 'untrusted-setting', gpuPercent: 50, maxGpuTemperatureC: 77 },
    }));
    const cfg = loadConfig(root);
    assert.equal(cfg.ollamaUrl, 'http://127.0.0.1:11434');
    assert.equal(cfg.serenaCommand, undefined);
    assert.equal(cfg.localEmbedding.worker, 'codeintel-embedding-worker');
    assert.deepEqual([cfg.localEmbedding.modelPath, cfg.localEmbedding.gpuPercent, cfg.localEmbedding.maxGpuTemperatureC], ['local-model.gguf', 50, 77]);
    openIndexDb(root, { create: true }).close();
    writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts: {} }));
    await assert.rejects(() => runJobWork(root, cfg, 'e2e', { script: 'invalid script name' }), { code: 'BAD_ARGS' });
});

test('in-flight MCP result belongs to its original connection', async () => {
    const mcp = new McpStdioClient({ command: process.execPath });
    const gate = Promise.withResolvers();
    const connection = { callTool: () => gate.promise };
    mcp.client = connection;
    const result = mcp.callToolRaw('sample', {}, { connection });
    mcp.client = null;
    gate.resolve({ content: [] });
    await assert.rejects(result, /no longer active/);
});

test('Serena serializes project operations and reactivates after a failed attempt', async () => {
    const client = new SerenaClient({}, { command: process.execPath });
    let active;
    let connection = {};
    const runs = [];
    client.mcp = {
        start: async () => connection,
        callTool: async (_name, { project }) => {
            if (project === 'unavailable') throw new Error('test activation failed');
            active = project;
            runs.push(project);
        },
        stop: async () => { connection = {}; active = undefined; },
    };
    const inspect = root => client.withProject(root, async () => { await Promise.resolve(); return active; });
    assert.deepEqual(await Promise.all([inspect('a'), inspect('b')]), ['a', 'b']);
    await assert.rejects(() => inspect('unavailable'), /test activation failed/);
    assert.equal(await inspect('b'), 'b');
    await client.stop();
    assert.equal(await inspect('b'), 'b');
    assert.deepEqual(runs, ['a', 'b', 'b', 'b']);
    const entered = Promise.withResolvers(), release = Promise.withResolvers();
    const pending = client.withProject('b', () => { entered.resolve(); return release.promise; });
    await entered.promise;
    const stopped = client.stop();
    release.resolve('old response');
    await assert.rejects(pending, /session stopped/);
    await stopped;
});

test('Windows uses the trusted Corepack JS entry point and preserves pnpm arguments', { skip: process.platform !== 'win32' }, async (t) => {
    const root = mkdtempSync(join(home, 'pnpm-project-'));
    const install = join(home, 'trusted install with spaces');
    const directory = join(install, 'node_modules', 'corepack', 'dist');
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, 'pnpm.js'), 'console.log(JSON.stringify(process.argv.slice(2)))');
    writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts: { 'test:e2e': 'fixture', 'smoke проверка': 'fixture' } }));
    const previous = process.env.PATH;
    process.env.PATH = install;
    t.after(() => { process.env.PATH = previous; });
    openIndexDb(root, { create: true, embedDim: 8 }).close();
    const result = await runJobWork(root, { embedDim: 8 }, 'e2e', {});
    assert.ok(result.ok, result.tail);
    assert.match(readFileSync(result.logPath, 'utf8'), /\["run","test:e2e"\]/);
    const named = await runJobWork(root, { embedDim: 8 }, 'e2e', { script: 'smoke проверка' });
    assert.ok(named.ok, named.tail);
    assert.match(readFileSync(named.logPath, 'utf8'), /\["run","smoke проверка"\]/);
});
