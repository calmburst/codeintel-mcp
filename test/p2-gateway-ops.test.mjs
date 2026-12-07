import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { copyFileSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';
import { parseArgs } from '../src/cli.mjs';
import { registerProject, catalogSearch, scanRoots } from '../src/catalog/catalog.mjs';
import { openIndexDb } from '../src/core/db.mjs';
import { indexDbPath } from '../src/core/paths.mjs';
import { changedFiles } from '../src/commands/agentCmd.mjs';
import { startMcpServer } from '../src/mcp/server.mjs';
import { startGateway, readGatewayLock, verifyGatewayLock } from '../src/gateway/daemon.mjs';
import { serviceToken } from '../src/core/serviceAuth.mjs';
import { openCoordinatorDb, enqueueJob, getStoredJob, listStoredJobs, cancelStoredJob } from '../src/coordinator/store.mjs';
import { runDrain } from '../src/coordinator/drain.mjs';

const temp = mkdtempSync(join(tmpdir(), 'ci-gateway-ops-'));
process.env.CODEINTEL_HOME = join(temp, 'state');
process.env.CODEINTEL_COORDINATOR_NO_KICK = '1';
test.after(() => rmSync(temp, { recursive: true, force: true }));
const root = () => mkdtempSync(join(temp, 'project-'));
const fixture = file => fileURLToPath(new URL(file, import.meta.url));

async function unusedPort() {
    const probe = createServer();
    await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
    const port = probe.address().port;
    await new Promise(resolve => probe.close(resolve));
    return port;
}

test('JSON and help flags do not consume the next positional token', () => {
    assert.deepEqual(parseArgs(['--json', 'catalog_list']), { opts: { json: true }, positional: ['catalog_list'] });
    assert.deepEqual(parseArgs(['--help', 'search']).positional, ['search']);
});

test('watch honors --no-checks on its first coordinator job', async () => {
    const project = root();
    const child = spawn(process.execPath, [fixture('../bin/codeintel.mjs'), 'watch', '--no-checks', '--no-embed', '--root', project],
        { windowsHide: true, stdio: 'ignore' });
    const closed = once(child, 'close');
    let first;
    try {
        for (let i = 0; i < 80 && !first; i++) {
            first = listStoredJobs(project)[0];
            if (!first) await delay(50);
        }
        assert.ok(first); assert.equal(first.type, 'reindex');
        assert.equal(first.payload.noChecks, true); assert.equal(first.payload.noEmbed, true);
    } finally {
        child.kill('SIGKILL'); await closed;
        if (first) cancelStoredJob(project, first.jobId);
    }
});

test('SessionStart omits partial stdout when the CLI fails', () => {
    const script = fixture('../hooks/codeintel-session.ps1');
    const body = "function codeintel { & $env:FIXTURE_NODE -e \"console.log('partial');process.exit(3)\" }; & $env:FIXTURE_SCRIPT";
    const result = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', body], { encoding: 'utf8', windowsHide: true,
        env: { ...process.env, FIXTURE_SCRIPT: script, FIXTURE_NODE: process.execPath } });
    assert.equal(result.error, undefined);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), '');
});

test('post-reindex reports marker and scheduled-task errors as failures', () => {
    for (const failMarker of [true, false]) {
        const dir = root(), scripts = join(dir, 'scripts'), logs = join(dir, 'logs');
        mkdirSync(scripts); mkdirSync(logs);
        for (const name of ['codeintel-post-reindex-once.ps1', 'codeintel-path-boundary.ps1']) copyFileSync(fixture('../scripts/' + name), join(scripts, name));
        if (failMarker) mkdirSync(join(logs, 'last-reindex.json'));
        const body = `
            function Stop-ScheduledTask { [CmdletBinding()] param($TaskName,$TaskPath) }
            function Start-ScheduledTask { [CmdletBinding()] param($TaskName,$TaskPath); Write-Error 'fixture restart failed' }
            function Start-Sleep { param($Seconds) }
            & $env:FIXTURE_SCRIPT -Root $env:FIXTURE_ROOT
            exit $LASTEXITCODE
        `;
        const r = spawnSync('pwsh', ['-NoProfile','-NonInteractive','-Command',body], { encoding:'utf8', windowsHide:true,
            env:{ ...process.env, FIXTURE_ROOT:dir, FIXTURE_SCRIPT:join(scripts,'codeintel-post-reindex-once.ps1') } });
        assert.equal(r.error, undefined); assert.equal(r.status, 1, r.stdout + r.stderr);
        const log = readFileSync(join(logs, readdirSync(logs).find(n => n.startsWith('post-reindex-'))), 'utf8');
        assert.match(log, /fatal:/);
        assert.doesNotMatch(log, /scheduled task restarted/);
        if (failMarker) assert.doesNotMatch(log, /last success marker written/);
        else assert.match(log, /fixture restart failed/);
    }
});

test('supervisor recovery uses its retained process and leaves an unrelated listener alone', () => {
    const body = `
        $ErrorActionPreference='Stop'
        $ast=[System.Management.Automation.Language.Parser]::ParseFile($env:FIXTURE_SCRIPT,[ref]$null,[ref]$null)
        $fn=$ast.Find({param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Stop-UnresponsiveOwnedGateway'},$true)
        . ([scriptblock]::Create($fn.Extent.Text))
        function Write-Log { param($Message) }
        function Test-HttpHealth { return $script:Healthy }
        function Get-PortOwner { if (!$script:Listener.HasExited) { $script:Listener } }
        function Start-Fixture {
            $info=[System.Diagnostics.ProcessStartInfo]::new($env:FIXTURE_NODE)
            $info.UseShellExecute=$false; $info.CreateNoWindow=$true
            $info.ArgumentList.Add('-e'); $info.ArgumentList.Add('setInterval(()=>{},1000)')
            [System.Diagnostics.Process]::Start($info)
        }
        $owned=Start-Fixture
        $other=Start-Fixture
        try {
            $script:OwnedGateway=$owned; $script:Listener=$other
            Stop-UnresponsiveOwnedGateway
            if ($other.HasExited -or $owned.HasExited) { throw 'unrelated process terminated' }
            $script:Listener=$owned
            $script:Healthy=$true
            Stop-UnresponsiveOwnedGateway
            if ($owned.HasExited) { throw 'gateway recovered during Ollama startup was terminated' }
            $script:Healthy=$false
            Stop-UnresponsiveOwnedGateway
            if (!$owned.HasExited -or $other.HasExited) { throw 'owned process was not recovered' }
        } finally {
            foreach ($proc in @($owned,$other)) {
                if (!$proc.HasExited) { $proc.Kill(); $proc.WaitForExit() }
                $proc.Dispose()
            }
        }
    `;
    const result = spawnSync('pwsh', ['-NoProfile','-NonInteractive','-Command',body], {
        encoding:'utf8', windowsHide:true, timeout:15000,
        env:{...process.env,FIXTURE_SCRIPT:fixture('../scripts/codeintel-supervisor.ps1'),FIXTURE_NODE:process.execPath} });
    assert.equal(result.error, undefined, result.stderr);
    assert.equal(result.status, 0, result.stdout + result.stderr);
});

test('catalog scan preserves a registered name, surfaces a single-project failure and closes failed summaries', async () => {
    const parent = root(), project = join(parent, 'repo');
    mkdirSync(project);
    openIndexDb(project, { create: true, embedDim: 8 }).close();
    registerProject(project, { name: 'custom-name' });
    let failedConnection;
    const prepare = DatabaseSync.prototype.prepare;
    const spy = mock.method(DatabaseSync.prototype, 'prepare', function (sql) {
        if (sql === 'SELECT COUNT(*) c FROM files') {
            failedConnection = this;
            throw Error('fixture count failed');
        }
        return prepare.call(this, sql);
    });
    try { scanRoots({ roots: [parent], blacklist: [] }); }
    finally { spy.mock.restore(); }
    assert.ok(failedConnection);
    assert.equal(failedConnection.isOpen, false);
    writeFileSync(indexDbPath(project), 'not a database');
    await assert.rejects(() => catalogSearch(project, { project: 'custom-name', query: 'hello' }));
    await assert.rejects(() => catalogSearch(project, { query: 'hello' }));
    assert.equal((await catalogSearch(project, { scope: 'all', query: 'hello' })).mode, 'cross-all');
});

test('parallel coordinators migrate old jobs columns under one SQLite writer lock', { timeout: 20_000 }, async () => {
    const db = openCoordinatorDb();
    db.exec('ALTER TABLE jobs DROP COLUMN progress_json; ALTER TABLE jobs DROP COLUMN hard_deadline;');
    db.close();
    const gate = new SharedArrayBuffer(4);
    const source = `
        import { parentPort, workerData } from 'node:worker_threads';
        const { openCoordinatorDb } = await import(workerData.module);
        parentPort.postMessage('ready');
        Atomics.wait(new Int32Array(workerData.gate),0,0);
        const db = openCoordinatorDb();
        try { parentPort.postMessage(db.prepare('PRAGMA table_info(jobs)').all().map(row => row.name)); }
        finally { db.close(); }
    `;
    const group = Array.from({ length: 4 }, () => {
        const worker = new Worker(source, { eval: true, type: 'module', workerData: { module: new URL('../src/coordinator/store.mjs', import.meta.url).href, gate } });
        const ready = Promise.withResolvers(), done = Promise.withResolvers();
        worker.on('message', value => value === 'ready' ? ready.resolve() : done.resolve(value));
        worker.on('error', error => { ready.reject(error); done.reject(error); });
        worker.on('exit', code => { if (code) { const error = Error('worker exit ' + code); ready.reject(error); done.reject(error); } });
        return { worker, ready: ready.promise, done: done.promise };
    });
    const completed = Promise.all(group.map(x => x.done));
    try {
        await Promise.race([Promise.all(group.map(x => x.ready)), completed]);
        Atomics.store(new Int32Array(gate), 0, 1);
        Atomics.notify(new Int32Array(gate), 0);
        for (const columns of await completed) {
            assert.equal(columns.filter(k => k === 'progress_json').length, 1);
            assert.equal(columns.filter(k => k === 'hard_deadline').length, 1);
        }
    } finally { await Promise.all(group.map(x => x.worker.terminate())); }
});

test('the managed MCP root is checked before starting a watcher without an explicit identity', async () => {
    const project = root();
    const old = process.env.CODEINTEL_MANAGED_MCP_ROOT;
    process.env.CODEINTEL_MANAGED_MCP_ROOT = root();
    try { await assert.rejects(startMcpServer({ root: project }), /pinned/); }
    finally {
        if (old === undefined) delete process.env.CODEINTEL_MANAGED_MCP_ROOT;
        else process.env.CODEINTEL_MANAGED_MCP_ROOT = old;
    }
});

test('per-port status and signed stop isolate coexisting instances and reject a foreign listener', async () => {
    const project = root(), portA = await unusedPort();
    const a = await startGateway([], { root: project, port: portA, downstreams: [], watch: false });
    const portB = await unusedPort();
    const b = await startGateway([], { root: project, port: portB, downstreams: [], watch: false });
    const lockA = readGatewayLock(portA), lockB = readGatewayLock(portB);
    try {
        assert.ok(await verifyGatewayLock(lockA));
        assert.ok(await verifyGatewayLock(lockB));
        assert.notEqual(lockA.instance, lockB.instance);
        assert.equal(await verifyGatewayLock({ ...lockA, instance: lockB.instance }), false);
        await startGateway(['--port', String(portA), 'stop']);
        await a.stop();
        assert.equal(readGatewayLock(portA), null);
        assert.ok(await verifyGatewayLock(readGatewayLock(portB)));
        const methods = [];
        const foreign = createServer((req, res) => {
            methods.push(req.method);
            assert.equal(req.headers.authorization, undefined);
            res.end('{}');
        });
        await new Promise(resolve => foreign.listen(portA, '127.0.0.1', resolve));
        try {
            writeFileSync(join(process.env.CODEINTEL_HOME, 'gateway-' + portA + '.json'), JSON.stringify(lockA));
            await assert.rejects(startGateway(['stop'], { port: portA }), /verified/);
            await assert.rejects(startGateway([], { root: project, port: portA, downstreams: [] }), { code: 'EADDRINUSE' });
            assert.deepEqual(methods, ['HEAD']);
            assert.equal(foreign.listening, true);
        } finally { await new Promise(resolve => foreign.close(resolve)); }
    } finally { await Promise.all([a.stop(), b.stop()]); }
});

test('gateway CLI detects an occupied legacy port during upgrade without signalling its recorded PID', async () => {
    const port = await unusedPort(), project = root();
    const home = join(project, 'home');
    mkdirSync(home);
    writeFileSync(join(home, 'gateway.json'), JSON.stringify({ port, pid: process.pid, project }));
    const requests = [];
    const old = createServer((req, res) => { requests.push(req.method); res.end(); });
    await new Promise(resolve => old.listen(port, '127.0.0.1', resolve));
    const cli = (cmd, selected = port) => promisify(execFile)(process.execPath, [
        fixture('../bin/codeintel-gateway.mjs'), cmd, '--port', String(selected),
    ], { env: { ...process.env, CODEINTEL_HOME: home, CODEINTEL_PROJECT: project }, windowsHide: true });
    try {
        const status = JSON.parse((await cli('status')).stdout);
        assert.equal(status.running, null); assert.equal(status.status, 'legacy-unverified');
        assert.equal(status.port, port);
        assert.equal(JSON.parse((await cli('status', await unusedPort())).stdout).running, false);
        const hook = await promisify(execFile)(process.execPath, [fixture('../bin/codeintel.mjs'), 'hook', '--quick', '--root', project],
            { env: { ...process.env, CODEINTEL_HOME: home, CODEINTEL_GATEWAY_PORT: String(port) }, windowsHide: true });
        assert.match(hook.stdout, /прежнего gateway\.json/);
        assert.doesNotMatch(hook.stdout, /запущен автоматически/);
        await assert.rejects(cli('stop'), error => error.code === 1 && /gateway\.json/.test(error.stderr));
        await assert.rejects(cli('start'), error => error.code === 1 && /EADDRINUSE/.test(error.stderr));
        assert.equal(old.listening, true);
        assert.deepEqual(requests, []);
    } finally { await new Promise(resolve => old.close(resolve)); }
    assert.equal(JSON.parse((await cli('status')).stdout).running, false);
});

test('idle eviction waits for a non-default root call to finish', { timeout: 15_000 }, async () => {
    const first = root(), second = root(), port = await unusedPort();
    const gateway = await startGateway([], { root: first, port, allowedRoots: [second], idleMs: 200, watch: false,
        downstreamFactory: () => [{ name: 'crg', command: process.execPath, args: [fixture('./fixtures/mock-crg.mjs')] }] });
    const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
        Authorization: 'Bearer ' + serviceToken('gateway'), 'X-Codeintel-Root': second,
        'Mcp-Method': 'tools/call', 'Mcp-Name': 'get_impact_radius_tool', 'MCP-Protocol-Version': '2026-07-28' };
    const call = () => fetch('http://127.0.0.1:' + port + '/mcp', { method: 'POST', headers,
        body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call',
            params: { name: 'get_impact_radius_tool', arguments: {}, _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28',
                'io.modelcontextprotocol/clientInfo': { name: 'fixture', version: '1' }, 'io.modelcontextprotocol/clientCapabilities': {} } } }) }).then(r => r.json());
    const entered = Promise.withResolvers(), release = Promise.withResolvers();
    let inflight;
    try {
        assert.ok((await call()).result);
        const [fed] = gateway.federations.values();
        const route = fed.route.get('get_impact_radius_tool');
        const original = route.client.callToolRaw.bind(route.client);
        route.client.callToolRaw = async (...args) => { entered.resolve(); await release.promise; return original(...args); };
        inflight = call();
        await Promise.race([entered.promise, inflight.then(() => { throw Error('fixture call was not held'); })]);
        await delay(500);
        assert.equal([...gateway.federations.values()][0], fed);
        release.resolve();
        assert.ok((await inflight).result);
        assert.equal(gateway.federations.size, 1);
        for (let i = 0; i < 30 && gateway.federations.size; i++) await delay(50);
        assert.equal(gateway.federations.size, 0);
    } finally { release.resolve(); await inflight?.catch(() => {}); await gateway.stop(); }
});

test('POSIX uncommitted scope preserves literal backslashes in Git paths', { skip: process.platform === 'win32' }, () => {
    const project = root();
    execFileSync('git', ['init', '-q', project]);
    mkdirSync(join(project, 'a')); writeFileSync(join(project, 'a', 'b'), 'tracked');
    execFileSync('git', ['-C', project, 'add', '.']);
    writeFileSync(join(project, 'a\\b'), 'untracked');
    assert.deepEqual(new Set(changedFiles(project)), new Set(['a/b', 'a\\b']));
});

test('POSIX drain escalates a terminal job ignoring SIGTERM and then runs the queued job', { skip: process.platform === 'win32', timeout: 18_000 }, async () => {
    const project = root(), marker = join(project, 'pid');
    const prep = join(project, 'stall.cjs');
    writeFileSync(prep, `if (process.argv.includes('early-terminal')) {
        process.on('SIGTERM', () => {});
        require('node:fs').writeFileSync(${JSON.stringify(marker)}, String(process.pid));
        setInterval(() => {}, 1000);
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,8000);
    }`);
    const saved = process.env.NODE_OPTIONS;
    process.env.NODE_OPTIONS = '--require ' + JSON.stringify(prep);
    enqueueJob(project, 'slow', {}, { jobId: 'early-terminal', priority: 1000 });
    enqueueJob(project, 'catalog_scan', {}, { jobId: 'after-terminal' });
    let running;
    try {
        running = runDrain({ maxWorkers: 1, idleMs: 100 });
        for (let i = 0; i < 80 && !existsSync(marker); i++) await delay(50);
        assert.ok(existsSync(marker));
        const first = getStoredJob(project, 'early-terminal');
        const pid = first.workerPid;
        const db = openCoordinatorDb();
        try { db.prepare("UPDATE jobs SET status='cancelled' WHERE job_id=?").run(first.jobId); }
        finally { db.close(); }
        await running;
        assert.equal(getStoredJob(project, 'after-terminal').status, 'done');
        assert.ok(Number.isInteger(pid));
        assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    } finally {
        if (saved === undefined) delete process.env.NODE_OPTIONS; else process.env.NODE_OPTIONS = saved;
    }
});
