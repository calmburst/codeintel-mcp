import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { canonicalRoot } from './policy.mjs';
import { releaseResource, tryAcquireResource } from './store.mjs';

const WAIT_MS = Math.max(10, Number(process.env.CODEINTEL_RESOURCE_WAIT_MS || 50));
const TIMEOUT_MS = Math.max(1_000, Number(process.env.CODEINTEL_RESOURCE_TIMEOUT_MS || 15 * 60 * 1000));

function sleepSync(ms) {
    const buffer = new SharedArrayBuffer(4);
    Atomics.wait(new Int32Array(buffer), 0, 0, ms);
}

function ordered(resources) {
    const rank = (name) => name.startsWith('root-write:') ? 0 : name === 'ollama-background' ? 1 : 2;
    return [...new Set<string>(resources)].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
}

export function rootWriteResource(root: string) {
    return `root-write:${canonicalRoot(root).rootKey}`;
}

export async function withResources(resources, fn, { timeoutMs = TIMEOUT_MS, signal }: { timeoutMs?: number; signal?: AbortSignal } = {}) {
    const owner = `${process.pid}:${randomUUID()}`;
    const acquired = [];
    const started = Date.now();
    try {
        for (const resource of ordered(resources)) {
            signal?.throwIfAborted();
            while (!tryAcquireResource(resource, owner)) {
                if (Date.now() - started > timeoutMs) throw new Error(`coordinator resource timeout: ${resource}`);
                await delay(WAIT_MS, undefined, { signal });
                signal?.throwIfAborted();
            }
            acquired.push(resource);
        }
        return await fn();
    } finally {
        for (const resource of acquired.reverse()) releaseResource(resource, owner);
    }
}

export function withResourcesSync(resources, fn, { timeoutMs = TIMEOUT_MS }: { timeoutMs?: number } = {}) {
    const owner = `${process.pid}:${randomUUID()}`;
    const acquired = [];
    const started = Date.now();
    try {
        for (const resource of ordered(resources)) {
            while (!tryAcquireResource(resource, owner)) {
                if (Date.now() - started > timeoutMs) throw new Error(`coordinator resource timeout: ${resource}`);
                sleepSync(WAIT_MS);
            }
            acquired.push(resource);
        }
        return fn();
    } finally {
        for (const resource of acquired.reverse()) releaseResource(resource, owner);
    }
}
