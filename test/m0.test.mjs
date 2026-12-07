// M0 DoD: content-hash CRLF==LF; init создаёт index.db по схеме §8.2; index_status отвечает.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Изоляция глобального каталога ДО импорта модулей, читающих CODEINTEL_HOME.
const HOME = mkdtempSync(join(tmpdir(), 'ci-home-'));
process.env.CODEINTEL_HOME = HOME;

const { hashContent, sha256, normalizeEol } = await import('../src/core/hash.mjs');
const { openIndexDb, projectInitialized } = await import('../src/core/db.mjs');
const { indexStatus } = await import('../src/core/index.mjs');
const { main } = await import('../src/cli.mjs');
const { listProjects } = await import('../src/catalog/catalog.mjs');

function tmpProject() {
    const root = mkdtempSync(join(tmpdir(), 'ci-proj-'));
    writeFileSync(join(root, 'sample.mjs'), 'export const x = 1;\n');
    return root;
}

test('content-hash: CRLF и LF дают идентичный SHA-256 (регрессия Windows-checkout)', () => {
    const crlf = 'line1\r\nline2\r\nend';
    const lf = 'line1\nline2\nend';
    assert.equal(hashContent(crlf), hashContent(lf));
    assert.equal(normalizeEol(crlf), lf);
    // одиночный CR тоже нормализуется
    assert.equal(hashContent('a\rb'), sha256('a\nb'));
});

test('init создаёт внешний index.db с полной схемой §8.2', async () => {
    const root = tmpProject();
    const code = await main(['init', '--root', root, '--json']);
    assert.equal(code, 0);
    assert.ok(projectInitialized(root), 'index.db должен существовать после init');

    const db = openIndexDb(root, { embedDim: 768 });
    const tables = db
        .prepare("SELECT name FROM sqlite_master WHERE type IN ('table','view') ")
        .all()
        .map((r) => r.name);
    for (const t of ['files', 'chunks', 'vec_chunks', 'fts_chunks', 'symbols', 'file_deps', 'check_cache', 'meta']) {
        assert.ok(tables.includes(t), `таблица ${t} должна присутствовать`);
    }
    // версия схемы записана
    const ver = db.prepare("SELECT value v FROM meta WHERE key='schema_version'").get();
    assert.ok(ver && Number(ver.v) >= 1);
    // vec0 рабочая: размерность 768
    db.exec("CREATE VIRTUAL TABLE _probe USING vec0(id integer primary key, e float[768])");
    db.close();
    rmSync(root, { recursive: true, force: true });
});

test('index_status перед выдачей делает content-hash reconcile', async () => {
    const root = tmpProject();
    await main(['init', '--root', root]);
    const st = await indexStatus(root);
    assert.equal(st.initialized, true);
    assert.equal(st.files, 1);
    assert.equal(st.chunks, 1);
    assert.equal(st.embeddings, 0);
    assert.equal(st.mode, 'bm25-only');
    assert.equal(st.ageMin, 0);
    assert.equal(st.refresh.scanned, 1);
    rmSync(root, { recursive: true, force: true });
});

test('init регистрирует проект в caталоге catalog.db', async () => {
    const root = tmpProject();
    await main(['init', '--root', root]);
    const projects = listProjects();
    assert.ok(
        projects.some((p) => p.root_path === root),
        'проект должен быть в каталоге',
    );
    rmSync(root, { recursive: true, force: true });
});

test('init --no-catalog создаёт автономный индекс без записи в catalog.db', async () => {
    const root = tmpProject();
    const code = await main(['init', '--root', root, '--no-catalog', '--json']);
    assert.equal(code, 0);
    assert.ok(projectInitialized(root), 'автономный index.db должен существовать после init');
    assert.ok(
        !listProjects().some((p) => p.root_path === root),
        'автономный corpus-root не должен попадать в глобальный каталог',
    );
    rmSync(root, { recursive: true, force: true });
});

test('index_status до init: initialized=false', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ci-noinit-'));
    const st = await indexStatus(root);
    assert.equal(st.initialized, false);
    rmSync(root, { recursive: true, force: true });
});

test.after(() => {
    if (existsSync(HOME)) rmSync(HOME, { recursive: true, force: true });
});
