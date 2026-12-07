import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ollamaEmbedder } from '../src/embed/ollama.mjs';

const CFG = {
    ollamaUrl: 'http://127.0.0.1:11434',
    ollamaModel: 'qwen3-embedding:0.6b',
    embedDim: 1024,
    embedderVersion: 'qwen3-embedding-0.6b:1024',
};

test('проверка доступности Ollama запрашивает настроенную модель', async (t) => {
    const originalFetch = globalThis.fetch;
    t.after(() => {
        globalThis.fetch = originalFetch;
    });
    const requests = [];
    globalThis.fetch = async (url, options) => {
        requests.push({ url: String(url), method: options.method, body: JSON.parse(options.body) });
        return { ok: requests.length === 1 };
    };

    assert.equal(await ollamaEmbedder(CFG).available(), true);
    assert.equal(await ollamaEmbedder(CFG).available(), false);
    const expected = { url: `${CFG.ollamaUrl}/api/show`, method: 'POST', body: { model: CFG.ollamaModel } };
    assert.deepEqual(requests, [expected, expected]);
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
