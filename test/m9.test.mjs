import { unusedPort } from './fixtures/unused-port.mjs';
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
const { startGateway, readGatewayLock } = await import('../src/gateway/daemon.mjs');
const PORT = await unusedPort();

function runHook(root, extraArgs = [], extraEnv = {}) {
    const r = spawnSync(process.execPath, [BIN, 'hook', '--root', root, ...extraArgs], {
        encoding: 'utf8',
        env: { ...process.env, CODEINTEL_HOME: HOME, ...extraEnv },
    });
    return (r.stdout || '').trim();
}

test('standalone SessionStart script uses the constant-time quick hook path', t => {
    const capture = join(HOME, 'hook-args.json');
    const run = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', `
        function global:codeintel {
            ConvertTo-Json -InputObject @($args) -Compress | Set-Content -LiteralPath $env:CI_CAPTURE
            $global:LASTEXITCODE = 0
            'fixture status'
        }
        & $env:CI_SESSION_HOOK
    `], { encoding: 'utf8', windowsHide: true, env: { ...process.env,
        CI_CAPTURE: capture, CI_SESSION_HOOK: SESSION_HOOK, CODEINTEL_GATEWAY_AUTOSTART: '0' } });
    if (run.error?.code === 'ENOENT') return t.skip('PowerShell 7 (pwsh) is required to exercise SessionStart');
    assert.equal(run.error, undefined);
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(JSON.parse(readFileSync(capture, 'utf8')), ['hook', '--quick', '--no-gateway']);
    assert.equal(JSON.parse(run.stdout).hookSpecificOutput.additionalContext, 'fixture status');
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
    const env = { CODEINTEL_GATEWAY_PORT: String(PORT), CODEINTEL_NO_SERENA: '1', CODEINTEL_NO_CRG: '1' };
    const out = runHook(root, [], env);
    assert.match(out, /шлюз-демон не обнаружен — запущен автоматически/);
    // ждём живости шлюза
    let alive = false;
    for (let i = 0; i < 60; i++) {
        try {
            const r = await fetch(`http://127.0.0.1:${PORT}/live`, { signal: AbortSignal.timeout(800) });
            const live = r.ok && await r.json();
            const lock = readGatewayLock(PORT);
            if (lock && live.ok === true && live.port === PORT && lock.port === PORT && live.pid === lock.pid) {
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
    rmSync(root, { recursive: true, force: true });
});

test.after(async () => {
    if (readGatewayLock(PORT)) await startGateway(['stop'], { port: PORT });
    rmSync(HOME, { recursive: true, force: true });
});
