import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HOME = mkdtempSync(join(tmpdir(), 'ci-home-storage-'));
const ROOTS = mkdtempSync(join(tmpdir(), 'ci-storage-'));
process.env.CODEINTEL_HOME = HOME;
writeFileSync(join(HOME, 'config.json'), JSON.stringify({ embedder: 'hash', embedDim: 32 }));

const { projectDir, indexDbPath, projectConfigPath, findProjectRoot } = await import('../src/core/paths.mjs');
const { loadConfig } = await import('../src/core/config.mjs');
const { openIndexDb } = await import('../src/core/db.mjs');
const { listProjects } = await import('../src/catalog/catalog.mjs');
const { recordProfile, profilePath, profileSummary } = await import('../src/core/profile.mjs');
const { listStoredJobs } = await import('../src/coordinator/store.mjs');
const BIN = fileURLToPath(new URL('../bin/codeintel.mjs', import.meta.url));

function cli(root, ...options) {
    const result = spawnSync(process.execPath, [BIN, 'init', '--root', root, '--json', ...options], {
        encoding: 'utf8', windowsHide: true, env: process.env,
    });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
}

test('new project storage is deterministic, external and distinct for equal folder names', () => {
    const root = join(ROOTS, 'a', 'Shared');
    const canonical = process.platform === 'win32' ? resolve(root).toLowerCase() : resolve(root);
    const digest = createHash('sha256').update(canonical).digest('hex').slice(0, 20);
    const expected = join(HOME, 'projects', `${basename(canonical)}-${digest}`);
    assert.equal(projectDir(root), expected);
    assert.equal(projectDir(join(root, '.', 'child', '..')), expected);
    assert.notEqual(projectDir(join(ROOTS, 'b', 'Shared')), expected);
    assert.notEqual(projectDir(join(root, 'worktree')), expected);
    assert.ok(isAbsolute(expected));
    assert.equal(existsSync(expected), false, 'lookup does not create state');
    assert.equal(existsSync(root), false, 'lookup does not create source paths');
    if (process.platform === 'win32') {
        assert.equal(projectDir(root.toUpperCase().replaceAll('\\', '/') + '/'), expected);
    }
});

test('external init is idempotent and a private nested root is discoverable without catalog', () => {
    const parent = join(ROOTS, 'parent');
    const root = join(parent, 'corpus');
    const leaf = join(root, 'deep', 'leaf');
    mkdirSync(join(parent, '.git'), { recursive: true });
    mkdirSync(leaf, { recursive: true });
    const first = cli(root, '--no-catalog');
    const second = cli(root, '--no-catalog');
    assert.equal(first.indexDb, indexDbPath(root));
    assert.equal(first.created, true);
    assert.equal(second.created, false);
    assert.equal(first.catalogRegistered, false);
    assert.equal(listProjects().some((p) => p.root_path === root), false);
    assert.equal(findProjectRoot(leaf), root);
    assert.equal(recordProfile(leaf, { tool: 'uninitialized-probe' }), true);
    assert.equal(findProjectRoot(leaf), root, 'profile-only state is not a root marker');
    assert.equal(existsSync(join(root, '.codeintel')), false);
    assert.equal(existsSync(join(leaf, '.codeintel')), false);
    assert.equal(loadConfig(root).embedDim, 32);
});

test('existing empty and config-only inline storage keeps priority without mixing locations', () => {
    const root = join(ROOTS, 'legacy');
    mkdirSync(root, { recursive: true });
    const external = projectDir(root);
    assert.equal(recordProfile(root, { tool: 'before-inline' }), true);
    const legacy = join(root, '.codeintel');
    mkdirSync(legacy);
    assert.equal(projectDir(root), legacy, 'empty legacy directory remains authoritative');
    writeFileSync(projectConfigPath(root), JSON.stringify({ embedder: 'hash', embedDim: 64 }));
    const initialized = cli(root);
    assert.equal(initialized.indexDb, join(legacy, 'index.db'));
    assert.equal(loadConfig(root).embedDim, 64);
    assert.equal(recordProfile(root, { tool: 'after-inline' }), true);
    assert.equal(profileSummary(root, { tool: 'after-inline' }).events, 1);
    assert.match(readFileSync(join(external, 'profile.jsonl'), 'utf8'), /before-inline/);
    assert.doesNotMatch(readFileSync(profilePath(root), 'utf8'), /before-inline/);
});

test('an explicitly moved legacy index retains config, data, profile, jobs and catalog identity', () => {
    const root = join(ROOTS, 'migrated');
    mkdirSync(root);
    const external = projectDir(root);
    const legacy = join(root, '.codeintel');
    mkdirSync(legacy);
    const first = cli(root);
    const config = readFileSync(projectConfigPath(root));
    const db = openIndexDb(root, { embedDim: 32 });
    db.prepare('INSERT INTO meta(key,value) VALUES(?,?)').run('storage_fixture', 'retained');
    db.close();
    recordProfile(root, { tool: 'before-move' });
    const profile = readFileSync(profilePath(root));
    const profileEvents = profileSummary(root).events;
    mkdirSync(join(legacy, 'jobs'));
    writeFileSync(join(legacy, 'jobs', 'retained.json'), JSON.stringify({
        jobId: 'retained-storage-job', type: 'build', status: 'done', startedAt: Date.now(), payload: {}, result: { ok: true },
    }));
    cpSync(legacy, external, { recursive: true });
    rmSync(legacy, { recursive: true });
    const moved = cli(root);
    assert.equal(moved.created, false);
    assert.equal(moved.indexDb, join(external, 'index.db'));
    assert.equal(moved.projectId, first.projectId);
    assert.deepEqual(readFileSync(projectConfigPath(root)), config);
    assert.ok(readFileSync(profilePath(root)).subarray(0, profile.length).equals(profile));
    const restored = openIndexDb(root, { embedDim: 32 });
    assert.equal(restored.prepare("SELECT value FROM meta WHERE key='storage_fixture'").get().value, 'retained');
    assert.equal(restored.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    restored.close();
    assert.equal(listStoredJobs(root).find((job) => job.jobId === 'retained-storage-job').status, 'done');
    const catalog = listProjects().find((p) => p.project_id === first.projectId);
    assert.equal(catalog.root_path, root);
    assert.equal(catalog.index_db, moved.indexDb);
    recordProfile(root, { tool: 'after-move' });
    assert.equal(profileSummary(root).events, profileEvents + 2, 'new init and post-move event append to the preserved profile');
    assert.equal(existsSync(legacy), false);
});

test.after(() => {
    rmSync(ROOTS, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    rmSync(HOME, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
