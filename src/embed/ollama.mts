import type { CodeIntelConfig } from '../core/config.mjs';
// Клиент Ollama для профилей с ключом провайдера nomic.
// Официальный GGUF nomic-ai/nomic-embed-code-GGUF (R1/R2) — модель указывается в конфиге (cfg.ollamaModel).
import { CodeIntelError, ErrorCode } from '../core/log.mjs';

export function ollamaEmbedder(cfg: CodeIntelConfig) {
    const base = cfg.ollamaUrl;
    const model = cfg.ollamaModel;
    // nomic-модели требуют task-префиксы для асимметричного поиска (search_document/search_query).
    // jina-code-embeddings требует свои instruction-префиксы (nl2code для NL-запроса, passage для кода);
    // без них качество просядет. kind='query' = NL-намерение (nl2code), 'document'/'window'/code-черновик = passage.
    // Для прочих (bge-m3, qwen3 и т.п.) префиксы не нужны.
    const isNomic = /nomic/i.test(model);
    const isJina = /jina/i.test(model);
    const prefix = (kind) => {
        if (isJina) return kind === 'query' ? 'Find the most relevant code snippet given the following query:\n' : 'Candidate code snippet:\n';
        if (isNomic) return kind === 'query' ? 'search_query: ' : 'search_document: ';
        return '';
    };
    return {
        name: 'nomic',
        dim: cfg.embedDim,
        version: cfg.embedderVersion,
        cacheKey: `ollama:${base}:${model}:${cfg.embedderVersion}:${cfg.embedDim}`,
        async available({ signal }: { signal?: AbortSignal } = {}) {
            try {
                // Query this model directly; listing tags can depend on remote metadata.
                const timeout = AbortSignal.timeout(5000);
                const r = await fetch(`${base}/api/show`, { method: 'POST', headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({ model }), signal: signal ? AbortSignal.any([signal, timeout]) : timeout, redirect: 'error' });
                await r.body?.cancel();
                return r.ok;
            } catch {
                return false;
            }
        },
        async embed(texts, kind = 'document', { signal }: { signal?: AbortSignal } = {}) {
            const p = prefix(kind);
            const input = p ? texts.map((t) => p + t) : texts;
            // Ollama /api/embed принимает батч input[]; возвращает embeddings[][].
            const timeout = AbortSignal.timeout(120000);
            const r = await fetch(`${base}/api/embed`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ model, input }),
                signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
                redirect: 'error',
            });
            if (!r.ok) {
                const reader = r.body?.getReader();
                let message = '';
                if (reader) {
                    try {
                        const decoder = new TextDecoder();
                        let remaining = 1000;
                        while (remaining > 0) {
                            const { value, done } = await reader.read();
                            if (done) break;
                            const chunk = value.subarray(0, remaining);
                            message += decoder.decode(chunk, { stream: true });
                            remaining -= chunk.length;
                        }
                        message += decoder.decode();
                    } finally { await reader.cancel(); }
                }
                const code = [400, 413].includes(r.status) && /input length exceeds maximum context length/i.test(message)
                    ? ErrorCode.EMBED_INPUT : ErrorCode.EMBEDDER_UNAVAILABLE;
                throw new CodeIntelError(code, `ollama ${r.status}: ${message}`);
            }
            const j = await r.json();
            if (!Array.isArray(j?.embeddings) || j.embeddings.length !== texts.length
                || !j.embeddings.every(vector => Array.isArray(vector) && vector.length === cfg.embedDim && vector.every(Number.isFinite))) {
                throw new CodeIntelError(ErrorCode.EMBEDDER_UNAVAILABLE, 'ollama вернула некорректные данные эмбеддинга');
            }
            const vectors = j.embeddings.map(vector => Float32Array.from(vector));
            if (!vectors.every(vector => vector.every(Number.isFinite))) {
                throw new CodeIntelError(ErrorCode.EMBEDDER_UNAVAILABLE, 'эмбеддинг ollama выходит за диапазон Float32');
            }
            return vectors;
        },
    };
}
