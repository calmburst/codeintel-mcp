import type { CodeIntelConfig } from '../core/config.mjs';
import { spawn, execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, copyFileSync, createReadStream, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { trustedExecutable } from '../core/executables.mjs';
import { globalDir } from '../core/paths.mjs';
import { build, managedAssets, modelUrl } from './assets.mjs';
import { localDefaults, localEmbedder, localProfile } from './local.mjs';
import type { ChildProcess } from 'node:child_process';

export async function stopSetupChild(child: ChildProcess, closed: Promise<void>, graceMs = 10_000) {
    if (child.connected) child.send({ type: 'codeintel-stop' }, () => {});
    if (child.exitCode === null && !child.signalCode && child.pid) {
        const timer = AbortSignal.timeout(graceMs);
        await Promise.race([closed, new Promise(done => timer.addEventListener('abort', done, { once: true }))]);
        if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL');
    }
    await closed;
}

async function verify(file, expected) {
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(file)) hash.update(chunk);
    if (hash.digest('hex') !== expected) throw Object.assign(new Error('SHA-256 не совпадает: ' + file), { code: 'DIGEST' });
}

function canonicalDestination(path: string) {
    if (existsSync(path)) return realpathSync.native(path);
    const parent = dirname(path);
    if (parent === path) throw new Error('Недоступен путь: ' + path);
    return join(canonicalDestination(parent), basename(path));
}

function assertOutsideProject(root: string, directory) {
    const project = realpathSync.native(root);
    const cache = canonicalDestination(directory);
    const inside = (a, b) => {
        const rel = relative(a, b);
        return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep);
    };
    if (inside(project, cache) || inside(cache, project)) throw new Error('Кеш моделей и каталог проекта должны быть раздельными');
}

// Keep the verified archive; never execute a previously extracted binary or library.
export async function unpackManagedRuntime(root: string, assets) {
    assertOutsideProject(root, assets.cache);
    if (!lstatSync(assets.cache).isDirectory()) throw new Error('Некорректный каталог моделей');
    const session = process.connected && process.env.CODEINTEL_RUNTIME_SESSION;
    if (session && !/^\.service-[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/.test(session)) throw new Error('Invalid runtime session');
    const dir = session ? join(assets.cache, session) : mkdtempSync(join(assets.cache, '.service-'));
    if (session) mkdirSync(dir, { mode: 0o700 });
    const close = () => rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    try {
        const file = join(dir, assets.archive);
        copyFileSync(join(assets.cache, assets.archive), file);
        await verify(file, assets.digest);
        const tar = trustedExecutable('tar', { excludedRoot: root });
        execFileSync(tar, ['-xf', file, '-C', dir], { cwd: homedir(), windowsHide: true });
        rmSync(file);
        const name = process.platform === 'win32' ? 'llama-server.exe' : 'llama-server';
        const server = existsSync(join(dir, name)) ? join(dir, name) : join(dir, 'llama-' + build, name);
        if (!lstatSync(server).isFile()) throw new Error('В архиве отсутствует llama-server');
        return { server, close };
    } catch (err) { close(); throw err; }
}

export async function setupEmbeddings(root: string, cfg: CodeIntelConfig) {
    if (cfg.embedder !== 'local') throw new Error('Проект использует ' + cfg.embedder + '. Для перехода см. раздел README «Существующие индексы».');
    const profile = localProfile(cfg.localEmbedding);
    const provider = localEmbedder(cfg);
    if (profile.url !== new URL(cfg.runtimeTrust.localUrl).origin) throw new Error('Требуется доверенный локальный адрес');
    if (await provider.available()) return { ready: true, model: profile.model, device: profile.device, reused: true };
    const assets = managedAssets();
    const home = resolve(globalDir());
    assertOutsideProject(root, assets.cache);
    mkdirSync(assets.cache, { mode: 0o700, recursive: true });
    if (!lstatSync(assets.cache).isDirectory()) throw new Error('Некорректный каталог моделей');
    const resolveExe = name => trustedExecutable(name, { base: home, excludedRoot: root });
    const run = (name, args) => execFileSync(resolveExe(name), args, { cwd: homedir(), windowsHide: true, stdio: ['ignore', 2, 2] });
    run(profile.python, ['-c', 'import sys; sys.exit(0 if sys.version_info >= (3,10) else "Python 3.10+ required")']);
    const temp = mkdtempSync(join(assets.cache, '.setup-'));
    async function install(url, dest, digest) {
        if (existsSync(dest)) {
            if (!lstatSync(dest).isFile()) throw new Error('Ожидался обычный файл: ' + dest);
            try { await verify(dest, digest); return; }
            catch (err) { if (err.code !== 'DIGEST') throw err; }
        }
        const file = join(temp, basename(dest));
        run('curl', ['--disable', '--fail', '--location', '--silent', '--show-error', '--proto', '=https',
            '--proto-redir', '=https', '--retry', '3', '--connect-timeout', '20', '--max-time', '900', '--output', file, url]);
        await verify(file, digest);
        renameSync(file, dest);
    }
    try {
        const model = resolve(root, profile.modelPath);
        if (model === assets.model && profile.model === 'embeddinggemma-2') {
            await install(modelUrl, model, profile.sha256);
        } else {
            await verify(model, profile.sha256);
        }
        if (profile.device === 'cpu' && profile.llamaServer === localDefaults.llamaServer) {
            if (!assets.archive) throw new Error('Укажите localEmbedding.llamaServer в пользовательском config.json для этой платформы');
            await install('https://github.com/ggml-org/llama.cpp/releases/download/' + build + '/' + assets.archive,
                join(assets.cache, assets.archive), assets.digest);
        }
    } finally { rmSync(temp, { recursive: true, force: true }); }

    const log = join(assets.cache, 'service-' + randomUUID() + '.log');
    const fd = openSync(log, 'wx', 0o600);
    const cli = fileURLToPath(new URL('../../bin/codeintel.mjs', import.meta.url));
    const managedCPU = profile.device === 'cpu' && profile.llamaServer === localDefaults.llamaServer;
    const launchDir = managedCPU ? join(assets.cache, '.service-' + randomUUID()) : undefined;
    let child;
    try {
        const args = [cli, 'embed_serve', '--root', resolve(root)];
        if (managedCPU) args.push('--managed-runtime');
        child = spawn(process.execPath, args, {
            cwd: homedir(), env: { ...process.env, CODEINTEL_HOME: home, CODEINTEL_RUNTIME_SESSION: launchDir ? basename(launchDir) : '' },
            detached: true, windowsHide: true, stdio: ['ignore', fd, fd, 'ipc'],
        });
    } finally { closeSync(fd); }
    let failure;
    child.once('error', err => { failure = err; });
    const closed = new Promise<void>(ok => child.once('close', () => ok()));
    try {
        const until = Date.now() + 180_000;
        do {
            if (await provider.available()) {
                if (child.connected) child.disconnect();
                child.unref();
                return { ready: true, model: profile.model, device: profile.device, url: profile.url, log };
            }
            if (failure || child.exitCode !== null || child.signalCode) break;
            await delay(400);
        } while (Date.now() < until);
        throw failure || new Error('Сервис не подтвердил готовность. Журнал: ' + log);
    } catch (error) {
        await stopSetupChild(child, closed);
        if (launchDir) rmSync(launchDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
        throw error;
    }
}
