import type { CodeIntelConfig } from '../core/config.mjs';
import { availableParallelism } from 'node:os';
import { hashParts } from '../core/hash.mjs';
import { CodeIntelError, ErrorCode } from '../core/log.mjs';
import { serviceToken } from '../core/serviceAuth.mjs';

// Model IDs describe the tokenizer, pooling, role prompts and a specific set of weights.
// Execution settings can change without invalidating the document vectors.
const profiles = new Map([
    ['embeddinggemma-2', {
        sha256: '2188ac1deca4b77dffefd603c2776a9d76d9d74ec01841392982ebb840b09135',
        dim: 768, pooling: 'mean',
        queryPrefix: 'task: code retrieval | query: ', documentPrefix: 'title: none | text: ',
    }],
    ['qwen3-embedding-0.6b', {
        sha256: '06507c7b42688469c4e7298b0a1e16deff06caf291cf0a5b278c308249c3e439',
        dim: 1024, pooling: 'last', queryPrefix: '', documentPrefix: '',
    }],
]);

export const localDefaults = {
    model: 'embeddinggemma-2',
    modelPath: '',
    url: 'http://127.0.0.1:11436',
    device: 'cpu',
    gpuPercent: 50,
    maxGpuTemperatureC: 77,
    contextTokens: 4096,
    threads: Math.min(6, availableParallelism()),
    python: process.platform === 'win32' ? 'python' : 'python3',
    llamaServer: 'llama-server',
    worker: 'codeintel-embedding-worker',
    backendDir: '',
};

function invalid(message) {
    throw new CodeIntelError(ErrorCode.BAD_ARGS, 'localEmbedding: ' + message);
}

function integer(value, name, min, max) {
    if (!Number.isInteger(value) || value < min || value > max) invalid(`${name} must be an integer in [${min}, ${max}]`);
}

export function localProfile(settings: Partial<typeof localDefaults>) {
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) invalid('expected an object');
    for (const key of Object.keys(settings)) if (!Object.hasOwn(localDefaults, key)) invalid(`unknown option ${key}`);
    const options = { ...localDefaults, ...settings };
    const model = profiles.get(options.model);
    if (!model) invalid(`unknown model ${options.model}`);
    if (!['cpu', 'cuda'].includes(options.device)) invalid('device must be cpu or cuda');
    for (const field of ['modelPath', 'python', 'llamaServer', 'worker', 'backendDir']) {
        if (typeof options[field] !== 'string') invalid(`${field} must be a string`);
    }
    integer(options.threads, 'threads', 1, 256);
    integer(options.contextTokens, 'contextTokens', 128, options.model === 'embeddinggemma-2' ? 8192 : 32768);
    integer(options.gpuPercent, 'gpuPercent', 1, 100);
    integer(options.maxGpuTemperatureC, 'maxGpuTemperatureC', 45, 90);
    let url;
    try { url = new URL(options.url); } catch { invalid('invalid url'); }
    if (url.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(url.hostname) || !url.port || url.port === '0'
        || url.username || url.password || url.search || url.hash || url.pathname !== '/') {
        invalid('url must be an HTTP loopback origin with an explicit port');
    }
    const space = 'local:' + options.model + ':' + hashParts([model.sha256, model.dim, model.pooling,
        model.documentPrefix, model.queryPrefix, options.contextTokens]).slice(0, 24);
    const gpuSettings = options.device === 'cuda' ? [options.gpuPercent, options.maxGpuTemperatureC] : [];
    const key = hashParts(['embed-service-v1', space, options.device, options.threads, ...gpuSettings]);
    return { ...options, ...model, url: url.origin, space, key };
}

async function errorPreview(body: ReadableStream<Uint8Array> | null): Promise<string> {
    if (!body) return '';
    const reader = body.getReader();
    const prefix = new Uint8Array(500);
    let used = 0;
    const cancel = () => { void reader.cancel().catch(() => {}); };
    const timer = setTimeout(cancel, 250);
    try {
        while (used < prefix.length) {
            const { done, value } = await reader.read();
            if (done) break;
            const part = value.subarray(0, prefix.length - used);
            prefix.set(part, used);
            used += part.length;
        }
    } catch { /* The HTTP status still identifies the failure. */ }
    finally { clearTimeout(timer); cancel(); reader.releaseLock(); }
    return new TextDecoder().decode(prefix.subarray(0, used));
}

export function localEmbedder(cfg: CodeIntelConfig) {
    const p = localProfile(cfg.localEmbedding);
    const allowed = p.url === new URL(cfg.runtimeTrust?.localUrl ?? localDefaults.url).origin;
    const requestHeaders = () => {
        const token = allowed ? serviceToken('embedding') : null;
        return token ? { Authorization: `Bearer ${token}` } : {};
    };
    return {
        name: 'local', dim: p.dim, version: p.space, cacheKey: `local:${p.url}:${p.key}`,
        async available({ signal }: { signal?: AbortSignal } = {}) {
            try {
                const timeout = AbortSignal.timeout(3000);
                const r = await fetch(p.url + '/health', { headers: requestHeaders(), signal: signal ? AbortSignal.any([signal, timeout]) : timeout, redirect: 'error' });
                if (!r.ok) return false;
                const health = await r.json();
                if (health.ready !== true || health.key !== p.key || health.dim !== p.dim
                    || health.space !== p.space || health.device !== p.device || health.model !== p.model) return false;
                if (p.device === 'cpu') return true;
                return health.gpuPercent === p.gpuPercent && health.maxGpuTemperatureC === p.maxGpuTemperatureC
                    && Number.isInteger(health.assignedSM) && Number.isInteger(health.totalSM)
                    && health.assignedSM > 0 && health.assignedSM * 100 <= health.totalSM * p.gpuPercent
                    && health.verifiedStreams > 0 && health.verifiedLaunches > 0;
            } catch { return false; }
        },
        async embed(texts, kind = 'document', { signal }: { signal?: AbortSignal } = {}) {
            if (!texts.length) return [];
            const timeout = AbortSignal.timeout(300_000);
            const r = await fetch(p.url + '/embed', {
                method: 'POST', headers: { ...requestHeaders(), 'content-type': 'application/json' }, redirect: 'error',
                body: JSON.stringify({ key: p.key, kind: kind === 'query' ? 'query' : 'document', texts }),
                signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
            });
            if (!r.ok) throw new Error(`local embed ${r.status}: ${await errorPreview(r.body)}`);
            const data = await r.json();
            if (data.key !== p.key || !Array.isArray(data.embeddings) || data.embeddings.length !== texts.length) {
                throw new Error('local embed returned a different profile or batch size');
            }
            return data.embeddings.map(v => {
                if (!Array.isArray(v) || v.length !== p.dim || !v.every(Number.isFinite)) {
                    throw new Error('local embed returned an invalid vector');
                }
                const vector = Float32Array.from(v);
                if (!vector.every(Number.isFinite)) throw new Error('local embedding exceeds Float32 range');
                return vector;
            });
        },
    };
}
