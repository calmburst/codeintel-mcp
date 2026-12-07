import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/core/config.mjs';
import { localEmbedder, localProfile } from '../src/embed/local.mjs';
import { openIndexDb } from '../src/core/db.mjs';
import { upsertVector, vectorCount } from '../src/search/vector.mjs';
import { embedRebuild } from '../src/search/chunkPipeline.mjs';
import { serviceToken } from '../src/core/serviceAuth.mjs';

test('local profile binds vectors to the model and keeps CPU and CUDA indexes compatible', () => {
    const root = mkdtempSync(join(tmpdir(), 'ci-local-profile-'));
    try {
        const state = join(root, '.codeintel');
        mkdirSync(state);
        const write = settings => writeFileSync(join(state, 'config.json'), JSON.stringify(settings));
        write({ embedder: 'local', embedDim: 1024, localEmbedding: { device: 'cpu' } });
        const cpu = loadConfig(root);
        write({ embedder: 'local', localEmbedding: { device: 'cuda', gpuPercent: 50, maxGpuTemperatureC: 77 } });
        const gpu = loadConfig(root);
        assert.equal(cpu.embedDim, 768);
        assert.equal(cpu.embedderVersion, gpu.embedderVersion);
        assert.notEqual(localProfile(cpu.localEmbedding).key, localProfile(gpu.localEmbedding).key);
        write({ embedder: 'local', localEmbedding: { model: 'qwen3-embedding-0.6b' } });
        const qwen = loadConfig(root);
        assert.equal(qwen.embedDim, 1024);
        assert.notEqual(qwen.embedderVersion, cpu.embedderVersion);
        write({ embedder: 'nomic', ollamaModel: 'old', embedDim: 128, embedderVersion: 'old:128' });
        const previousHome = process.env.CODEINTEL_HOME;
        const operator = mkdtempSync(join(tmpdir(), 'ci-local-operator-'));
        try {
            process.env.CODEINTEL_HOME = operator;
            assert.throws(() => loadConfig(root), /trustedProjects/);
            writeFileSync(join(operator, 'config.json'), JSON.stringify({ trustedProjects: [root] }));
            assert.equal(loadConfig(root).embedderVersion, 'old:128');
        } finally {
            if (previousHome === undefined) delete process.env.CODEINTEL_HOME;
            else process.env.CODEINTEL_HOME = previousHome;
            rmSync(operator, { recursive: true, force: true });
        }
    } finally { rmSync(root, { recursive: true, force: true }); }
});

test('invalid resource limits and non-local endpoints fail instead of running uncapped', () => {
    for (const settings of [{ gpuPercent: 0 }, { gpuPercent: 101 }, { gpuPercent: 12.5 }, { gpuPercent: '50' },
        { maxGpuTemperatureC: 105 }, { contextTokens: 10 }, { device: 'auto' }, { model: 'unknown' },
        { maxTemprature: 65 }, { url: 'http://remote.invalid:11436' }, { url: 'https://127.0.0.1:99' }]) {
        assert.throws(() => localProfile(settings), { code: 'BAD_ARGS' });
    }
});

test('changing to an unavailable local profile preserves the previous vector table', async t => {
    const root = mkdtempSync(join(tmpdir(), 'ci-local-rebuild-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    mkdirSync(join(root, '.codeintel'));
    const old = openIndexDb(root, { create: true, embedDim: 8 });
    try { upsertVector(old, 1, new Float32Array(8).fill(1)); } finally { old.close(); }
    const service = createServer((_, res) => { res.writeHead(503); res.end(); });
    await new Promise(resolve => service.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => { service.closeAllConnections(); service.close(resolve); }));
    writeFileSync(join(root, '.codeintel', 'config.json'), JSON.stringify({
        embedder: 'local', localEmbedding: { url: 'http://127.0.0.1:' + service.address().port },
    }));
    const url = 'http://127.0.0.1:' + service.address().port;
    const cfg = { ...loadConfig(root), runtimeTrust: { localUrl: url } };
    cfg.localEmbedding = { ...cfg.localEmbedding, url };
    await assert.rejects(() => embedRebuild(root, cfg, { lease: false }), { code: 'EMBEDDER_UNAVAILABLE' });
    const after = openIndexDb(root, { embedDim: 8 });
    try {
        assert.equal(vectorCount(after), 1);
        const row = after.prepare('SELECT chunk_id,embedding FROM vec_chunks').get();
        assert.equal(row.chunk_id, 1);
        assert.deepEqual(Buffer.from(row.embedding), Buffer.from(new Float32Array(8).fill(1).buffer));
    } finally { after.close(); }
});

test('local transport verifies the serving profile at probe and embed time and preserves batch order', async t => {
    let profile, responseKey, embeddings;
    const calls = [];
    const service = createServer(async (req, res) => {
        res.setHeader('content-type', 'application/json');
        if (req.url === '/health') {
            res.end(JSON.stringify({ ready: true, key: responseKey, dim: profile.dim,
                space: profile.space, device: profile.device, model: profile.model }));
            return;
        }
        let body = '';
        for await (const chunk of req) body += chunk;
        calls.push(JSON.parse(body));
        res.end(JSON.stringify({ key: responseKey, embeddings }));
    });
    await new Promise(resolve => service.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => { service.closeAllConnections(); service.close(resolve); }));
    const localEmbedding = { url: 'http://127.0.0.1:' + service.address().port };
    profile = localProfile(localEmbedding);
    const provider = localEmbedder({ localEmbedding });
    responseKey = 'different-daemon';
    assert.equal(await provider.available(), false);
    responseKey = profile.key;
    assert.equal(await provider.available(), true);
    embeddings = [0, 1].map(n => Array.from({ length: profile.dim }, (_, j) => Number(n === j)));
    const vectors = await provider.embed(['first', 'second'], 'document');
    assert.deepEqual(calls[0], { key: profile.key, kind: 'document', texts: ['first', 'second'] });
    assert.deepEqual(vectors.map(row => [row.length, row[0]]), [[768, 1], [768, 0]]);
    responseKey = 'restarted';
    await assert.rejects(() => provider.embed(['query'], 'query'), /different profile/);
    assert.equal(calls[1].kind, 'query');
    responseKey = profile.key;
    embeddings = [[]];
    await assert.rejects(() => provider.embed(['one']), /invalid vector/);
    // A server that only echoes the requested CUDA profile has not proven its SM allocation.
    const cuda = { ...localEmbedding, device: 'cuda' };
    profile = localProfile(cuda);
    responseKey = profile.key;
    assert.equal(await localEmbedder({ localEmbedding: cuda }).available(), false);
});

test('a provider made before embed_serve picks up the credential on the next health call', async t => {
    const home = mkdtempSync(join(tmpdir(), 'ci-local-token-'));
    const previousHome = process.env.CODEINTEL_HOME;
    const previousToken = process.env.CODEINTEL_EMBEDDING_TOKEN;
    const load = globalThis.fetch;
    process.env.CODEINTEL_HOME = home;
    delete process.env.CODEINTEL_EMBEDDING_TOKEN;
    t.after(() => {
        globalThis.fetch = load;
        if (previousHome === undefined) delete process.env.CODEINTEL_HOME;
        else process.env.CODEINTEL_HOME = previousHome;
        if (previousToken !== undefined) process.env.CODEINTEL_EMBEDDING_TOKEN = previousToken;
        rmSync(home, { recursive: true, force: true });
    });
    const localEmbedding = { device: 'cpu' };
    const profile = localProfile(localEmbedding);
    const provider = localEmbedder({ localEmbedding });
    globalThis.fetch = async (_url, { headers }) => headers.Authorization
        ? Response.json({ ready: true, key: profile.key, dim: profile.dim, space: profile.space, device: profile.device, model: profile.model })
        : new Response(null, { status: 401 });
    assert.equal(await provider.available(), false);
    serviceToken('embedding', { create: true });
    assert.equal(await provider.available(), true);
});
