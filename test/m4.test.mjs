// M4 DoD: catalog_scan регистрирует проекты; изоляция по умолчанию; кросс-проект по имени/scope=all;
// новая папка подхватывается повторным сканом; модель «без зеркала» (нет векторов в catalog.db).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const HOME = mkdtempSync(join(tmpdir(), 'ci-home-m4-'));
process.env.CODEINTEL_HOME = HOME;

const { loadConfig } = await import('../src/core/config.mjs');
const { projectConfigPath } = await import('../src/core/paths.mjs');
const { openCatalogDb } = await import('../src/core/db.mjs');
const { main } = await import('../src/cli.mjs');
const { reindex } = await import('../src/index/indexer.mjs');
const { buildChunkWriter, embedPending } = await import('../src/search/chunkPipeline.mjs');
const { scanRoots, listProjects, catalogSearch, registerProject } = await import('../src/catalog/catalog.mjs');

const ROOTS = mkdtempSync(join(tmpdir(), 'ci-roots-'));

async function mkProject(name, files) {
    const root = join(ROOTS, name);
    mkdirSync(root, { recursive: true });
    for (const [rel, content] of Object.entries(files)) {
        const abs = join(root, rel);
        mkdirSync(join(abs, '..'), { recursive: true });
        writeFileSync(abs, content);
    }
    await main(['init', '--root', root]);
    writeFileSync(projectConfigPath(root), JSON.stringify({ embedder: 'hash' }));
    const cfg = loadConfig(root);
    reindex(root, cfg, { onChangedFile: buildChunkWriter() });
    await embedPending(root, cfg);
    return root;
}

const projA = await mkProject('moya-mini', { 'comm.mjs': 'export function dirtyBanknoteCommission(rate){ return rate*0.9; }\n' });
const projB = await mkProject('crm-mini', { 'auth.mjs': 'export function jwtRefreshTokenRotation(token){ return rotate(token); }\n' });

const cfg = loadConfig(ROOTS);

test('catalog_scan регистрирует прямых детей корня', () => {
    assert.deepEqual(cfg.roots, [ROOTS]);
    const r = scanRoots(cfg);
    assert.ok(r.scanned >= 2);
    const names = listProjects().map((p) => p.name);
    assert.ok(names.includes('moya-mini'));
    assert.ok(names.includes('crm-mini'));
});

test('изоляция по умолчанию: поиск из projA не возвращает результаты projB', async () => {
    const local = await catalogSearch(projA, { query: 'dirtyBanknoteCommission' });
    assert.ok(local.results.some(x => x.project === 'moya-mini' && x.symbol === 'dirtyBanknoteCommission'));
    const r = await catalogSearch(projA, { query: 'jwt refresh token rotation' });
    assert.equal(r.mode, 'isolated');
    assert.ok(!r.results.some((x) => x.project === 'crm-mini'), 'изоляция: чужой проект не просочился');
});

test('кросс-проект по имени: project=crm-mini находит jwtRefreshTokenRotation без смены cwd', async () => {
    const r = await catalogSearch(projA, { query: 'jwt refresh token rotation', project: 'crm-mini' });
    assert.equal(r.mode, 'cross-project');
    assert.ok(r.results.length >= 1);
    assert.equal(r.results[0].project, 'crm-mini');
    assert.equal(r.results[0].symbol, 'jwtRefreshTokenRotation');
});

test('scope=all: поиск по всем проектам', async () => {
    const r = await catalogSearch(projA, { query: 'jwt refresh token rotation', scope: 'all' });
    assert.equal(r.mode, 'cross-all');
    assert.ok(r.results.some((x) => x.project === 'crm-mini' && x.symbol === 'jwtRefreshTokenRotation'));
});

test('новая папка подхватывается повторным сканом (автодетект)', async () => {
    mkdirSync(join(ROOTS, 'new-repo'));
    writeFileSync(join(ROOTS, 'new-repo', 'x.mjs'), 'export const y=1;\n');
    const before = listProjects().map((p) => p.name);
    assert.ok(!before.includes('new-repo'));
    const repeated = { ...cfg, roots: [ROOTS, ROOTS] };
    const r = scanRoots(repeated);
    assert.equal(r.added, 1);
    assert.equal(scanRoots(repeated).added, 0);
    const names = listProjects().map((p) => p.name);
    assert.ok(names.includes('new-repo'), 'новая папка зарегистрирована сканом');
    assert.ok(r.scanned >= 3);
});

test('модель «без зеркала»: catalog.db не содержит таблиц векторов/чанков', () => {
    const db = openCatalogDb();
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name);
    db.close();
    assert.ok(tables.includes('projects'));
    assert.ok(tables.includes('project_summaries'));
    assert.ok(!tables.includes('chunks'), 'нет зеркала чанков');
    assert.ok(!tables.includes('vec_chunks'), 'нет зеркала векторов');
});

test('project_summaries заполняется счётчиками при скане проиндексированного проекта', () => {
    scanRoots(cfg);
    const db = openCatalogDb();
    const rows = db.prepare('SELECT ps.file_count, ps.chunk_count, p.name FROM project_summaries ps JOIN projects p ON p.project_id=ps.project_id WHERE p.name=?').all('crm-mini');
    db.close();
    assert.ok(rows.length === 1 && rows[0].chunk_count >= 1, 'сводка с числом чанков');
});

test('registerProject идемпотентен для legacy-дублей D:/ и D:\\ путей', { skip: process.platform !== 'win32' }, () => {
    const root = join(ROOTS, 'legacy-slash');
    mkdirSync(root, { recursive: true });
    const slashRoot = root.replaceAll('\\', '/');
    const now = Date.now();
    const db = openCatalogDb();
    try {
        db.prepare('INSERT INTO projects(name, root_path, index_db, is_git, registered_at, last_seen_at) VALUES(?,?,?,?,?,?)').run(
            'legacy-slash',
            slashRoot,
            join(root, '.codeintel', 'index.db'),
            0,
            now,
            now,
        );
        db.prepare('INSERT INTO projects(name, root_path, index_db, is_git, registered_at, last_seen_at) VALUES(?,?,?,?,?,?)').run(
            'legacy-slash@legacy-slash_1',
            root,
            join(root, '.codeintel', 'index.db'),
            0,
            now,
            now,
        );
    } finally {
        db.close();
    }
    assert.doesNotThrow(() => registerProject(root));
    assert.ok(listProjects().some((p) => p.name === 'legacy-slash@legacy-slash_1'));
});

test('catalog keeps distinct POSIX case-sensitive paths and literal backslashes', { skip: process.platform === 'win32' }, () => {
    const upper = join(ROOTS, 'CaseSensitive');
    const lower = join(ROOTS, 'casesensitive');
    const backslash = join(ROOTS, 'native\\path');
    const slash = join(ROOTS, 'native', 'path');
    for (const root of [upper, lower, backslash, slash]) mkdirSync(root, { recursive: true });
    const ids = [upper, lower, backslash, slash].map(root => registerProject(root));
    assert.equal(new Set(ids).size, ids.length);
});

test.after(() => {
    rmSync(HOME, { recursive: true, force: true });
    rmSync(ROOTS, { recursive: true, force: true });
});
