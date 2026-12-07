import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const HOME = mkdtempSync(join(tmpdir(), 'ci-home-context-v2-'));
process.env.CODEINTEL_HOME = HOME;

const { main } = await import('../src/cli.mjs');
const { loadConfig } = await import('../src/core/config.mjs');
const { projectConfigPath } = await import('../src/core/paths.mjs');
const { openDb, openIndexDb } = await import('../src/core/db.mjs');
const { reindex } = await import('../src/index/indexer.mjs');
const { buildChunkWriter, embedPending } = await import('../src/search/chunkPipeline.mjs');
const { ensureCoverageTable } = await import('../src/checks/coverage.mjs');
const { contextPack } = await import('../src/structural/contextPack.mjs');
const { affectedPlan } = await import('../src/agent/affectedPlan.mjs');
const { doctor } = await import('../src/agent/doctor.mjs');
const { changePack } = await import('../src/agent/changePack.mjs');
const { changedFiles } = await import('../src/commands/agentCmd.mjs');
const { registerCheckCommands } = await import('../src/commands/checkCmd.mjs');

function write(root, rel, content) {
    const abs = join(root, rel);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, content);
}

function git(root, args) {
    const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', windowsHide: true });
    assert.equal(result.status, 0, result.stderr || `git ${args.join(' ')}`);
    return result.stdout || '';
}

async function fixture() {
    const root = mkdtempSync(join(tmpdir(), 'ci-context-v2-'));
    write(root, '.gitignore', '.codeintel/\n.code-review-graph/\ndebug_logs/\n');
    write(root, 'a.mjs', 'export function shared(v) {\n  return depA(v) + 1;\n}\nexport function depA(v) { return v; }\nexport function callerA() { return shared(1); }\n');
    write(root, 'b.mjs', 'export function shared(v) {\n  return depB(v) + 2;\n}\nexport function depB(v) { return v * 2; }\nexport function callerB() { return shared(2); }\n');
    write(root, 'test/a.test.mjs', "import { shared } from '../a.mjs';\nexport const a = shared(1);\n");
    write(root, 'test/b.test.mjs', "import { shared } from '../b.mjs';\nexport const b = shared(2);\n");
    write(root, 'empty.mjs', '');
    write(root, 'debug_logs/hidden.mjs', 'export const hidden = true;\n');
    write(root, 'tmp/blacklisted.mjs', 'export const hiddenByConfig = true;\n');
    git(root, ['init']);
    git(root, ['add', '.']);
    git(root, ['-c', 'user.name=CodeIntel Test', '-c', 'user.email=codeintel@example.invalid', 'commit', '-m', 'fixture']);
    await main(['init', '--root', root]);
    writeFileSync(projectConfigPath(root), JSON.stringify({ embedder: 'hash' }));
    const cfg = loadConfig(root);
    reindex(root, cfg, { onChangedFile: buildChunkWriter(cfg) });

    const graphDir = join(root, '.code-review-graph');
    mkdirSync(graphDir, { recursive: true });
    const graph = openDb(join(graphDir, 'graph.db'), { create: true, vec: false });
    graph.exec(`CREATE TABLE nodes (
      id INTEGER PRIMARY KEY, kind TEXT, name TEXT, qualified_name TEXT UNIQUE, file_path TEXT,
      line_start INTEGER, line_end INTEGER, language TEXT, parent_name TEXT, params TEXT,
      return_type TEXT, modifiers TEXT, is_test INTEGER, file_hash TEXT, extra TEXT, updated_at REAL
    );
    CREATE TABLE edges (
      id INTEGER PRIMARY KEY, kind TEXT, source_qualified TEXT, target_qualified TEXT,
      file_path TEXT, line INTEGER, extra TEXT, confidence REAL, confidence_tier TEXT, updated_at REAL
    );`);
    const node = graph.prepare('INSERT INTO nodes(kind,name,qualified_name,file_path,line_start,updated_at) VALUES(?,?,?,?,?,?)');
    const nodes = [
        ['Function', 'shared', 'a.mjs::shared', join(root, 'a.mjs'), 1],
        ['Function', 'shared', 'b.mjs::shared', join(root, 'b.mjs'), 1],
        ['Function', 'callerA', 'a.mjs::callerA', join(root, 'a.mjs'), 5],
        ['Function', 'callerB', 'b.mjs::callerB', join(root, 'b.mjs'), 5],
        ['Function', 'depA', 'a.mjs::depA', join(root, 'a.mjs'), 4],
        ['Function', 'depB', 'b.mjs::depB', join(root, 'b.mjs'), 4],
    ];
    for (const item of nodes) node.run(...item, Date.now());
    const edge = graph.prepare("INSERT INTO edges(kind,source_qualified,target_qualified,file_path,updated_at) VALUES('CALLS',?,?,?,?)");
    edge.run('a.mjs::callerA', 'a.mjs::shared', join(root, 'a.mjs'), Date.now());
    edge.run('b.mjs::callerB', 'b.mjs::shared', join(root, 'b.mjs'), Date.now());
    edge.run('a.mjs::shared', 'a.mjs::depA', join(root, 'a.mjs'), Date.now());
    edge.run('b.mjs::shared', 'b.mjs::depB', join(root, 'b.mjs'), Date.now());
    graph.close();

    const db = openIndexDb(root, { embedDim: cfg.embedDim });
    ensureCoverageTable(db);
    const cov = db.prepare('INSERT INTO coverage_matrix(test_file,covered_path,covered_fn,updated_at) VALUES(?,?,?,?)');
    cov.run('test/a.test.mjs', 'a.mjs', 'shared', Date.now());
    cov.run('test/b.test.mjs', 'b.mjs', 'shared', Date.now());
    db.close();
    return { root, cfg };
}

test('context_pack scopes every section to a qualified definition and preserves the single API', async () => {
    const { root, cfg } = await fixture();
    const pack = await contextPack(root, cfg, {
        symbol: 'shared',
        file: 'a.mjs',
        mode: 'compact',
        sections: ['definition', 'callers', 'callees', 'coveringTests'],
    });
    assert.equal(pack.identity.file, 'a.mjs');
    assert.equal(pack.sections.definition.locations.length, 1);
    assert.deepEqual(pack.sections.callers.callers.map((item) => item.symbol), ['callerA']);
    assert.deepEqual(pack.sections.callees.callees.map((item) => item.symbol), ['depA']);
    assert.deepEqual(pack.sections.coveringTests, ['test/a.test.mjs']);
    assert.doesNotMatch(pack.sections.definition.body, /depB/);
    rmSync(root, { recursive: true, force: true });
});

test('context_pack batches compact packets, honors sections and a total character budget', async () => {
    const { root, cfg } = await fixture();
    const result = await contextPack(root, cfg, {
        symbols: [{ name: 'shared', file: 'a.mjs' }, { name: 'shared', file: 'b.mjs' }],
        mode: 'compact',
        sections: ['definition'],
        budget_chars: 4000,
    });
    assert.equal(result.count, 2);
    assert.equal(result.packs.length, 2);
    assert.deepEqual(result.packs.map((pack) => pack.identity.file), ['a.mjs', 'b.mjs']);
    assert.ok(JSON.stringify(result).length <= 4000, 'batch stays inside budget_chars');
    assert.deepEqual(Object.keys(result.packs[0].sections).filter((key) => !key.endsWith('Meta')), ['definition']);
    rmSync(root, { recursive: true, force: true });
});

test('affectedPlan is read-only and returns per-test reasons including qualified coverage', async () => {
    const { root, cfg } = await fixture();
    const plan = affectedPlan(root, cfg, { changedFiles: ['a.mjs'], changedSymbols: [{ name: 'shared', file: 'a.mjs' }] });
    assert.equal(plan.readOnly, true);
    assert.equal(plan.launched, false);
    assert.ok(plan.serverTests.includes('test/a.test.mjs'));
    assert.ok(!plan.serverTests.includes('test/b.test.mjs'));
    assert.ok(plan.reasons['test/a.test.mjs'].some((reason) => reason.via === 'coverage-symbol'));
    rmSync(root, { recursive: true, force: true });
});

test('doctor explains exclusions, zero chunks, pending embeddings, symbol miss and graph state', async () => {
    const { root, cfg } = await fixture();
    const excluded = await doctor(root, cfg, { file: 'debug_logs/hidden.mjs' });
    assert.ok(excluded.explanations.some((item) => item.code === 'excluded'));
    const blacklisted = await doctor(root, cfg, { file: 'tmp/blacklisted.mjs' });
    assert.ok(blacklisted.explanations.some((item) => item.code === 'excluded'));
    assert.ok(blacklisted.file.exclusion.blacklist.length > 0, 'doctor names the blacklist rule without a full-repo walk');
    const empty = await doctor(root, cfg, { file: 'empty.mjs' });
    assert.ok(empty.explanations.some((item) => item.code === 'zero-chunks'));
    await embedPending(root, cfg);
    const db = openIndexDb(root, { embedDim: cfg.embedDim });
    db.prepare("UPDATE chunks SET embedder_version='stale:model' WHERE chunk_id=(SELECT c.chunk_id FROM chunks c JOIN files f ON f.file_id=c.file_id WHERE f.path='a.mjs' LIMIT 1)").run();
    db.close();
    const pending = await doctor(root, cfg, { file: 'a.mjs', symbol: 'missing' });
    assert.equal(pending.index.mode, 'hybrid-partial');
    assert.ok(pending.file.embeddingVersionMismatch >= 1);
    assert.ok(pending.explanations.some((item) => item.code === 'pending-embeddings'));
    assert.ok(pending.explanations.find((item) => item.code === 'pending-embeddings').versionMismatch >= 1);
    assert.ok(pending.explanations.some((item) => item.code === 'symbol-not-found'));
    assert.equal(typeof pending.graph.nodes, 'number');
    rmSync(root, { recursive: true, force: true });
});

test('changePack reads an uncommitted scope and composes symbols, impact, tests, clone/index/check state', async () => {
    const { root, cfg } = await fixture();
    await embedPending(root, cfg);
    write(root, 'a.mjs', 'export function shared(v, bonus = 10) {\n  return depA(v) + bonus;\n}\nexport function depA(v) { return v; }\nexport function callerA() { return shared(1); }\n');
    const pack = await changePack(root, cfg, { scope: 'uncommitted' });
    assert.equal(pack.readOnly, true);
    assert.deepEqual(pack.changedFiles, ['a.mjs']);
    assert.ok(pack.changedSymbols.some((ref) => ref.name === 'shared' && ref.file === 'a.mjs'));
    assert.ok(pack.affected.serverTests.includes('test/a.test.mjs'));
    assert.ok(pack.affected.reasons['test/a.test.mjs'].length > 0);
    assert.equal(pack.impact[0].file, 'a.mjs');
    assert.ok('mode' in pack.index);
    assert.ok(Array.isArray(pack.cloneHints));
    assert.ok(pack.contractChanges.signatureChanged.some((item) => item.name === 'shared'));
    assert.equal(pack.budget.truncated, false);
    assert.ok('stale' in pack.checks);
    const bounded = await changePack(root, cfg, { scope: 'uncommitted', budgetChars: 2000 });
    assert.ok(JSON.stringify(bounded).length <= bounded.budget.limit, 'change_pack stays inside budgetChars');
    assert.equal(bounded.budget.truncated, bounded.budget.original > bounded.budget.limit);
    rmSync(root, { recursive: true, force: true });
});

test('changePack staged scope reads the index after-image and recognizes exported arrow contracts', async () => {
    const { root, cfg } = await fixture();
    write(root, 'a.mjs', 'export function shared(v) {\n  return depA(v) + 1;\n}\nexport function depA(v) { return v; }\nexport function callerA() { return shared(1); }\nexport const stagedApi = (value) => value + 1;\n');
    git(root, ['add', 'a.mjs']);
    write(root, 'a.mjs', 'export function shared(v) { return v; }\nexport const diskOnly = (value) => value + 99;\n');

    const pack = await changePack(root, cfg, { scope: 'staged', budgetChars: 100_000 });
    assert.deepEqual(pack.changedFiles, ['a.mjs']);
    assert.ok(pack.changedSymbols.some((ref) => ref.name === 'stagedApi'));
    assert.ok(!pack.changedSymbols.some((ref) => ref.name === 'diskOnly'));
    assert.ok(pack.contractChanges.added.some((item) => item.name === 'stagedApi' && item.kind === 'function'));
    assert.ok(!pack.contractChanges.added.some((item) => item.name === 'diskOnly'));
    assert.equal(pack.snapshotConsistency.consistent, false);
    assert.ok(pack.snapshotConsistency.files.some((item) => item.file === 'a.mjs' && item.reason === 'content-mismatch'));
    rmSync(root, { recursive: true, force: true });
});

test('changePack staged deletion keeps removed definitions even when disk has a replacement', async () => {
    const { root, cfg } = await fixture();
    rmSync(join(root, 'a.mjs'));
    git(root, ['add', '-A']);
    write(root, 'a.mjs', 'export function diskOnly() { return 99; }\n');

    const pack = await changePack(root, cfg, { scope: 'staged', budgetChars: 100_000 });
    assert.deepEqual(pack.changedFiles, ['a.mjs']);
    assert.ok(pack.changedSymbols.some((ref) => ref.name === 'shared' && ref.file === 'a.mjs'));
    assert.ok(pack.changedSymbols.some((ref) => ref.name === 'depA' && ref.file === 'a.mjs'));
    assert.ok(!pack.changedSymbols.some((ref) => ref.name === 'diskOnly'));
    assert.ok(pack.contractChanges.removed.some((item) => item.name === 'shared'));
    rmSync(root, { recursive: true, force: true });
});

test('changePack range reads the right ref after-image instead of the working tree', async () => {
    const { root, cfg } = await fixture();
    const base = git(root, ['rev-parse', 'HEAD']).trim();
    write(root, 'a.mjs', 'export function shared(v) {\n  return depA(v) + 1;\n}\nexport function depA(v) { return v; }\nexport function callerA() { return shared(1); }\nexport const rangeApi = (value) => value + 2;\n');
    git(root, ['add', 'a.mjs']);
    git(root, ['-c', 'user.name=CodeIntel Test', '-c', 'user.email=codeintel@example.invalid', 'commit', '-m', 'range fixture']);
    const head = git(root, ['rev-parse', 'HEAD']).trim();
    write(root, 'a.mjs', 'export function shared(v) { return v; }\nexport const diskOnly = (value) => value + 99;\n');

    const pack = await changePack(root, cfg, { range: `${base}..${head}`, budgetChars: 100_000 });
    assert.equal(pack.scope, 'range');
    assert.equal(pack.range, `${base}..${head}`);
    assert.ok(pack.changedSymbols.some((ref) => ref.name === 'rangeApi'));
    assert.ok(!pack.changedSymbols.some((ref) => ref.name === 'diskOnly'));
    assert.ok(pack.contractChanges.added.some((item) => item.name === 'rangeApi'));
    assert.ok(!pack.contractChanges.added.some((item) => item.name === 'diskOnly'));
    rmSync(root, { recursive: true, force: true });
});

test('changePack derives TS contracts from AST headers, public aliases and exported classes only', async () => {
    const { root, cfg } = await fixture();
    const wideBefore = Array(36).fill('string').join(' | ');
    const wideAfter = Array(36).fill('number').join(' | ');
    const bulkBefore = Array.from({ length: 20 }, (_, i) => `export function bulk${i}<T extends string>(value: T): Promise<${wideBefore}> { return Promise.resolve(value); }`).join('\n');
    const bulkAfter = Array.from({ length: 20 }, (_, i) => `export function bulk${i}<T extends number>(value: T): Promise<${wideAfter}> { return Promise.resolve(value); }`).join('\n');
    const before = `export async function typed<T extends string>(value: T): Promise<string> { return value; }
class Internal {
  visible(value: string): string { return value; }
  private privateOnly(value: string): string { return value; }
  protected protectedOnly(value: string): string { return value; }
  #secret(value: string): string { return value; }
  _legacy(value: string): string { return value; }
}
export class PublicApi {
  public async run<T extends string>(value: T): Promise<string> { return value; }
  private privateApi(value: string): string { return value; }
  protected protectedApi(value: string): string { return value; }
  #secretApi(value: string): string { return value; }
  _legacyApi(value: string): string { return value; }
}
function local<T extends string>(value: T): T { return value; }
export { local as oldAlias };
export function overloaded(value: string): string;
export function overloaded(value: number): number;
export function overloaded(value: string | number): string | number { return value; }
${bulkBefore}
`;
    const after = `export async function typed<T extends number>(value: T): Promise<number> { return value; }
class Internal {
  visible(value: number): number { return value; }
  private privateOnly(value: number): number { return value; }
  protected protectedOnly(value: number): number { return value; }
  #secret(value: number): number { return value; }
  _legacy(value: number): number { return value; }
}
export class PublicApi {
  public async run<T extends number>(value: T): Promise<number> { return value; }
  private privateApi(value: number): number { return value; }
  protected protectedApi(value: number): number { return value; }
  #secretApi(value: number): number { return value; }
  _legacyApi(value: number): number { return value; }
}
function local<T extends string>(value: T): T { return value; }
export { local as newAlias };
export function overloaded(value: string): boolean;
export function overloaded(value: number): number;
export function overloaded(value: string | number): string | number { return value; }
${bulkAfter}
`;
    write(root, 'typed.ts', before);
    write(root, 'nested.py', 'def outer():\n    def inner(value):\n        return value\n    return inner(1)\n');
    git(root, ['add', 'typed.ts', 'nested.py']);
    git(root, ['-c', 'user.name=CodeIntel Test', '-c', 'user.email=codeintel@example.invalid', 'commit', '-m', 'typed contract base']);
    write(root, 'typed.ts', after);
    write(root, 'nested.py', 'def outer():\n    def inner(value, extra=1):\n        return value\n    return inner(1)\n');
    git(root, ['add', 'typed.ts', 'nested.py']);

    const db = openIndexDb(root, { embedDim: cfg.embedDim });
    const coverage = db.prepare('INSERT INTO coverage_matrix(test_file,covered_path,covered_fn,updated_at) VALUES(?,?,?,?)');
    for (let i = 0; i < 40; i += 1) coverage.run(`apps/web/test/${'long-path-'.repeat(8)}${i}.test.ts`, 'typed.ts', 'typed', Date.now());
    db.close();

    const pack = await changePack(root, cfg, { scope: 'staged', maxSymbols: 100, budgetChars: 500_000 });
    const typed = pack.contractChanges.signatureChanged.find((item) => item.name === 'typed');
    assert.ok(typed);
    assert.match(typed.before, /export async function typed<T extends string>/);
    assert.match(typed.before, /Promise<string>/);
    assert.match(typed.after, /export async function typed<T extends number>/);
    assert.match(typed.after, /Promise<number>/);
    const run = pack.contractChanges.signatureChanged.find((item) => item.name === 'run');
    assert.ok(run);
    assert.equal(run.trail, 'class PublicApi');
    assert.match(run.after, /public async run<T extends number>/);
    assert.ok(pack.contractChanges.removed.some((item) => item.name === 'oldAlias'));
    assert.ok(pack.contractChanges.added.some((item) => item.name === 'newAlias'));
    const overloaded = pack.contractChanges.signatureChanged.find((item) => item.name === 'overloaded');
    assert.ok(overloaded);
    assert.match(overloaded.before, /overloaded\(value: string\): string/);
    assert.match(overloaded.before, /overloaded\(value: number\): number/);
    assert.match(overloaded.before, /overloaded\(value: string \| number\): string \| number/);
    assert.match(overloaded.after, /overloaded\(value: string\): boolean/);
    for (const privateName of ['visible', 'privateOnly', 'protectedOnly', '#secret', '_legacy', 'privateApi', 'protectedApi', '#secretApi', '_legacyApi', 'inner']) {
        assert.ok(!pack.contractChanges.signatureChanged.some((item) => item.name === privateName), `${privateName} is not a public contract`);
    }
    assert.equal(pack.snapshotConsistency.consistent, false);
    assert.ok(pack.snapshotConsistency.files.some((item) => item.file === 'typed.ts' && item.reason === 'missing-in-index'));
    assert.equal(pack.snapshotConsistency.sections.cloneHints, 'filtered-to-consistent-files');
    assert.ok(!pack.cloneHints.some((hint) => hint.identity.file === 'typed.ts'));
    assert.equal(pack.budget.used, JSON.stringify(pack).length, 'full branch measures the final packet including budget metadata');

    const bounded = await changePack(root, cfg, { scope: 'staged', maxSymbols: 100, budgetChars: 2000 });
    assert.ok(JSON.stringify(bounded).length <= bounded.budget.limit, 'summary with large contracts and vitest arrays honors the hard budget');
    assert.equal(bounded.budget.used, JSON.stringify(bounded).length);
    assert.equal(bounded.snapshotConsistency.degraded, true);
    rmSync(root, { recursive: true, force: true });
});

test('changePack rename scope carries both old and new paths into affected and impact context', async () => {
    const { root, cfg } = await fixture();
    git(root, ['mv', 'a.mjs', 'renamed-a.mjs']);

    const pack = await changePack(root, cfg, { scope: 'staged', budgetChars: 100_000 });
    assert.deepEqual(pack.changedFiles, ['a.mjs', 'renamed-a.mjs']);
    assert.deepEqual(pack.affected.changedFiles, ['a.mjs', 'renamed-a.mjs']);
    assert.deepEqual(pack.impact.map((item) => item.file), ['a.mjs', 'renamed-a.mjs']);
    assert.ok(pack.changedSymbols.some((item) => item.file === 'a.mjs' && item.name === 'shared'));
    assert.ok(pack.changedSymbols.some((item) => item.file === 'renamed-a.mjs' && item.name === 'shared'));
    rmSync(root, { recursive: true, force: true });
});

test('affected-plan git resolver fails loudly and preserves NUL-delimited non-ASCII rename paths', async () => {
    const { root } = await fixture();
    assert.throws(
        () => changedFiles(root, { scope: 'range', range: 'definitely-missing-ref..HEAD' }),
        /git .*definitely-missing-ref/i,
    );
    const commands = new Map();
    registerCheckCommands((name, spec) => commands.set(name, spec));
    assert.throws(
        () => commands.get('check_run').run({ root, opts: { base: 'definitely-missing-ref' } }),
        /git .*definitely-missing-ref/i,
        'L2 check_run must use the same checked git resolver',
    );

    write(root, 'старое имя.mjs', 'export const value = 1;\n');
    git(root, ['add', 'старое имя.mjs']);
    git(root, ['-c', 'user.name=CodeIntel Test', '-c', 'user.email=codeintel@example.invalid', 'commit', '-m', 'unicode path base']);
    git(root, ['mv', 'старое имя.mjs', 'новое имя.mjs']);
    assert.deepEqual(changedFiles(root, { scope: 'staged' }), ['старое имя.mjs', 'новое имя.mjs']);
    rmSync(root, { recursive: true, force: true });
});

test('semantic neighbor identity uses symbol line and round-trips for decorated Python', async () => {
    const { root, cfg } = await fixture();
    write(root, 'decorated.py', `def passthrough(fn):
    return fn

def anchor(value):
    return value + 1

@passthrough
def decorated(value):
    return value + 2
`);
    reindex(root, cfg, { onChangedFile: buildChunkWriter(cfg) });
    await embedPending(root, cfg);
    const neighbors = await contextPack(root, cfg, {
        symbol: { name: 'anchor', file: 'decorated.py', kind: 'function', line: 4 },
        sections: ['semanticNeighbors'],
        k: 50,
    });
    const decorated = neighbors.sections.semanticNeighbors.find((item) => item.symbol === 'decorated');
    assert.ok(decorated, 'decorated function is present in the bounded candidate set');
    assert.equal(decorated.identity.line, 8, 'identity points at def, not the decorator chunk start');
    const roundTrip = await contextPack(root, cfg, { symbol: decorated.identity, sections: ['definition'] });
    assert.equal(roundTrip.resolution.found, true);
    assert.match(roundTrip.sections.definition.body, /def decorated/);
    rmSync(root, { recursive: true, force: true });
});

test('changePack marks every maxFiles-derived section partial instead of claiming complete consistency', async () => {
    const { root, cfg } = await fixture();
    for (let i = 0; i < 21; i++) write(root, `new-${String(i).padStart(2, '0')}.mjs`, `export function fn${i}() { return ${i}; }\n`);
    const pack = await changePack(root, cfg, { scope: 'uncommitted', maxFiles: 20, budgetChars: 200_000 });
    assert.equal(pack.analysis.complete, false);
    assert.equal(pack.analysis.omittedCount, 1);
    assert.equal(pack.snapshotConsistency.complete, false);
    assert.equal(pack.snapshotConsistency.consistent, false);
    assert.equal(pack.contractChanges.complete, false);
    assert.equal(pack.contractChanges.truncated, true);
    assert.equal(pack.changedSymbolsTruncated, true);
    assert.equal(pack.parseFailuresComplete, false);
    assert.equal(pack.affected.complete, false);
    assert.equal(pack.affected.inconclusive, true);
    rmSync(root, { recursive: true, force: true });
});

test('changePack sees interface members, public class fields/arrow properties and anonymous default API', async () => {
    const { root, cfg } = await fixture();
    const base = `export interface Api { value: string; run(input: string): string; }
export class Service {
  public value: string = 'old';
  public handler = (input: string): string => input;
}
export default function (input: string): string { return input; }
`;
    write(root, 'contracts.ts', base);
    git(root, ['add', 'contracts.ts']);
    git(root, ['-c', 'user.name=CodeIntel Test', '-c', 'user.email=codeintel@example.invalid', 'commit', '-m', 'contract base']);
    // Test the interface property and method independently; either change must alter Api.
    for (const [before, after] of [['value: string;', 'value: number;'], ['run(input: string): string;', 'run(input: number): number;']]) {
        write(root, 'contracts.ts', base.replace(before, after));
        git(root, ['add', 'contracts.ts']);
        const pack = await changePack(root, cfg, { scope: 'staged', maxSymbols: 100, budgetChars: 200_000 });
        const change = pack.contractChanges.signatureChanged.find(item => item.name === 'Api');
        assert.ok(change);
        assert.ok(change.before.includes(before.slice(0, -1)) && change.after.includes(after.slice(0, -1)));
    }
    write(root, 'contracts.ts', base.replace("public value: string = 'old'", 'public value: number = 1')
        .replaceAll('(input: string): string => input', '(input: number): number => input')
        .replace('function (input: string): string', 'function (input: number): number'));
    git(root, ['add', 'contracts.ts']);
    const pack = await changePack(root, cfg, { scope: 'staged', maxSymbols: 100, budgetChars: 200_000 });
    for (const [name, trail] of [['value', 'class Service'], ['handler', 'class Service'], ['default', null]]) {
        assert.ok(pack.contractChanges.signatureChanged.some(item => item.name === name && item.trail === trail), `${trail}.${name} contract must change`);
    }
    rmSync(root, { recursive: true, force: true });
});

test('hard budgets are exact and qualified kind/line misses never resolve to a sibling', async () => {
    const { root, cfg } = await fixture();
    const longMiss = await contextPack(root, cfg, {
        symbol: 'x'.repeat(2000),
        file: 'a.mjs',
        kind: 'method',
        line: 999,
        budget_chars: 128,
    });
    assert.ok(JSON.stringify(longMiss).length <= 128);
    assert.equal(longMiss.budget.used, JSON.stringify(longMiss).length);
    for (const budget of [797, 1071]) {
        const boundary = await contextPack(root, cfg, { symbol: 'shared', file: 'a.mjs', budget_chars: budget });
        assert.ok(JSON.stringify(boundary).length <= budget, `fixed-point budget metadata must fit ${budget}`);
        assert.equal(boundary.budget.used, JSON.stringify(boundary).length);
    }
    await assert.rejects(() => contextPack(root, cfg, { symbol: 'shared', budget_chars: 127 }), /budget_chars/);

    const strict = await contextPack(root, cfg, { symbol: 'shared', file: 'a.mjs', kind: 'method', line: 999, sections: ['definition'] });
    assert.equal(strict.resolution.found, false);
    assert.equal(strict.resolution.exactKind, false);
    assert.equal(strict.resolution.exactLine, false);
    assert.deepEqual(strict.sections.definition.locations, []);

    write(root, 'dupes.mjs', 'export function twin() { return 1; }\nexport function twin() { return 2; }\n');
    reindex(root, cfg, { onChangedFile: buildChunkWriter(cfg) });
    await embedPending(root, cfg);
    const db = openIndexDb(root, { embedDim: cfg.embedDim });
    const second = db.prepare("SELECT s.start_line AS line,s.end_line AS endLine FROM symbols s JOIN files f ON f.file_id=s.file_id WHERE f.path='dupes.mjs' AND s.name='twin' ORDER BY s.start_line DESC LIMIT 1").get();
    const chunk = db.prepare("SELECT c.chunk_id FROM chunks c JOIN files f ON f.file_id=c.file_id WHERE f.path='dupes.mjs' AND c.symbol_name='twin' AND c.end_line=? ORDER BY c.start_line DESC LIMIT 1").get(second.endLine);
    db.prepare('DELETE FROM vec_chunks WHERE chunk_id=?').run(chunk.chunk_id);
    db.close();
    const exactPack = await contextPack(root, cfg, {
        symbol: { name: 'twin', file: 'dupes.mjs', kind: 'function', line: second.line },
        sections: ['definition', 'semanticNeighbors'],
    });
    assert.match(exactPack.sections.definition.body, /return 2/);
    assert.doesNotMatch(exactPack.sections.definition.body, /return 1/);
    assert.deepEqual(exactPack.sections.semanticNeighbors, { note: 'qualified symbol не имеет эмбеддинга' });
    const diagnosed = await doctor(root, cfg, { symbol: { name: 'twin', file: 'dupes.mjs', kind: 'function', line: second.line } });
    assert.equal(diagnosed.symbol.definitions.length, 1);
    assert.equal(diagnosed.symbol.chunks.length, 1);
    assert.equal(diagnosed.symbol.chunks[0].embedded, false);
    assert.ok(diagnosed.explanations.some((item) => item.code === 'symbol-without-embedding'));

    const bounded = await changePack(root, cfg, { scope: 'uncommitted', budgetChars: 128 });
    assert.ok(JSON.stringify(bounded).length <= 128);
    assert.equal(bounded.budget.used, JSON.stringify(bounded).length);
    await assert.rejects(() => changePack(root, cfg, { scope: 'uncommitted', budgetChars: 127 }), /budget_chars/);
    rmSync(root, { recursive: true, force: true });
});

test.after(() => rmSync(HOME, { recursive: true, force: true }));
