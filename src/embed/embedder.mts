import type { CodeIntelConfig } from '../core/config.mjs';
// Абстракция эмбеддера: выбор провайдера по конфигу + детект доступности.
// local — профиль EmbeddingGemma для новых проектов; nomic — Ollama; hash — детерминированный offline-провайдер;
// при недоступности сконфигурированного провайдера возвращаем null → слой поиска деградирует на BM25 (§10.3).
import { createHash } from 'node:crypto';
import { ollamaEmbedder } from './ollama.mjs';
import { localEmbedder } from './local.mjs';
import { log } from '../core/log.mjs';

const QUERY_CACHE_MAX = 256;
const queryCache = new Map();
const queryInFlight = new Map();
const availabilityCache = new Map();
const AVAILABILITY_OK_TTL_MS = 10_000;
const AVAILABILITY_FAIL_TTL_MS = 1_000;

// Синхронный контракт версии document vectors для read-only consumers. Во время lazy rebuild
// они должны видеть только активную модель, а не смешивать старое и новое embedding-пространство.
export function activeEmbedderVersion(cfg: CodeIntelConfig) {
    return cfg.embedder === 'hash' ? `hash:${cfg.embedDim}` : cfg.embedderVersion;
}

function queryCacheKey(provider, text) {
    return `${provider.cacheKey || `${provider.name}:${provider.version}:${provider.dim}`}\u0000${text}`;
}

function cacheQueryVector(key, vector) {
    if (queryCache.has(key)) queryCache.delete(key);
    queryCache.set(key, vector);
    while (queryCache.size > QUERY_CACHE_MAX) queryCache.delete(queryCache.keys().next().value);
}

function cachedQueryEmbedder(provider) {
    return {
        ...provider,
        async embed(texts, kind = 'document', { signal }: { signal?: AbortSignal } = {}) {
            // Индексные батчи сохраняют исходное пакетное поведение. Агентские search-вызовы
            // отправляют один query: именно их кешируем и объединяем single-flight.
            if (kind !== 'query' || texts.length !== 1 || signal) return provider.embed(texts, kind, { signal });
            const key = queryCacheKey(provider, texts[0]);
            const cached = queryCache.get(key);
            if (cached) {
                queryCache.delete(key);
                queryCache.set(key, cached);
                return [cached.slice()];
            }
            let pending = queryInFlight.get(key);
            if (!pending) {
                pending = provider.embed(texts, kind).then(([vector]) => {
                    if (vector) cacheQueryVector(key, vector);
                    return vector;
                });
                queryInFlight.set(key, pending);
                pending.finally(() => queryInFlight.delete(key)).catch(() => {});
            }
            const vector = await pending;
            return vector ? [vector.slice()] : [];
        },
    };
}

async function providerAvailable(provider) {
    const key = provider.cacheKey || `${provider.name}:${provider.version}:${provider.dim}`;
    const now = Date.now();
    const cached = availabilityCache.get(key);
    if (cached?.pending) return cached.pending;
    if (cached && cached.expiresAt > now) return cached.value;
    const pending = Promise.resolve()
        .then(() => provider.available())
        .then((value) => {
            const available = Boolean(value);
            availabilityCache.set(key, {
                value: available,
                expiresAt: Date.now() + (available ? AVAILABILITY_OK_TTL_MS : AVAILABILITY_FAIL_TTL_MS),
            });
            return available;
        })
        .catch(() => {
            availabilityCache.set(key, { value: false, expiresAt: Date.now() + AVAILABILITY_FAIL_TTL_MS });
            return false;
        });
    availabilityCache.set(key, { pending, value: false, expiresAt: 0 });
    return pending;
}

// Feature-hashing эмбеддер: токены → бакеты со знаком → L2-нормализация. Детерминирован, без сети.
// Не претендует на качество nomic; даёт лексический сигнал и полностью проходит конвейер vec→KNN→RRF.
function hashEmbedder(cfg: CodeIntelConfig) {
    const dim = cfg.embedDim;
    const tokenize = (s) =>
        s
            .replace(/([a-z0-9])([A-Z])/g, '$1 $2') // разбиение camelCase
            .split(/[^A-Za-z0-9_]+/)
            .filter((t) => t.length > 1)
            .map((t) => t.toLowerCase());
    const bucket = (tok, salt) => {
        const h = createHash('md5').update(salt + tok).digest();
        return ((h[0] << 24) | (h[1] << 16) | (h[2] << 8) | h[3]) >>> 0;
    };
    return {
        name: 'hash',
        dim,
        version: `hash:${dim}`,
        async available() {
            return true;
        },
        async embed(texts, _kind = 'document', { signal }: { signal?: AbortSignal } = {}) {
            return texts.map((text) => {
                signal?.throwIfAborted();
                const v = new Float32Array(dim);
                for (const tok of tokenize(text)) {
                    const idx = bucket(tok, 'i') % dim;
                    const sign = bucket(tok, 's') % 2 ? 1 : -1;
                    v[idx] += sign;
                }
                let norm = 0;
                for (let i = 0; i < dim; i++) norm += v[i] * v[i];
                norm = Math.sqrt(norm) || 1;
                for (let i = 0; i < dim; i++) v[i] /= norm;
                return v;
            });
        },
    };
}

// Вернуть провайдер по конфигу или null, если недоступен (тогда — BM25-режим).
export async function getEmbedder(cfg: CodeIntelConfig, { signal }: { signal?: AbortSignal } = {}) {
    const kind = cfg.embedder || 'nomic';
    let provider;
    if (kind === 'hash') provider = hashEmbedder(cfg);
    else if (kind === 'local') provider = localEmbedder(cfg);
    else if (kind === 'nomic') provider = ollamaEmbedder(cfg);
    else if (kind === 'voyage') {
        log.warn('voyage-эмбеддер требует ключ API; не дефолт — деградация на BM25, если не настроен');
        return null; // API-провайдер вне дефолта (§10.3); полноценная реализация — пост-MVP
    } else {
        log.warn('неизвестный embedder:', kind, '→ деградация на BM25');
        return null;
    }
    signal?.throwIfAborted();
    const available = await (signal ? provider.available({ signal }) : providerAvailable(provider));
    signal?.throwIfAborted();
    if (!available) {
        log.info(`эмбеддер ${kind} недоступен → режим BM25-only (§10.3)`);
        return null;
    }
    return cachedQueryEmbedder(provider);
}
