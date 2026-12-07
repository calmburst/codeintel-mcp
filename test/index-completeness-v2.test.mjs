import { test } from 'node:test';
import assert from 'node:assert/strict';

import { parse } from '../src/index/parser.mjs';
import { chunkFile } from '../src/index/chunker.mjs';

test('длинный leading JSDoc целиком и ровно один раз остаётся в non-window content', () => {
    const tail = 'UNIQUE_LONG_JSDOC_TAIL_TOKEN';
    const raw = `/**\n * ${'подробное описание '.repeat(30)}\n * ${tail}\n */\nexport function documentedWorker() { return 1; }\n`;
    const chunks = chunkFile('documented.mjs', raw, parse('documented.mjs', raw));
    const nonWindows = chunks.filter((chunk) => chunk.kind !== 'window');
    const declaration = nonWindows.find((chunk) => chunk.symbol_name === 'documentedWorker');

    assert.ok(declaration);
    assert.ok(declaration.content.includes(tail), 'tail после breadcrumb cap не потерян');
    assert.equal(nonWindows.filter((chunk) => chunk.content.includes(tail)).length, 1, 'JSDoc не дублируется по чанкам');
    assert.equal(nonWindows.reduce((count, chunk) => count + (chunk.content.match(/return 1/g)?.length || 0), 0), 1, 'тело декларации не попало в preamble');
});

test('Python class-level compound block индексируется residual-чанком с точным диапазоном', () => {
    const raw = [
        'class Registry:',
        '    if ENABLED:',
        '        register_hidden_backend()',
        '    def visible(self):',
        "        return 'visible'",
        '',
    ].join('\n');
    const chunks = chunkFile('registry.py', raw, parse('registry.py', raw));
    const residual = chunks.find((chunk) => chunk.kind === 'file' && chunk.content.includes('register_hidden_backend'));

    assert.ok(residual, 'compound body не потерян внутри synthetic class header');
    assert.equal(residual.start_line, 2);
    assert.equal(residual.end_line, 3);
    assert.equal(residual.content, '    if ENABLED:\n        register_hidden_backend()');
    assert.match(residual.breadcrumb, /class Registry > residual lines 2-3/);
    assert.ok(!residual.content.includes("return 'visible'"), 'method body остаётся только в method chunk');
    assert.equal(chunks.filter((chunk) => chunk.content.includes('register_hidden_backend')).length, 1, 'residual source не дублируется');
});
