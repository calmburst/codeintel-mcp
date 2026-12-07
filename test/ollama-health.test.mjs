import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ollamaEmbedder } from '../src/embed/ollama.mjs';

const CFG = {
    ollamaUrl: 'http://127.0.0.1:11434',
    ollamaModel: 'qwen3-embedding:0.6b',
    embedDim: 1024,
    embedderVersion: 'qwen3-embedding-0.6b:1024',
};

test('проверка доступности Ollama использует локальный version endpoint', async (t) => {
    const originalFetch = globalThis.fetch;
    let requestedUrl;
    t.after(() => {
        globalThis.fetch = originalFetch;
    });
    globalThis.fetch = async (url) => {
        requestedUrl = String(url);
        return { ok: true };
    };

    assert.equal(await ollamaEmbedder(CFG).available(), true);
    assert.equal(requestedUrl, `${CFG.ollamaUrl}/api/version`);
});

test('проверка доступности Ollama возвращает false при сетевой ошибке', async (t) => {
    const originalFetch = globalThis.fetch;
    t.after(() => {
        globalThis.fetch = originalFetch;
    });
    globalThis.fetch = async () => {
        throw new Error('connection refused');
    };

    assert.equal(await ollamaEmbedder(CFG).available(), false);
});
