import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fork, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openIndexDb } from '../src/core/db.mjs';
import { loadConfig } from '../src/core/config.mjs';
import { runnerVersion, checkStatusL0 } from '../src/checks/policy.mjs';
import { putResult } from '../src/checks/cache.mjs';
import { localEmbedder } from '../src/embed/local.mjs';
import { localDefaults, localProfile } from '../src/embed/local.mjs';
import { stopSetupChild } from '../src/embed/setup.mjs';

const dir = mkdtempSync(join(tmpdir(), 'ci-ts-p2-'));
process.env.CODEINTEL_HOME = join(dir, 'operator');
test.after(() => rmSync(dir, { recursive: true, force: true }));

test('L0 distinguishes expired successful checks and gives fresh errors precedence', () => {
    const root = mkdtempSync(join(dir, 'project-'));
    writeFileSync(join(root, 'a.mjs'), 'export const a=1;');
    const cfg = loadConfig(root);
    const db = openIndexDb(root, { create: true });
    const put = (checkType, diagnostics) => putResult(db, root, { target:'a.mjs', checkType,
        runnerVersion:runnerVersion(root, checkType, 'a.mjs'), diagnostics, ttlMs:60_000 });
    try {
        put('prettier', []);
        assert.equal(checkStatusL0(root, cfg, 'a.mjs', db).status, 'ok');
        db.exec("UPDATE check_cache SET computed_at=0 WHERE check_type='prettier'");
        assert.equal(checkStatusL0(root, cfg, 'a.mjs', db).status, 'stale');
        put('eslint', [{severity:1, message:'fixture'}]);
        assert.equal(checkStatusL0(root, cfg, 'a.mjs', db).status, 'error');
    } finally { db.close(); }
});

test('local embeddings reject Float32 overflow after JSON decoding', async t => {
    const profile = localProfile(localDefaults);
    const response = { key: profile.key, embeddings: [Array(profile.dim).fill(1e100)] };
    t.mock.method(globalThis, 'fetch', async () => Response.json(response));
    await assert.rejects(localEmbedder({ localEmbedding:localDefaults }).embed(['fixture']), /Float32/);
});

test('setup asks a detached child to clean up and escalates only when necessary', async () => {
    const script = join(dir, 'child.cjs');
    writeFileSync(script, "process.on('message', msg => {if(msg.type==='codeintel-stop' && process.argv[2]==='graceful') process.exit(0)}); process.send('ready')");
    for (const mode of ['graceful','unresponsive']) {
        const child = fork(script, [mode], { detached: true, silent: true });
        const closed = once(child, 'close');
        try {
            await once(child, 'message');
            await stopSetupChild(child, closed, mode === 'graceful' ? 2000 : 80);
            assert.equal(child.exitCode === 0, mode === 'graceful');
        } finally { if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL'); await closed; }
    }
});

test('pack guard rejects an orphan declaration or ESM output', () => {
    const root = mkdtempSync(join(dir, 'pack-'));
    for (const name of ['src','bin','scripts']) mkdirSync(join(root,name));
    const check = join(root,'scripts/check-package-outputs.mjs');
    copyFileSync(new URL('../scripts/check-package-outputs.mjs', import.meta.url), check);
    writeFileSync(join(root,'src/ok.mts'), '');
    writeFileSync(join(root,'src/ok.mjs'), '');
    assert.equal(spawnSync(process.execPath,[check]).status, 0);
    for (const ext of ['mjs','d.mts']) {
        const orphan = join(root,'src','old.'+ext);
        writeFileSync(orphan, '');
        assert.notEqual(spawnSync(process.execPath,[check]).status, 0);
        rmSync(orphan);
    }
});
