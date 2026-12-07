import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ts from 'typescript-parser';
import { DEFAULTS } from '../src/core/config.mjs';
import { parse } from '../src/index/parser.mjs';
import { langOf, walk } from '../src/index/walker.mjs';
import { chunkFileIter } from '../src/index/chunker.mjs';

test('default language map covers module TS and common project text while rejecting binaries', () => {
    for (const path of [
        'types.MTS',
        'module.cts',
        'styles.css',
        'mail.eta',
        'README.md',
        'config.json',
        'deploy.yaml',
        'script.sh',
        'routes.tsv',
        'Dockerfile',
        'Makefile',
        '.gitignore',
        '.env.example',
    ]) {
        assert.ok(langOf(DEFAULTS, path), `${path} should be indexable`);
    }
    assert.equal(langOf(DEFAULTS, 'logo.png'), null);
    assert.equal(langOf(DEFAULTS, 'favicon.ico'), null);
    assert.equal(langOf(DEFAULTS, '.env'), null, 'runtime secrets are not admitted implicitly');
});

test('blacklist is case-insensitive on Windows-style project trees', () => {
    const root = mkdtempSync(join(tmpdir(), 'ci-text-types-'));
    try {
        mkdirSync(join(root, 'Logs'));
        mkdirSync(join(root, 'Source'));
        writeFileSync(join(root, 'Logs', 'noise.mjs'), 'export const noise = true;\n');
        writeFileSync(join(root, 'Source', 'keep.mjs'), 'export const keep = true;\n');
        const files = walk(root, { ...DEFAULTS, blacklist: [...DEFAULTS.blacklist] });
        assert.deepEqual(files.map((file) => file.rel), ['Source/keep.mjs']);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test('.mts/.cts use the TypeScript parser mode rather than JavaScript mode', () => {
    const mts = parse('types.mts', 'export const answer: number = 42;\n');
    const cts = parse('types.cts', 'export const answer: number = 42;\n');
    assert.equal(mts.native.scriptKind, ts.ScriptKind.TS);
    assert.equal(cts.native.scriptKind, ts.ScriptKind.TS);
});

test('generic minified one-line content is fully covered by bounded overlapping chunks', () => {
    const raw = `{"payload":"${'abcdef'.repeat(2200)}"}`;
    const parsed = parse('fixture.json', raw);
    const iterator = chunkFileIter('fixture.json', raw, parsed, {
        subChunk: { minChars: 1200, windowLines: 24, strideLines: 14, windowChars: 4800, strideChars: 3000, maxWindowsPerFile: 2048 },
    });
    assert.equal(typeof iterator.next, 'function', 'generic production path is lazy');
    const chunks = [...iterator];
    assert.ok(chunks.length > 2);
    assert.ok(chunks.every((chunk) => chunk.content.length <= 4800));
    assert.ok(chunks.every((chunk) => chunk.kind === 'file'), 'generic chunks must not be duplicated as vector-only windows');
    assert.equal(chunks[0].start_line, 1);
    assert.equal(chunks.at(-1).end_line, 1);
    const recovered = chunks.reduce((text, chunk, index) => text + chunk.content.slice(index ? 256 : 0), '');
    assert.equal(recovered, raw);
});
