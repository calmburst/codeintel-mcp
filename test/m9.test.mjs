// M9 DoD: SessionStart-статус [codeintel] (content-hash, видит не-git; деградационные подсказки);
// авто-старт шлюза из хука; статус по additionalContext-контракту. Гейты не затрагиваются (read-only).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const __dirname = dirname(fileURLToPath(import.meta.url));
const BIN = join(__dirname, '..', 'bin', 'codeintel.mjs');
const SESSION_HOOK = join(__dirname, '..', 'hooks', 'codeintel-session.ps1');
const HOME = mkdtempSync(join(tmpdir(), 'ci-home-m9-'));
process.env.CODEINTEL_HOME = HOME;

const { loadConfig } = await import('../src/core/config.mjs');
const { getMeta, openIndexDb } = await import('../src/core/db.mjs');
const { main } = await import('../src/cli.mjs');
const { reindex } = await import('../src/index/indexer.mjs');
const { readGatewayLock } = await import('../src/gateway/daemon.mjs');

function runHook(root, extraArgs = [], extraEnv = {}) {
    const r = spawnSync(process.execPath, [BIN, 'hook', '--root', root, ...extraArgs], {
        encoding: 'utf8',
        env: { ...process.env, CODEINTEL_HOME: HOME, ...extraEnv },
    });
    return (r.stdout || '').trim();
}

test('standalone SessionStart script uses the constant-time quick hook path', () => {
    const script = readFileSync(SESSION_HOOK, 'utf8');
    assert.match(script, /@\('hook', '--quick'\)/);
});

test('hook: неинициализированный проект → подсказка codeintel init', () => {
    const root = mkdtempSync(join(tmpdir(), 'ci-m9noinit-'));
    const out = runHook(root, ['--no-gateway']);
    assert.match(out, /не инициализирован/);
    assert.match(out, /codeintel init/);
    rmSync(root, { recursive: true, force: true });
});

test('hook: индекс без эмбеддингов → статус + подсказка embed_rebuild; content-hash скан упомянут', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ci-m9bm25-'));
    writeFileSync(join(root, 'x.mjs'), 'export const x=1;\n');
    await main(['init', '--root', root]);
    const cfg = loadConfig(root);
    reindex(root, cfg); // без чанкинга/эмбеддинга
    const out = runHook(root, ['--no-gateway']);
    assert.match(out, /\[codeintel\] индекс:/);
    assert.match(out, /content-hash скан — видит не-git/);
    assert.match(out, /embed_rebuild/);
    rmSync(root, { recursive: true, force: true });
});

test('hook --quick читает только cached metadata и не reconcile-ит изменённый файл', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ci-m9quick-'));
    writeFileSync(join(root, 'x.mjs'), 'export const x=1;\n');
    await main(['init', '--root', root]);
    const cfg = loadConfig(root);
    reindex(root, cfg);

    let db = openIndexDb(root, { embedDim: cfg.embedDim });
    const indexedSha = db.prepare("SELECT sha256 FROM files WHERE path='x.mjs'").get().sha256;
    const reconciledAt = getMeta(db, 'last_reconcile_at');
    db.close();

    writeFileSync(join(root, 'x.mjs'), 'export const x=2;\n');
    const out = runHook(root, ['--quick', '--no-gateway']);
    assert.match(out, /cached metadata, без scan\/vector inventory/);

    db = openIndexDb(root, { embedDim: cfg.embedDim });
    assert.equal(db.prepare("SELECT sha256 FROM files WHERE path='x.mjs'").get().sha256, indexedSha);
    assert.equal(getMeta(db, 'last_reconcile_at'), reconciledAt);
    db.close();
    rmSync(root, { recursive: true, force: true });
});

test('hook: авто-старт шлюза-демона (изолированный порт, без serena/CRG)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ci-m9gw-'));
    writeFileSync(join(root, 'x.mjs'), 'export const x=1;\n');
    await main(['init', '--root', root]);
    const PORT = '7413';
    const env = { CODEINTEL_GATEWAY_PORT: PORT, CODEINTEL_NO_SERENA: '1', CODEINTEL_NO_CRG: '1' };
    const out = runHook(root, [], env);
    assert.match(out, /шлюз-демон не обнаружен — запущен автоматически/);
    // ждём живости шлюза
    let alive = false;
    for (let i = 0; i < 60; i++) {
        try {
            const r = await fetch(`http://127.0.0.1:${PORT}/live`, { signal: AbortSignal.timeout(800) });
            if (r.ok) {
                alive = true;
                break;
            }
        } catch {
            /* ещё не поднялся */
        }
        await new Promise((r) => setTimeout(r, 250));
    }
    assert.ok(alive, 'шлюз авто-стартовал и отвечает на /live');
    // повторный hook видит живой шлюз (идемпотентность)
    const out2 = runHook(root, [], env);
    assert.match(out2, /шлюз-демон жив/);
    // стоп: убить по lock pid
    const lock = readGatewayLock();
    if (lock?.pid) {
        try {
            process.kill(lock.pid);
        } catch {
            /* */
        }
    }
    rmSync(root, { recursive: true, force: true });
});

test.after(() => {
    const lock = readGatewayLock();
    if (lock?.pid) {
        try {
            process.kill(lock.pid);
        } catch {
            /* */
        }
    }
    rmSync(HOME, { recursive: true, force: true });
});
