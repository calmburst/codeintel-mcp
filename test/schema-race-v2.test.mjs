import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import fs, { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';

const { openDb, openIndexDb, getMeta, setMeta } = await import('../src/core/db.mjs');
const { indexDbPath } = await import('../src/core/paths.mjs');
const { SCHEMA_VERSION } = await import('../src/core/schema.mjs');

test('unsupported index metadata is refused before changing the journal or contents', (t) => {
    const root = mkdtempSync(join(tmpdir(), 'ci-refuse-schema-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const state = join(root, '.codeintel');
    mkdirSync(state);
    const path = indexDbPath(root);
    for (const [version, error] of [[String(SCHEMA_VERSION + 1), /новее поддерживаемой/], ['invalid', /некорректное/],
        [String(SCHEMA_VERSION), /структура индекса не соответствует/]]) {
        const raw = new DatabaseSync(path);
        raw.exec('CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT); CREATE TABLE IF NOT EXISTS retained(data TEXT);');
        raw.prepare('INSERT OR REPLACE INTO meta(key,value) VALUES (?,?)').run('schema_version', version);
        raw.close();
        const before = readFileSync(path);
        const entries = readdirSync(state);
        assert.throws(() => openIndexDb(root), error);
        assert.throws(() => openIndexDb(root, { create: true }), error);
        assert.deepEqual(readFileSync(path), before);
        assert.deepEqual(readdirSync(state), entries);
    }
});

function seedLegacyIndex(root) {
    const db = openDb(indexDbPath(root), { create: true });
    db.exec(`
      CREATE TABLE files (
        file_id INTEGER PRIMARY KEY, path TEXT NOT NULL UNIQUE, sha256 TEXT NOT NULL,
        lang TEXT, size_bytes INTEGER, mtime_ms INTEGER, indexed_at INTEGER
      );
      CREATE TABLE chunks (
        chunk_id INTEGER PRIMARY KEY, file_id INTEGER NOT NULL REFERENCES files(file_id) ON DELETE CASCADE,
        kind TEXT NOT NULL, symbol_name TEXT, breadcrumb TEXT, start_line INTEGER, end_line INTEGER,
        content TEXT NOT NULL, chunk_hash TEXT NOT NULL, embedder_version TEXT
      );
      CREATE VIRTUAL TABLE vec_chunks USING vec0(chunk_id INTEGER PRIMARY KEY, embedding FLOAT[8]);
      CREATE VIRTUAL TABLE fts_chunks USING fts5(symbol_name, breadcrumb, content, tokenize='unicode61');
      CREATE TABLE symbols (
        symbol_id INTEGER PRIMARY KEY, file_id INTEGER NOT NULL REFERENCES files(file_id) ON DELETE CASCADE,
        name TEXT NOT NULL, kind TEXT, start_line INTEGER
      );
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
      INSERT INTO files(file_id,path,sha256,lang) VALUES(1,'legacy.mjs','sha','mjs');
      INSERT INTO chunks(chunk_id,file_id,kind,symbol_name,breadcrumb,start_line,end_line,content,chunk_hash,embedder_version)
        VALUES(1,1,'function','legacyFn','// file: legacy.mjs',1,1,'function legacyFn(){}','hash',NULL);
      INSERT INTO fts_chunks(rowid,symbol_name,breadcrumb,content)
        VALUES(1,'legacyFn','// file: legacy.mjs','function legacyFn(){}');
      INSERT INTO symbols(symbol_id,file_id,name,kind,start_line) VALUES(1,1,'legacyFn','function',1);
      INSERT INTO meta(key,value) VALUES('schema_version','7');
    `);
    db.close();
}

test('a legacy version with a non-virtual vector table is refused without migration', (t) => {
    const root = mkdtempSync(join(tmpdir(), 'ci-refuse-legacy-table-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    seedLegacyIndex(root);
    const path = indexDbPath(root);
    const raw = openDb(path, { journal: false });
    try {
        raw.exec("PRAGMA journal_mode = DELETE; DROP TABLE vec_chunks; CREATE TABLE vec_chunks(chunk_id INTEGER PRIMARY KEY, embedding BLOB); INSERT INTO vec_chunks VALUES(1, x'0011');");
    } finally { raw.close(); }
    const before = readFileSync(path);
    assert.throws(() => openIndexDb(root, { embedDim: 8 }), /структура индекса не соответствует/);
    assert.throws(() => openIndexDb(root, { create: true, embedDim: 8 }), /структура индекса не соответствует/);
    assert.deepEqual(readFileSync(path), before);
});

test('an index without unique file paths is refused without migration', (t) => {
    const root = mkdtempSync(join(tmpdir(), 'ci-refuse-file-schema-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    seedLegacyIndex(root);
    const path = indexDbPath(root);
    const raw = openDb(path, { journal: false });
    try {
        raw.exec(`PRAGMA foreign_keys = OFF; PRAGMA journal_mode = DELETE;
            CREATE TABLE replacement(file_id INTEGER PRIMARY KEY, path TEXT NOT NULL, sha256 TEXT NOT NULL,
                lang TEXT, size_bytes INTEGER, mtime_ms INTEGER, indexed_at INTEGER);
            INSERT INTO replacement SELECT * FROM files; DROP TABLE files; ALTER TABLE replacement RENAME TO files;`);
    } finally { raw.close(); }
    const before = readFileSync(path);
    assert.throws(() => openIndexDb(root, { embedDim: 8 }), /структура индекса не соответствует/);
    assert.deepEqual(readFileSync(path), before);
    const indexed = openDb(path, { journal: false });
    try {
        indexed.exec('CREATE UNIQUE INDEX paths_binary ON files(path); CREATE UNIQUE INDEX paths_nocase ON files(path COLLATE NOCASE);');
    } finally { indexed.close(); }
    const withNoCase = readFileSync(path);
    assert.throws(() => openIndexDb(root, { embedDim: 8 }), /структура индекса не соответствует/);
    assert.deepEqual(readFileSync(path), withNoCase);
});

function migrationWorker(root) {
    const moduleUrl = new URL('../src/core/db.mjs', import.meta.url).href;
    const source = `
      import { parentPort, workerData } from 'node:worker_threads';
      const { openIndexDb, getMeta } = await import(workerData.moduleUrl);
      parentPort.postMessage({ type: 'ready' });
      parentPort.once('message', () => {
        try {
          const db = openIndexDb(workerData.root, { embedDim: 8 });
          const version = Number(getMeta(db, 'schema_version'));
          const parents = db.prepare('PRAGMA table_info(chunks)').all().filter((row) => row.name === 'parent_chunk_id').length;
          db.close();
          parentPort.postMessage({ type: 'done', ok: true, version, parents });
        } catch (error) {
          parentPort.postMessage({ type: 'done', ok: false, error: error?.stack || String(error) });
        } finally {
          parentPort.close();
        }
      });
    `;
    const worker = new Worker(source, { eval: true, type: 'module', workerData: { root, moduleUrl } });
    return waitForMigrationWorker(worker);
}

function waitForMigrationWorker(worker) {
    const ready = Promise.withResolvers();
    let done, failure, finished = false;
    const fail = error => {
        if (finished) return;
        failure = error;
        ready.reject(error);
        done?.reject(error);
    };
    worker.on('message', (message) => {
        if (message.type === 'ready') ready.resolve();
        if (message.type === 'done' && done) { finished = true; done.resolve(message); }
    });
    worker.on('error', fail);
    worker.on('exit', code => fail(new Error(`migration worker exited ${code} before completing the protocol`)));
    return { worker, ready: ready.promise, start() {
        if (failure) return Promise.reject(failure);
        done = Promise.withResolvers();
        worker.postMessage('start');
        return done.promise;
    } };
}

test('migration fixture reports a worker exiting before ready or done', async () => {
    for (const code of ['throw Error("startup")', 'process.exit(0)']) {
        const run = waitForMigrationWorker(new Worker(code, { eval: true }));
        await assert.rejects(run.ready, /startup|before completing the protocol/);
    }
    const run = waitForMigrationWorker(new Worker("require('node:worker_threads').parentPort.postMessage({type:'ready'})", { eval: true }));
    await run.ready;
    await assert.rejects(run.start(), /before completing the protocol/);
});

test('legacy chunks must retain a real integer rowid alias', (t) => {
    const root = mkdtempSync(join(tmpdir(), 'ci-refuse-chunk-rowid-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    seedLegacyIndex(root);
    const path = indexDbPath(root);
    const raw = openDb(path, { journal: false });
    try {
        raw.exec(`PRAGMA foreign_keys = OFF; PRAGMA journal_mode = DELETE;
            CREATE TABLE replacement(chunk_id TEXT PRIMARY KEY, file_id INTEGER NOT NULL,
                kind TEXT NOT NULL, symbol_name TEXT, breadcrumb TEXT, start_line INTEGER, end_line INTEGER,
                content TEXT NOT NULL, chunk_hash TEXT NOT NULL, embedder_version TEXT);
            INSERT INTO replacement SELECT * FROM chunks; DROP TABLE chunks; ALTER TABLE replacement RENAME TO chunks;`);
    } finally { raw.close(); }
    const before = readFileSync(path);
    assert.throws(() => openIndexDb(root, { embedDim: 8 }), /структура индекса не соответствует/);
    assert.deepEqual(readFileSync(path), before);
});

test('migration checks the index owner again under the writer lock', (t) => {
    const root = mkdtempSync(join(tmpdir(), 'ci-migration-owner-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    seedLegacyIndex(root);
    const path = indexDbPath(root);
    const exec = DatabaseSync.prototype.exec;
    let updated = false;
    const spy = mock.method(DatabaseSync.prototype, 'exec', function (sql) {
        if (sql === 'BEGIN IMMEDIATE' && !updated) {
            updated = true;
            const other = openDb(path, { journal: false });
            try { setMeta(other, 'source_root', 'a different project'); }
            finally { other.close(); }
        }
        return exec.call(this, sql);
    });
    try { assert.throws(() => openIndexDb(root, { create: true, embedDim: 8 }), { code: 'IO' }); }
    finally { spy.mock.restore(); }
    assert.ok(updated);
    const intact = openDb(path, { readonly: true });
    try {
        assert.equal(getMeta(intact, 'source_root'), 'a different project');
        assert.equal(getMeta(intact, 'schema_version'), '7');
    } finally { intact.close(); }
});

test('migration rolls back if a WAL sidecar changes within its transaction', (t) => {
    const root = mkdtempSync(join(tmpdir(), 'ci-migration-wal-identity-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    seedLegacyIndex(root);
    const path = indexDbPath(root);
    const exec = DatabaseSync.prototype.exec;
    const lstat = fs.lstatSync;
    let replaced = false;
    const race = mock.method(DatabaseSync.prototype, 'exec', function (sql) {
        const result = exec.call(this, sql);
        if (sql.includes('CREATE TABLE IF NOT EXISTS files (')) replaced = true;
        return result;
    });
    const stat = mock.method(fs, 'lstatSync', (file, options) => {
        const info = lstat(file, options);
        if (replaced && file === path + '-wal') info.ino += 1n;
        return info;
    });
    syncBuiltinESMExports();
    try { assert.throws(() => openIndexDb(root, { create: true, embedDim: 8 }), { code: 'IO' }); }
    finally {
        stat.mock.restore();
        syncBuiltinESMExports();
        race.mock.restore();
    }
    assert.ok(replaced);
    const intact = openDb(path, { readonly: true });
    try { assert.equal(getMeta(intact, 'schema_version'), '7'); }
    finally { intact.close(); }
});

test('parallel first-open serializes and re-checks a legacy schema migration', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ci-schema-race-v2-'));
    const runs = [];
    try {
        seedLegacyIndex(root);
        runs.push(migrationWorker(root), migrationWorker(root));
        await Promise.all(runs.map((run) => run.ready));
        const results = await Promise.all(runs.map(run => run.start()));
        assert.ok(results.every((result) => result.ok), JSON.stringify(results));
        assert.ok(results.every((result) => result.version === SCHEMA_VERSION));
        assert.ok(results.every((result) => result.parents === 1));

        const db = openIndexDb(root, { embedDim: 8 });
        assert.equal(Number(getMeta(db, 'schema_version')), SCHEMA_VERSION);
        assert.equal(db.prepare('SELECT COUNT(*) AS n FROM fts_chunks').get().n, 1);
        assert.equal(db.prepare("SELECT COUNT(*) AS n FROM fts_chunks WHERE fts_chunks MATCH 'legacyFn'").get().n, 1);
        db.close();
    } finally {
        await Promise.all(runs.map(run => run.worker.terminate()));
        rmSync(root, { recursive: true, force: true });
    }
});
