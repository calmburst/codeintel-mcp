// per-symbol churn: symbolChurn (git log -L по границам тела) + churnHotspots (ранжирование).
// Создаёт временный git-репозиторий с контролируемой историей: foo правится часто, bar редко →
// churn(foo) > churn(bar). Плюс путь 'unknown' (нет истории / невалидный диапазон). Offline 'hash'-эмбеддер.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const HOME = mkdtempSync(join(tmpdir(), 'ci-home-m14-'));
process.env.CODEINTEL_HOME = HOME;

const { loadConfig } = await import('../src/core/config.mjs');
const { projectConfigPath } = await import('../src/core/paths.mjs');
const { main } = await import('../src/cli.mjs');
const { reindex } = await import('../src/index/indexer.mjs');
const { buildChunkWriter, embedPending } = await import('../src/search/chunkPipeline.mjs');
const { symbolChurn, churnHotspots } = await import('../src/structural/churn.mjs');

const GIT_OK = spawnSync('git', ['--version'], { windowsHide: true }).status === 0;

function git(root, args) {
    return spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', windowsHide: true });
}
function commitAll(root, msg) {
    git(root, ['add', '-A']);
    git(root, ['-c', 'user.email=t@example.com', '-c', 'user.name=tester', 'commit', '-m', msg, '--no-gpg-sign']);
}

// foo (часто правится) и bar (редко) — равной длины, правки локальны в своих строках (номера стабильны).
const makeFile = (fooK, barM) =>
    [
        'export function foo(x) {',
        `  const k = ${fooK};`,
        '  let acc = 0;',
        '  for (let i = 0; i < x; i++) acc += i * k;',
        '  return acc;',
        '}',
        '',
        'export function bar(y) {',
        `  const m = ${barM};`,
        '  return y * m + 1;',
        '}',
        '',
    ].join('\n');

async function initHashProject(root) {
    await main(['init', '--root', root]);
    writeFileSync(projectConfigPath(root), JSON.stringify({ embedder: 'hash' }));
    return loadConfig(root);
}

test('symbolChurn: невалидный диапазон/нет git-истории → status unknown, count null (НЕ 0)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ci-m14-nogit-'));
    writeFileSync(join(root, 'x.mjs'), makeFile(1, 1));
    // Невалидные аргументы — без обращения к git.
    assert.deepEqual(symbolChurn(root, 'x.mjs', 0, 5), { count: null, status: 'unknown' });
    assert.deepEqual(symbolChurn(root, 'x.mjs', 5, 2), { count: null, status: 'unknown' });
    // Не git-репозиторий → git падает → unknown, не 0.
    const r = symbolChurn(root, 'x.mjs', 1, 6);
    assert.equal(r.status, 'unknown');
    assert.equal(r.count, null);
    rmSync(root, { recursive: true, force: true });
});

test('symbolChurn + churnHotspots: foo правится часто → churn(foo) > churn(bar)', async (t) => {
    if (!GIT_OK) {
        t.skip('git недоступен');
        return;
    }
    const root = mkdtempSync(join(tmpdir(), 'ci-m14-git-'));
    git(root, ['init']);
    // История: ввод обоих → 4 правки только foo → 1 правка только bar.
    writeFileSync(join(root, 'm.mjs'), makeFile(1, 1));
    commitAll(root, 'init foo+bar');
    for (const k of [2, 3, 4, 5]) {
        writeFileSync(join(root, 'm.mjs'), makeFile(k, 1));
        commitAll(root, `edit foo k=${k}`);
    }
    writeFileSync(join(root, 'm.mjs'), makeFile(5, 2));
    commitAll(root, 'edit bar m=2');

    const cfg = await initHashProject(root);
    reindex(root, cfg, { onChangedFile: buildChunkWriter(cfg) });
    await embedPending(root, cfg);

    const r = churnHotspots(root, cfg, { top: 10 });
    const foo = r.hotspots.find((h) => h.symbol === 'foo');
    const bar = r.hotspots.find((h) => h.symbol === 'bar');
    assert.ok(foo && bar, 'обе функции в хотспотах');
    assert.equal(foo.churnStatus, 'tracked');
    assert.equal(bar.churnStatus, 'tracked');
    // foo тронут вводным + 4 правками = 5; bar вводным + 1 правкой = 2.
    assert.equal(foo.churn, 5, 'foo churn = 5 (intro + 4 правки)');
    assert.equal(bar.churn, 2, 'bar churn = 2 (intro + 1 правка)');
    assert.ok(foo.churn > bar.churn, 'горячая foo выше холодной bar');
    // Сортировка по churn убыв. → foo раньше bar.
    assert.ok(r.hotspots.findIndex((h) => h.symbol === 'foo') < r.hotspots.findIndex((h) => h.symbol === 'bar'));
    assert.ok(typeof foo.complexity === 'number' && foo.complexity >= 1, 'complexity рассчитана');
    assert.ok(r.scanned >= 2, 'scanned учитывает обе функции');
    rmSync(root, { recursive: true, force: true });
});

test.after(() => rmSync(HOME, { recursive: true, force: true }));
