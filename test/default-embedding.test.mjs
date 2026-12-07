import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/core/config.mjs';
import { managedAssets } from '../src/embed/assets.mjs';
import { openIndexDb } from '../src/core/db.mjs';

test('new projects use Gemma while an implicit older index retains Ollama', t => {
    const dir = mkdtempSync(join(tmpdir(), 'ci-profile-'));
    const previous = process.env.CODEINTEL_HOME;
    process.env.CODEINTEL_HOME = join(dir, 'operator');
    t.after(() => {
        if (previous === undefined) delete process.env.CODEINTEL_HOME;
        else process.env.CODEINTEL_HOME = previous;
        rmSync(dir, { recursive: true, force: true });
    });
    const root = join(dir, 'project');
    mkdirSync(join(root, '.codeintel'), { recursive: true });
    const fresh = loadConfig(root);
    assert.equal(fresh.embedder, 'local');
    assert.equal(fresh.embedDim, 768);
    assert.equal(fresh.localEmbedding.modelPath, managedAssets().model);
    const second = join(dir, 'new');
    mkdirSync(second);
    openIndexDb(second, { create: true, embedDim: 768 }).close();
    assert.equal(loadConfig(second).embedder, 'local');
    const old = openIndexDb(root, { create: true, embedDim: 1024 });
    old.exec("DELETE FROM meta WHERE key='initial_embedder'");
    old.close();
    assert.equal(loadConfig(root).embedder, 'nomic');
    assert.equal(loadConfig(root).embedDim, 1024);
    writeFileSync(join(root, '.codeintel/config.json'), JSON.stringify({ embedder: 'hash' }));
    assert.equal(loadConfig(root).embedDim, 1024);
    writeFileSync(join(root, '.codeintel/config.json'), JSON.stringify({ embedder: 'hash', embedDim: 16 }));
    assert.equal(loadConfig(root).embedDim, 16);
});

test('CPU archives match the requested platform and architecture', () => {
    for (const [platform, os] of [['darwin', 'macos'], ['linux', 'ubuntu'], ['win32', 'win-cpu']]) {
        for (const arch of ['x64', 'arm64']) {
            const assets = managedAssets(platform, arch);
            assert.ok(assets.archive.includes(os + '-' + arch));
            assert.match(assets.digest, /^[0-9a-f]{64}$/);
        }
    }
    assert.equal(managedAssets('freebsd', 'x64').archive, undefined);
});
