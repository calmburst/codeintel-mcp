import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { localEmbedder, localDefaults } from '../src/embed/local.mjs';
import { runDrain } from '../src/coordinator/drain.mjs';
import { enqueueJob, cancelStoredJob, hasPendingJobs, openCoordinatorDb } from '../src/coordinator/store.mjs';

test('both binary entry points preserve import and startup errors', t => {
    const dir = mkdtempSync(join(tmpdir(), 'ci-entry-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    for (const sub of ['bin','src/core','src/gateway','src/mcp']) mkdirSync(join(dir, sub), { recursive: true });
    copyFileSync(new URL('../src/core/log.mjs', import.meta.url), join(dir, 'src/core/log.mjs'));
    for (const [bin, module, start] of [
        ['codeintel-gateway','gateway/daemon','startGateway'], ['codeintel-mcp','mcp/server','startMcpServer'],
    ]) {
        const entry = join(dir, 'bin', bin + '.mjs');
        copyFileSync(new URL('../bin/' + bin + '.mjs', import.meta.url), entry);
        for (const failure of ["import './missing-dependency.mjs';", "await import('./missing-startup.mjs');"]) {
            const body = failure.startsWith('await') ? 'export async function '+start+'(){'+failure+'}' : failure+' export function '+start+'(){}';
            writeFileSync(join(dir,'src',module+'.mjs'), body);
            const result = spawnSync(process.execPath,[entry],{ encoding:'utf8' });
            assert.equal(result.status, 1);
            assert.match(result.stderr, /missing-(dependency|startup)\.mjs/);
            assert.doesNotMatch(result.stderr, /ещё не реализован/);
        }
    }
});

test('error previews cap bytes and cancel even a stalled response', async t => {
    const provider = localEmbedder({ localEmbedding:localDefaults });
    for (const stalled of [false,true]) {
        let cancelled = false;
        const body = new ReadableStream({
            start(controller) { controller.enqueue(new TextEncoder().encode(stalled ? 'partial' : 'a'.repeat(10000))); },
            cancel() { cancelled = true; },
        });
        const fetchMock = t.mock.method(globalThis, 'fetch', async () => new Response(body, { status: 503 }));
        try {
            await assert.rejects(provider.embed(['test']), e => e.message === 'local embed 503: ' + (stalled ? 'partial' : 'a'.repeat(500)));
            assert.ok(cancelled);
        } finally { fetchMock.mock.restore(); }
    }
});

test('idle polling uses the jobs status index and reserves the history snapshot for the final response', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'ci-drain-snapshot-'));
    process.env.CODEINTEL_HOME = join(dir,'state');
    t.after(() => rmSync(dir,{recursive:true,force:true}));
    const job = enqueueJob(dir,'fixture',{});
    assert.ok(hasPendingJobs());
    cancelStoredJob(dir,job.jobId);
    assert.equal(hasPendingJobs(),false);
    const queries = [];
    const prepare = DatabaseSync.prototype.prepare;
    const spy = t.mock.method(DatabaseSync.prototype,'prepare',function(sql) { queries.push(sql); return prepare.call(this,sql); });
    try {
        const result = await runDrain({idleMs:250});
        assert.equal(result.snapshot.counts.cancelled,1);
        assert.equal(queries.filter(sql => /GROUP BY status/i.test(sql)).length,1);
        const probes = queries.filter(sql => /SELECT 1 FROM jobs WHERE status IN/i.test(sql));
        assert.ok(probes.length >= 2);
        const db = openCoordinatorDb();
        try {
            assert.match(db.prepare('EXPLAIN QUERY PLAN '+probes[0]).all().map(row=>row.detail).join(' '), /SEARCH.*INDEX.*status/i);
        } finally { db.close(); }
    } finally { spy.mock.restore(); }
});
