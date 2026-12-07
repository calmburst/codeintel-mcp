// Python-поддержка: символы/импорты/AST-чанки (lang/python.mjs) + интеграция реиндекса
// мини-Python-проекта (files/symbols/chunks/file_deps) + гибридный поиск. Offline 'hash'-эмбеддер.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const HOME = mkdtempSync(join(tmpdir(), 'ci-home-py-'));
process.env.CODEINTEL_HOME = HOME;

const { loadConfig } = await import('../src/core/config.mjs');
const { projectConfigPath } = await import('../src/core/paths.mjs');
const { openIndexDb } = await import('../src/core/db.mjs');
const { main } = await import('../src/cli.mjs');
const { reindex } = await import('../src/index/indexer.mjs');
const { parse, collectSymbols, collectImportSpecifiers, langFamily } = await import('../src/index/parser.mjs');
const { chunkFile } = await import('../src/index/chunker.mjs');
const { buildChunkWriter, embedPending } = await import('../src/search/chunkPipeline.mjs');
const { search } = await import('../src/search/hybrid.mjs');

const sym = (src) => collectSymbols(parse('mod.py', src));
const names = (src) => sym(src).map((s) => s.name);
const chunks = (src) => chunkFile('mod.py', src, parse('mod.py', src));

function tmpProject(files) {
    const root = mkdtempSync(join(tmpdir(), 'ci-py-'));
    for (const [rel, content] of Object.entries(files)) {
        const abs = join(root, rel);
        mkdirSync(join(abs, '..'), { recursive: true });
        writeFileSync(abs, content);
    }
    return root;
}
async function initHashProject(root) {
    await main(['init', '--root', root]);
    writeFileSync(projectConfigPath(root), JSON.stringify({ embedder: 'hash' }));
    return loadConfig(root);
}

test('langFamily: .py/.pyi → py, ts-семейство → ts, прочее → generic', () => {
    assert.equal(langFamily('a/b.py'), 'py');
    assert.equal(langFamily('stubs.pyi'), 'py');
    assert.equal(langFamily('x.ts'), 'ts');
    assert.equal(langFamily('x.mjs'), 'ts');
    assert.equal(langFamily('README.md'), 'generic');
});

test('символы: function/class/method/const + диапазоны строк', () => {
    const src = [
        'CONST_A = 1', // 1
        'def top_fn(a, b):', // 2
        '    return a + b', // 3
        '', // 4
        'class Wallet:', // 5
        '    rate = 0.9', // 6
        '    def deposit(self, amount):', // 7
        '        self.rate += amount', // 8
        '    async def fetch(self):', // 9
        '        return self.rate', // 10
    ].join('\n');
    const s = sym(src);
    const byName = Object.fromEntries(s.map((x) => [x.name, x]));
    assert.equal(byName.top_fn.kind, 'function');
    assert.equal(byName.Wallet.kind, 'class');
    assert.equal(byName.deposit.kind, 'method');
    assert.equal(byName.fetch.kind, 'method'); // async def
    assert.equal(byName.CONST_A.kind, 'const');
    assert.equal(byName.top_fn.startLine, 2);
    assert.equal(byName.top_fn.endLine, 3);
    assert.equal(byName.Wallet.startLine, 5);
    assert.equal(byName.Wallet.endLine, 10); // блок класса до последней строки метода
});

test('маскировка: def/class внутри строк и комментариев НЕ считается декларацией', () => {
    const src = [
        'def real_func(a, b):',
        '    """def fake_in_docstring(): pass"""',
        '    x = "class NotAClass:"',
        '    # def also_fake():',
        '    return a + b',
    ].join('\n');
    const n = names(src);
    assert.ok(n.includes('real_func'));
    assert.ok(!n.includes('fake_in_docstring'), 'def в docstring не символ');
    assert.ok(!n.includes('NotAClass'), 'class в строке не символ');
    assert.ok(!n.includes('also_fake'), 'def в комментарии не символ');
});

test('многострочная сигнатура: скобочная континуация — один символ, корректный диапазон', () => {
    const src = ['def multiline(', '    alpha,', '    beta,', '):', '    return alpha', ''].join('\n');
    const s = sym(src).find((x) => x.name === 'multiline');
    assert.ok(s, 'multiline распознан несмотря на перенос сигнатуры');
    assert.equal(s.startLine, 1);
    assert.equal(s.endLine, 5);
});

test('импорты: dotted/relative/aliased/from — module-спецификаторы', () => {
    const src = ['import os', 'import a.b.c as abc', 'from .sibling import thing', 'from ..pkg.mod import other', 'from typing import Any, Literal', 'import x.y, p.q as r'].join('\n');
    const specs = collectImportSpecifiers(parse('mod.py', src));
    for (const want of ['os', 'a.b.c', '.sibling', '..pkg.mod', 'typing', 'x.y', 'p.q']) {
        assert.ok(specs.includes(want), `ожидался спецификатор ${want}, получено: ${specs.join(', ')}`);
    }
});

test('чанки: function/method/class-header/file; тело метода НЕ в заголовке класса', () => {
    const src = [
        '"""Module docstring."""',
        'import os',
        '',
        '@dataclass',
        'class Config:',
        '    name: str = "x"',
        '    retries: int = 3',
        '    def validate(self):',
        '        return self.retries > 0',
        '',
        'def standalone(z):',
        '    return z * 2',
        '',
    ].join('\n');
    const cs = chunks(src);
    const byKind = {};
    for (const c of cs) byKind[c.kind] = (byKind[c.kind] || 0) + 1;
    assert.ok(byKind.class >= 1, 'есть class-header');
    assert.ok(byKind.method >= 1, 'есть method-чанк');
    assert.ok(byKind.function >= 1, 'есть function-чанк');
    assert.ok(byKind.file >= 1, 'есть module-preamble (docstring+import)');

    const cls = cs.find((c) => c.kind === 'class' && c.symbol_name === 'Config');
    assert.ok(cls.content.includes('name'), 'поле name в заголовке класса');
    assert.ok(cls.content.includes('retries'), 'поле retries в заголовке класса');
    assert.ok(cls.content.includes('@dataclass'), 'декоратор класса в заголовке');
    assert.ok(cls.content.includes('def validate'), 'сигнатура метода в заголовке');
    assert.ok(!cls.content.includes('return self.retries > 0'), 'тело метода НЕ в заголовке класса');

    const method = cs.find((c) => c.kind === 'method' && c.symbol_name === 'validate');
    assert.ok(method.content.includes('return self.retries > 0'), 'тело метода в method-чанке');
    assert.match(method.breadcrumb, /class Config/);

    const preamble = cs.find((c) => c.kind === 'file');
    assert.ok(preamble.content.includes('Module docstring'), 'docstring модуля в preamble');
});

test('декоратор+async: чанк функции включает строку декоратора', () => {
    const src = ['@app.task', 'async def fetch_data(url):', '    return await get(url)', ''].join('\n');
    const fn = chunks(src).find((c) => c.kind === 'function' && c.symbol_name === 'fetch_data');
    assert.ok(fn, 'fetch_data — function-чанк');
    assert.ok(fn.content.startsWith('@app.task'), 'декоратор включён в тело чанка');
    assert.match(fn.breadcrumb, /signature: fetch_data\(url\)/);
});

test('вложенный def: символ и отдельный чанк сохраняют parity с TS', () => {
    const src = ['def outer(x):', '    def inner(y):', '        return y', '    return inner(x)', ''].join('\n');
    const n = names(src);
    assert.ok(n.includes('outer') && n.includes('inner'), 'оба def — символы');
    const fnChunks = chunks(src).filter((c) => c.kind === 'function');
    assert.equal(fnChunks.length, 2, 'outer и inner получают function-чанки');
    assert.ok(fnChunks.some((chunk) => chunk.symbol_name === 'outer' && chunk.content.includes('def inner')));
    const inner = fnChunks.find((chunk) => chunk.symbol_name === 'inner');
    assert.ok(inner, 'inner доступен для собственного embedding/context_pack');
    assert.match(inner.breadcrumb, /function outer/);
});

test('интеграция: реиндекс Python-проекта → files/symbols/chunks > 0, file_deps резолвится', async () => {
    const root = tmpProject({
        'pkg/__init__.py': '',
        'pkg/util.py': 'def helper(value):\n    """Удваивает значение."""\n    return value * 2\n',
        'pkg/main.py': 'from .util import helper\n\n\ndef run(items):\n    return [helper(i) for i in items]\n',
        'pkg/abs_consumer.py': 'from pkg.util import helper\n\n\ndef consume(x):\n    return helper(x)\n',
    });
    const cfg = await initHashProject(root);
    const stats = reindex(root, cfg, { onChangedFile: buildChunkWriter(cfg) });
    assert.ok(stats.added >= 4, 'все .py файлы проиндексированы');

    const db = openIndexDb(root, { embedDim: cfg.embedDim });
    assert.ok(db.prepare("SELECT COUNT(*) c FROM files WHERE lang='py'").get().c >= 4, 'файлы с lang=py');
    assert.ok(db.prepare("SELECT COUNT(*) c FROM symbols WHERE name='helper'").get().c >= 1, 'символ helper');
    assert.ok(db.prepare("SELECT COUNT(*) c FROM chunks WHERE symbol_name='run'").get().c >= 1, 'чанк run');

    // file_deps: main.py (relative) и abs_consumer.py (absolute) → util.py
    const deps = db
        .prepare(
            `SELECT sf.path AS src, df.path AS dst FROM file_deps d
             JOIN files sf ON sf.file_id=d.src_file_id
             JOIN files df ON df.file_id=d.dst_file_id`,
        )
        .all();
    const edge = (s, d) => deps.some((e) => e.src === s && e.dst === d);
    assert.ok(edge('pkg/main.py', 'pkg/util.py'), 'relative import .util → util.py');
    assert.ok(edge('pkg/abs_consumer.py', 'pkg/util.py'), 'absolute import pkg.util → util.py');
    db.close();

    await embedPending(root, cfg);
    const r = await search(root, cfg, { query: 'helper удваивает значение' });
    assert.ok(r.results.some((x) => x.symbol === 'helper'), 'гибридный поиск находит helper');
    rmSync(root, { recursive: true, force: true });
});

// ── Регрессии по adversarial review (14 подтверждённых дефектов) ──────────

test('regression #9: backslash-перенос внутри строки не плодит фантомные символы', () => {
    // Валидный Python: одна строка-литерал doc (строки 1-3), затем z=2. Внутри — текст, похожий на def.
    const src = 'doc = "intro \\\ndef phantom(): pass \\\noutro"\nz = 2\n';
    const n = names(src);
    assert.ok(!n.includes('phantom'), 'содержимое строки не стало функцией');
    assert.ok(n.includes('doc') && n.includes('z'), 'оба const на месте');
});

test('regression #3: строковые дефолты сохраняются в сигнатуре (raw, не masked)', () => {
    const fn = chunks('def f(name="default", count=5, label="hi"):\n    return name\n').find((c) => c.symbol_name === 'f');
    assert.match(fn.breadcrumb, /signature: f\(name="default", count=5, label="hi"\)/);
    // несбалансированная скобка в строке-дефолте не ломает извлечение
    const g = chunks('def g(a=")"):\n    return a\n').find((c) => c.symbol_name === 'g');
    assert.match(g.breadcrumb, /signature: g\(a="\)"\)/);
});

test('regression #5: inline-body метод не утекает телом в class-header', () => {
    const cls = chunks('class A:\n    def m(self): return 1\n    def n(self):\n        return 2\n').find((c) => c.kind === 'class' && c.symbol_name === 'A');
    assert.ok(cls.content.includes('def m(self):'), 'сигнатура m в заголовке');
    assert.ok(!cls.content.includes('return 1'), 'тело m НЕ в заголовке класса');
});

test('regression #4: условные поля (if TYPE_CHECKING) не попадают в class-header как прямые', () => {
    const src = ['class Foo:', '    a: int = 1', '    if TYPE_CHECKING:', '        b: int = 2', '    d: int = 4', '    def m(self):', '        return self.a'].join('\n');
    const cls = chunks(src).find((c) => c.kind === 'class' && c.symbol_name === 'Foo');
    assert.ok(cls.content.includes('a: int = 1') && cls.content.includes('d: int = 4'), 'прямые поля a,d');
    assert.ok(!cls.content.includes('b: int = 2'), 'условное поле b исключено');
    assert.ok(!/if TYPE_CHECKING/.test(cls.content), 'compound-заголовок не в полях');
});

test('regression #11: def в class-level if/else не задваивается как метод класса', () => {
    const src = ['class Bar:', '    if FLAG:', '        def impl(self):', '            return 1', '    else:', '        def impl(self):', '            return 2'].join('\n');
    const cs = chunks(src);
    assert.equal(cs.filter((c) => c.kind === 'method' && c.symbol_name === 'impl').length, 0, 'условные def не method-чанки');
    const cls = cs.find((c) => c.kind === 'class' && c.symbol_name === 'Bar');
    assert.ok(!/def impl/.test(cls.content), 'impl не прямой метод в class-header');
});

test('regression #7: class-чанк end_line покрывает всё тело класса (parity с TS)', () => {
    const cls = chunks('class C:\n    x = 1\n    def m(self):\n        return 1\n').find((c) => c.kind === 'class' && c.symbol_name === 'C');
    assert.equal(cls.start_line, 1);
    assert.equal(cls.end_line, 4);
});

test('regression #8: f-string/bytes первой строкой тела не принимается за docstring', () => {
    const f = chunks("def f():\n    f'{x}'\n    return 1\n").find((c) => c.symbol_name === 'f');
    assert.ok(!/\/\/ doc:/.test(f.breadcrumb), 'нет ложного doc от f-string');
    const g = chunks('def g():\n    """real doc"""\n    return 1\n').find((c) => c.symbol_name === 'g');
    assert.match(g.breadcrumb, /doc: real doc/);
});

test('regression #10: over-indented комментарий не завышает endLine соседа', () => {
    const src = ['class C:', '    def a(self):', '        return 1', '            # over-indented stray', '    def b(self):', '        return 2'].join('\n');
    const a = sym(src).find((s) => s.name === 'a');
    assert.equal(a.endLine, 3, 'a кончается на 3, не захватывает строку 4');
});

test('regression #6: import a; import b — оба модуля извлекаются', () => {
    const specs = collectImportSpecifiers(parse('m.py', 'import a; import b\n'));
    assert.ok(specs.includes('a') && specs.includes('b'));
});

test('regression #2: from-import имени даёт комбинированный спецификатор подмодуля', () => {
    const rel = collectImportSpecifiers(parse('m.py', 'from . import submod\n'));
    assert.ok(rel.includes('.submod'), 'комбинированный .submod');
    assert.ok(rel.includes('.'), 'bare . (пакет/self-edge guard отсечёт)');
    const abs = collectImportSpecifiers(parse('m.py', 'from pkg import sub\n'));
    assert.ok(abs.includes('pkg.sub') && abs.includes('pkg'));
});

test('regression #2: from . import submod резолвится в submod.py, без self-edge', async () => {
    const root = tmpProject({ 'pkg/__init__.py': 'from . import submod\n', 'pkg/submod.py': 'def thing():\n    return 1\n' });
    const cfg = await initHashProject(root);
    reindex(root, cfg, { onChangedFile: buildChunkWriter(cfg) });
    const db = openIndexDb(root, { embedDim: cfg.embedDim });
    const deps = db
        .prepare('SELECT sf.path AS src, df.path AS dst FROM file_deps d JOIN files sf ON sf.file_id=d.src_file_id JOIN files df ON df.file_id=d.dst_file_id')
        .all();
    db.close();
    assert.ok(deps.some((e) => e.src === 'pkg/__init__.py' && e.dst === 'pkg/submod.py'), 'ребро __init__ → submod.py');
    assert.ok(!deps.some((e) => e.src === e.dst), 'нет self-edge');
    rmSync(root, { recursive: true, force: true });
});

test.after(() => rmSync(HOME, { recursive: true, force: true }));
