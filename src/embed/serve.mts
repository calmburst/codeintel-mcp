import type { CodeIntelConfig } from '../core/config.mjs';
import { spawn } from 'node:child_process';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { managedAssets } from './assets.mjs';
import { unpackManagedRuntime } from './setup.mjs';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { CodeIntelError, ErrorCode } from '../core/log.mjs';
import { localProfile } from './local.mjs';
import { globalDir } from '../core/paths.mjs';
import { serviceToken } from '../core/serviceAuth.mjs';
import { getTrustedSearchPath, trustedExecutable } from '../core/executables.mjs';

export async function serveLocalEmbeddings(root: string, cfg: CodeIntelConfig, { managedRuntime = false }: { managedRuntime?: boolean } = {}) {
    if (cfg.embedder !== 'local') throw new CodeIntelError(ErrorCode.BAD_ARGS, 'embed_serve requires embedder="local"');
    const options = localProfile(cfg.localEmbedding);
    const assets = managedAssets();
    const model = resolve(root, options.modelPath);
    const managedModel = model === assets.model || (existsSync(model) && existsSync(assets.model)
        && realpathSync.native(model) === realpathSync.native(assets.model));
    const useArchive = options.device === 'cpu' && options.llamaServer === 'llama-server'
        && (managedRuntime || managedModel || (assets.archive && existsSync(join(assets.cache, assets.archive))));
    if (useArchive && (!assets.archive || !existsSync(join(assets.cache, assets.archive)))) {
        throw new Error('Отсутствует проверенный CPU runtime. Выполните codeintel embed_setup.');
    }
    const stopping = new AbortController();
    const onMessage = (message: { type?: string }) => {
        if (message?.type === 'codeintel-stop') stopping.abort();
    };
    if (process.connected) process.on('message', onMessage);
    let managed;
    try {
        managed = useArchive ? await unpackManagedRuntime(root, assets) : null;
        if (stopping.signal.aborted) return;
        if (managed) options.llamaServer = managed.server;
        return await runService(root, cfg, options, stopping.signal);
    } finally {
        process.removeListener('message', onMessage);
        if (process.connected) process.disconnect();
        managed?.close();
    }
}

async function runService(root: string, cfg: CodeIntelConfig, options, signal: AbortSignal) {
    for (const field of ['modelPath', 'python', options.device === 'cpu' ? 'llamaServer' : 'worker']) {
        if (typeof options[field] !== 'string' || !options[field].trim()) {
            throw new CodeIntelError(ErrorCode.BAD_ARGS, `localEmbedding.${field} is required by embed_serve`);
        }
    }
    options.modelPath = resolve(root, options.modelPath);
    const trust = cfg.runtimeTrust;
    if (trust && options.url !== new URL(trust.localUrl).origin) {
        throw new CodeIntelError(ErrorCode.BAD_ARGS, 'адрес запуска embed_serve должен быть настроен пользователем');
    }
    const base = trust?.trustedProject === false ? globalDir() : root;
    const excludedRoot = trust?.trustedProject === false ? root : undefined;
    if (options.backendDir) {
        const physical = realpathSync.native(resolve(base, options.backendDir));
        const rel = relative(realpathSync.native(root), physical);
        if (!statSync(physical).isDirectory() || (excludedRoot && !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep))) {
            throw new CodeIntelError(ErrorCode.BAD_ARGS, 'небезопасный каталог библиотек эмбеддера');
        }
        options.backendDir = physical;
    }
    options.python = trustedExecutable(options.python, { base, excludedRoot });
    const backend = options.device === 'cuda' ? 'worker' : 'llamaServer';
    options[backend] = trustedExecutable(options[backend], { base, excludedRoot });
    options.credential = serviceToken('embedding', { create: true });
    const script = fileURLToPath(new URL('../../tools/local-embedding/serve.py', import.meta.url));
    const env = Object.fromEntries(Object.entries(process.env)
        .filter(([key]) => key.toUpperCase() !== 'PATH' && !/^CODEINTEL_(GATEWAY|EMBEDDING|CLIENT_.*)_TOKEN$/i.test(key)));
    env.PATH = getTrustedSearchPath(process.env.PATH ?? '', excludedRoot);
    const child = spawn(options.python, ['-B', '-u', script], {
        cwd: homedir(), stdio: ['pipe', 'inherit', 'inherit'], windowsHide: true,
        env,
    });
    const stop = () => child.stdin.end(); // EOF also stops the server if the launcher disappears.
    const stopped = new Promise<void>((ok, fail) => {
        child.once('error', fail);
        child.once('exit', (code, signal) => {
            if (code === 0) ok();
            else fail(new Error(`embedding service exited (${signal ?? code})`));
        });
    });
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    signal.addEventListener('abort', stop, { once: true });
    child.stdin.on('error', () => {}); // a startup error can close the control pipe before the first write
    try {
        child.stdin.write(JSON.stringify(options) + '\n');
        await stopped;
    } finally {
        process.removeListener('SIGINT', stop);
        process.removeListener('SIGTERM', stop);
        signal.removeEventListener('abort', stop);
        child.stdin.destroy();
    }
}
