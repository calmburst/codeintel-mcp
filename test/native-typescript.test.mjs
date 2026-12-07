import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runTsc } from '../src/checks/runners/staticRunners.mjs';

test('the project TypeScript 7 compiler reports a diagnostic in an .mts file', async t => {
    const root = mkdtempSync(fileURLToPath(new URL('./ts7-fixture-', import.meta.url)));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    writeFileSync(join(root, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true }, files: ['example.mts'] }));
    writeFileSync(join(root, 'example.mts'), '// Модуль\nexport const value: number = "text";\n');
    const result = await runTsc(root, 'example.mts');
    assert.equal(result.available, true);
    assert.equal(result.version, '7.0.2');
    assert.ok(result.diagnostics.some(d => d.code === 'TS2322' && d.range.start.line === 1), JSON.stringify(result));
});
