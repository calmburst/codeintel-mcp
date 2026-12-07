// Python-парсер (pure-JS, без нативных зависимостей): символы, импорты, AST-чанки.
// Parity с TS-веткой (parser.mjs/chunker.mjs): тот же контракт выдачи
//   collectSymbolsPy → [{name,kind,startLine,endLine}]
//   collectImportsPy → [spec]            (dotted-модули; относительные — с ведущими точками)
//   chunkPy → [{kind,symbol_name,breadcrumb,start_line,end_line,content,chunk_hash}]
//
// Подход: мини-лексер строит ЛОГИЧЕСКИЕ строки (с учётом тройных строк, f-string, неявного
// переноса внутри скобок и backslash-континуации, комментариев), затем по отступам — дерево
// деклараций (def/async def/class, вложенность, методы и поля класса). Полный AST не нужен:
// для символьно-чанкового слоя достаточно границ деклараций, имён, импортов и сигнатур.
import { hashParts } from '../../core/hash.mjs';

const PY_KW_DEF = /^(?:async\s+)?def\s+([A-Za-z_]\w*)/;
const PY_KW_CLASS = /^class\s+([A-Za-z_]\w*)/;
// Топ-левел константа: NAME = ... | NAME: T = ...  (не ==, не +=, не аннотация без значения).
const PY_CONST = /^([A-Za-z_]\w*)\s*(?::[^=]+)?=(?!=)/;

// Отступ логической строки в «колонках» по правилу токенайзера Python (tab → следующая кратная 8).
function indentOf(line) {
    let col = 0;
    for (const ch of line) {
        if (ch === ' ') col++;
        else if (ch === '\t') col += 8 - (col % 8);
        else break;
    }
    return col;
}

// Разбор физических строк в логические с маскировкой строк/комментариев.
// Возвращает [{start,end,indent,mtext,kind,name?,async?}] (1-based номера строк).
//   kind ∈ blank|comment|decorator|def|class|import|from|code
//   mtext — код с замаскированными строковыми литералами и срезанным комментарием (для распознавания).
function lexLogicalLines(raw) {
    const physical = raw.split('\n');
    const phys = []; // {startsLogical, indent, masked, commentOnly, blank}
    let inTriple = null; // '"""' | "'''" | null
    let inStr = null; // открытая одинарная/двойная строка, продолженная backslash-переносом ('"' | "'" | null)
    let depth = 0; // глубина () [] {}
    let cont = false; // backslash-перенос с предыдущей строки

    for (let li = 0; li < physical.length; li++) {
        const line = physical[li].replace(/\r$/, '');
        const startsLogical = !inTriple && !inStr && depth === 0 && !cont;
        const indent = startsLogical ? indentOf(line) : 0;

        let masked = '';
        let i = 0;
        let lineCont = false;
        let sawCode = false;
        let commentOnly = false;
        while (i < line.length) {
            const ch = line[i];
            if (inStr) {
                // продолжение однострочной строки после `\` на конце предыдущей физ. строки
                if (line[i] === '\\') {
                    if (i === line.length - 1) {
                        masked += ' ';
                        i++;
                        break; // снова перенос — строка продолжается дальше
                    }
                    masked += '  ';
                    i += 2;
                    continue;
                }
                if (line[i] === inStr) {
                    masked += ' ';
                    i++;
                    inStr = null; // строка закрылась — остаток строки сканируем как обычно
                    continue;
                }
                masked += ' ';
                i++;
                sawCode = true;
                continue;
            }
            if (inTriple) {
                if (line.startsWith(inTriple, i)) {
                    inTriple = null;
                    masked += '   ';
                    i += 3;
                } else {
                    masked += ' ';
                    i++;
                }
                continue;
            }
            if (ch === '#') {
                if (!sawCode && masked.trim() === '') commentOnly = true;
                break; // остаток — комментарий
            }
            if (ch === '"' || ch === "'") {
                const triple = line.substr(i, 3);
                if (triple === '"""' || triple === "'''") {
                    const close = line.indexOf(triple, i + 3);
                    if (close >= 0) {
                        masked += ' '.repeat(close + 3 - i);
                        i = close + 3;
                    } else {
                        inTriple = triple;
                        masked += ' '.repeat(line.length - i);
                        i = line.length;
                    }
                } else {
                    const q = ch; // однострочный литерал: до парной кавычки с учётом \-экранов
                    masked += ' ';
                    i++;
                    while (i < line.length) {
                        if (line[i] === '\\') {
                            if (i === line.length - 1) {
                                masked += ' ';
                                i++;
                                inStr = q; // backslash на конце строки → строка продолжается на след. физ. строке
                                break;
                            }
                            masked += '  ';
                            i += 2;
                            continue;
                        }
                        if (line[i] === q) {
                            masked += ' ';
                            i++;
                            break;
                        }
                        masked += ' ';
                        i++;
                    }
                }
                sawCode = true;
                continue;
            }
            if (ch === '\\' && i === line.length - 1) {
                lineCont = true; // явный перенос строки
                i++;
                continue;
            }
            if (ch === '(' || ch === '[' || ch === '{') depth++;
            else if (ch === ')' || ch === ']' || ch === '}') {
                if (depth > 0) depth--;
            }
            if (ch !== ' ' && ch !== '\t') sawCode = true;
            masked += ch;
            i++;
        }
        phys.push({ startsLogical, indent, masked, commentOnly, blank: masked.trim() === '' && !commentOnly });
        cont = lineCont && !inTriple;
    }

    // Сборка логических строк: группа = startsLogical-строка + последующие до следующей startsLogical.
    const logical = [];
    for (let li = 0; li < phys.length; li++) {
        if (!phys[li].startsLogical) continue;
        let end = li;
        for (let j = li + 1; j < phys.length; j++) {
            if (phys[j].startsLogical) break;
            end = j;
        }
        const mtext = phys
            .slice(li, end + 1)
            .map((p) => p.masked)
            .join(' ')
            .trim();
        const ll: { start: number; end: number; indent: number; mtext: string; kind?: string; async?: boolean; name?: string } = { start: li + 1, end: end + 1, indent: phys[li].indent, mtext };
        if (phys[li].blank) ll.kind = 'blank';
        else if (phys[li].commentOnly || mtext === '') ll.kind = 'comment';
        else if (mtext[0] === '@') ll.kind = 'decorator';
        else if (PY_KW_DEF.test(mtext)) {
            ll.kind = 'def';
            ll.name = mtext.match(PY_KW_DEF)[1];
            ll.async = /^async\b/.test(mtext);
        } else if (PY_KW_CLASS.test(mtext)) {
            ll.kind = 'class';
            ll.name = mtext.match(PY_KW_CLASS)[1];
        } else if (/^import\b/.test(mtext)) ll.kind = 'import';
        else if (/^from\b/.test(mtext)) ll.kind = 'from';
        else ll.kind = 'code';
        logical.push(ll);
    }
    return logical;
}

// Сбалансированный срез от первой '(' до парной ')' — параметры def / базы class.
function parenContent(mtext) {
    const open = mtext.indexOf('(');
    if (open < 0) return '';
    let d = 0;
    for (let i = open; i < mtext.length; i++) {
        const ch = mtext[i];
        if (ch === '(') d++;
        else if (ch === ')') {
            d--;
            if (d === 0) return mtext.slice(open + 1, i).replace(/\s+/g, ' ').trim();
        }
    }
    return mtext.slice(open + 1).replace(/\s+/g, ' ').trim();
}
function basesOf(mtext) {
    const p = parenContent(mtext);
    return p ? `(${p})` : '';
}

// Параметры сигнатуры из СЫРОГО текста заголовка (не из маскированного mtext, где строковые дефолты
// затёрты пробелами → `name= , label=`). Скобки внутри строковых литералов НЕ считаются (пропуск
// литералов при балансе) — иначе `def f(a=")")` ломается. Parity с TS paramsSig (node.getText()).
function paramsOfRaw(lines, node) {
    const text = slice(lines, node.headerStart, node.headerEnd);
    const open = text.indexOf('(');
    if (open < 0) return '';
    let d = 0;
    for (let i = open; i < text.length; i++) {
        const ch = text[i];
        if (ch === '"' || ch === "'") {
            const triple = text.substr(i, 3);
            if (triple === '"""' || triple === "'''") {
                const c = text.indexOf(triple, i + 3);
                i = c < 0 ? text.length : c + 2;
            } else {
                i++;
                while (i < text.length && text[i] !== ch) {
                    if (text[i] === '\\') i++;
                    i++;
                }
            }
            continue;
        }
        if (ch === '(') d++;
        else if (ch === ')') {
            d--;
            if (d === 0) return text.slice(open + 1, i).replace(/\s+/g, ' ').trim();
        }
    }
    return text.slice(open + 1).replace(/\s+/g, ' ').trim();
}

// Разобрать import/from-строку в module-спецификаторы (для file_deps).
function collectImportSpec(ll, out) {
    // Логическая строка может склеивать несколько statement'ов через ';' — классифицируем каждый.
    for (const stmt of ll.mtext.split(';')) {
        const s = stmt.trim();
        if (/^from\b/.test(s)) {
            const m = s.match(/^from\s+(\.*[\w.]*)\s+import\s+(.+)$/) || s.match(/^from\s+(\.*[\w.]*)/);
            if (!m) continue;
            const mod = m[1];
            if (mod) out.push(mod); // bare-модуль (импорт-атрибут / ребро на пакет __init__)
            // `from X import name`: name может быть ПОДМОДУЛЕМ-файлом X/name.py — даём комбинированный
            // спецификатор, чтобы резолвер нашёл submodule раньше fallback'а на пакет (#review).
            const blob = m[2];
            if (blob && !/^\*/.test(blob.trim())) {
                for (const part of blob.replace(/[()]/g, '').split(',')) {
                    const name = part.trim().split(/\s+as\s+/)[0].trim();
                    if (name && /^\w+$/.test(name)) out.push(mod.endsWith('.') ? mod + name : mod + '.' + name);
                }
            }
        } else if (/^import\b/.test(s)) {
            const rest = s.replace(/^import\s+/, ''); // import a.b.c, x.y as z
            for (const part of rest.split(',')) {
                const mod = part.trim().split(/\s+as\s+/)[0].trim();
                if (mod && /^[\w.]+$/.test(mod)) out.push(mod);
            }
        }
    }
}

// Построить дерево деклараций + собрать топ-левел импорты/константы.
function buildTree(logical) {
    const roots = [];
    const nodes = [];
    const imports = [];
    const moduleConsts = [];
    const stack = []; // [{indent, node}]
    let pending = []; // декораторы в ожидании следующего def/class

    const extend = (end) => {
        for (const s of stack) if (end > s.node.bodyEnd) s.node.bodyEnd = end;
    };

    for (const ll of logical) {
        if (ll.kind === 'blank') continue;
        while (stack.length && stack[stack.length - 1].indent >= ll.indent) stack.pop();
        const parent = stack.length ? stack[stack.length - 1].node : null;
        // Отступ прямого тела узла = отступ его ПЕРВОГО реального потомка. Нужен, чтобы отличать
        // прямые члены (def/поля на bodyIndent) от вложенных в class-level if/try/else (глубже).
        if (parent && parent.bodyIndent === undefined && ll.kind !== 'comment') parent.bodyIndent = ll.indent;

        if (ll.kind === 'comment') {
            // продлеваем блок in-body комментарием, но НЕ over-indented (отбит глубже тела) — иначе
            // случайный комментарий между сиблингами завышает endLine предыдущего узла (#review).
            if (!parent || parent.bodyIndent === undefined || ll.indent <= parent.bodyIndent) extend(ll.end);
            continue; // pending НЕ сбрасываем (комментарий допустим между @deco и def)
        }
        if (ll.kind === 'decorator') {
            extend(ll.end);
            pending.push(ll);
            continue;
        }
        if (ll.kind === 'import' || ll.kind === 'from') {
            extend(ll.end);
            if (!parent) collectImportSpec(ll, imports);
            pending = [];
            continue;
        }
        if (ll.kind === 'def' || ll.kind === 'class') {
            extend(ll.end);
            // Метод — только def НА прямом bodyIndent класса. def, вложенный в class-level
            // if/try/else (глубже), — не прямой член: классифицируем как function (не дублируется
            // в class-header, не задваивается version-guard'ом), parity с TS node.members (#review).
            const isMethod = ll.kind === 'def' && parent && parent.kind === 'class' && ll.indent === parent.bodyIndent;
            const node = {
                kind: ll.kind === 'class' ? 'class' : isMethod ? 'method' : 'function',
                name: ll.name,
                headerStart: ll.start,
                headerEnd: ll.end,
                chunkStart: pending.length ? pending[0].start : ll.start,
                bodyEnd: ll.end,
                bodyIndent: undefined,
                indent: ll.indent,
                mtext: ll.mtext,
                async: ll.async,
                parent,
                children: [],
                attrs: [], // прямые поля класса (для class-header)
            };
            pending = [];
            if (parent) parent.children.push(node);
            else roots.push(node);
            nodes.push(node);
            stack.push({ indent: ll.indent, node });
            continue;
        }
        // обычный код
        extend(ll.end);
        if (!parent) {
            const m = ll.mtext.match(PY_CONST);
            if (m) moduleConsts.push({ name: m[1], start: ll.start, end: ll.end });
        } else if (parent.kind === 'class' && ll.indent === parent.bodyIndent && !/:\s*$/.test(ll.mtext)) {
            // поле класса: только прямое (на bodyIndent) и НЕ compound-заголовок (if/try/for/…:);
            // условно-вложенные поля (if TYPE_CHECKING: …) в class-header не утягиваем (#review).
            parent.attrs.push({ start: ll.start, end: ll.end });
        }
        pending = [];
    }
    return { roots, nodes, imports, moduleConsts };
}

// Первая строка docstring декларации (для breadcrumb): первая непустая строка тела — строковый литерал.
// Известное ограничение (низкий риск, отложено): one-liner `def f(): """doc"""` — docstring на строке
// заголовка, скан с headerEnd+1 его не видит → doc в breadcrumb пуст (диапазоны при этом корректны).
function docOf(lines, node) {
    for (let ln = node.headerEnd + 1; ln <= node.bodyEnd && ln <= lines.length; ln++) {
        const t = (lines[ln - 1] || '').trim();
        if (!t) continue;
        // Только plain/r/u-строки — docstring (PEP 257). f-string и bytes (b'...') докстрингом НЕ являются.
        const m = t.match(/^(?:[uU]|[rR]|[uU][rR]|[rR][uU])?("""|'''|"|')/);
        if (!m) return ''; // первая инструкция тела — не строка/docstring → нет doc
        const q = m[1];
        let rest = t.slice(t.indexOf(q) + q.length);
        const close = rest.indexOf(q);
        if (close >= 0) rest = rest.slice(0, close);
        return rest.replace(/\s+/g, ' ').trim().slice(0, 200);
    }
    return '';
}

// ── Публичный контракт ──────────────────────────────────────────────────

export function parsePython(path: string, code) {
    const raw = code ?? '';
    const lines = raw.split('\n');
    let logical = [];
    let tree = { roots: [], nodes: [], imports: [], moduleConsts: [] };
    try {
        logical = lexLogicalLines(raw);
        tree = buildTree(logical);
    } catch {
        /* устойчивость: битый ввод → пустой разбор, файл всё равно попадёт в preamble-чанк */
    }
    return { raw, lines, logical, ...tree };
}

export function collectSymbolsPy(ast) {
    const out = [];
    for (const n of ast.nodes) out.push({ name: n.name, kind: n.kind, startLine: n.headerStart, endLine: n.bodyEnd });
    for (const c of ast.moduleConsts) out.push({ name: c.name, kind: 'const', startLine: c.start, endLine: c.end });
    return out;
}

export function collectImportsPy(ast) {
    return [...new Set(ast.imports)];
}

function breadcrumb(rel: string, trail, sig, doc) {
    const out = [`// file: ${rel}${trail ? ' > ' + trail : ''}`];
    if (sig) out.push(`// signature: ${sig}`);
    if (doc) out.push(`// doc: ${doc}`);
    return out.join('\n');
}

function mkChunk(rel: string, kind, name, trail, sig, doc, content, start, end) {
    const bc = breadcrumb(rel, trail, sig, doc);
    return { kind, symbol_name: name || null, breadcrumb: bc, start_line: start, end_line: end, content, chunk_hash: hashParts([kind, name || '', bc, content]) };
}

function slice(lines, a, b) {
    return lines.slice(a - 1, b).join('\n');
}

// Заголовок класса: декораторы + `class Name(Bases):` + поля + сигнатуры методов/вложенных классов
// (без тел) — в порядке исходника. Тела методов в заголовок НЕ входят (как в TS classHeader).
function classHeader(lines, node) {
    const head = [];
    if (node.chunkStart < node.headerStart) head.push(slice(lines, node.chunkStart, node.headerStart - 1)); // декораторы
    head.push(slice(lines, node.headerStart, node.headerEnd)); // class Name(Bases):

    const entries = [];
    for (const a of node.attrs) entries.push({ at: a.start, text: slice(lines, a.start, a.end) });
    for (const ch of node.children) {
        // Синтетическая сигнатура (НЕ raw-срез): иначе inline-тело `def m(self): return 1` утекло бы
        // в заголовок класса (raw-строка не кончается на ':'). Parity с TS classHeader (#review).
        if (ch.kind === 'method') entries.push({ at: ch.headerStart, text: `    ${ch.async ? 'async ' : ''}def ${ch.name}(${paramsOfRaw(lines, ch)}):` });
        else if (ch.kind === 'class') entries.push({ at: ch.headerStart, text: `    class ${ch.name}${basesOf(ch.mtext)}:` });
    }
    entries.sort((x, y) => x.at - y.at);
    return [...head, ...entries.map((e) => e.text)].join('\n');
}

// Исходник class-level compound blocks не входит ни в synthetic class header, ни в
// method/class/function chunks. Выделяем неперекрывающиеся физические диапазоны, чтобы
// `if/try/for/...` и их residual body оставались доступны FTS/embeddings без копии тел.
function emitClassResiduals(rel: string, ast, node, classTrail, chunks) {
    const covered = new Array(ast.lines.length + 2).fill(false);
    const mark = (start, end) => {
        for (let line = Math.max(1, start); line <= Math.min(ast.lines.length, end); line++) covered[line] = true;
    };

    mark(node.chunkStart, node.headerEnd);
    for (const attr of node.attrs) mark(attr.start, attr.end);
    for (const child of node.children) mark(child.chunkStart, child.bodyEnd);

    let line = node.headerEnd + 1;
    while (line <= node.bodyEnd) {
        while (line <= node.bodyEnd && (covered[line] || !(ast.lines[line - 1] || '').trim())) line++;
        if (line > node.bodyEnd) break;
        const start = line;
        let end = line;
        while (line <= node.bodyEnd && !covered[line]) {
            if ((ast.lines[line - 1] || '').trim()) end = line;
            line++;
        }
        const content = slice(ast.lines, start, end);
        const trail = `${classTrail} > residual lines ${start}-${end}`;
        chunks.push(mkChunk(rel, 'file', null, trail, '', '', content, start, end));
    }
}

function emitDecl(rel: string, ast, node, trail, chunks) {
    const lines = ast.lines;
    if (node.kind === 'class') {
        // end_line = bodyEnd (весь класс), т.к. content (classHeader) тянет поля/сигнатуры ниже строки
        // `class X:`; parity с TS (полный диапазон класса) и с collectSymbolsPy (#review).
        chunks.push(mkChunk(rel, 'class', node.name, trail, '', docOf(lines, node), classHeader(lines, node), node.chunkStart, node.bodyEnd));
        const childTrail = `${trail ? trail + ' > ' : ''}class ${node.name}`;
        for (const ch of node.children) emitDecl(rel, ast, ch, childTrail, chunks);
        emitClassResiduals(rel, ast, node, childTrail, chunks);
    } else {
        const outputKind = node.kind === 'method' ? 'method' : 'function';
        const sig = `${node.name}(${paramsOfRaw(lines, node)})`;
        chunks.push(mkChunk(rel, outputKind, node.name, trail, sig, docOf(lines, node), slice(lines, node.chunkStart, node.bodyEnd), node.chunkStart, node.bodyEnd));
        const nestedTrail = `${trail ? trail + ' > ' : ''}${outputKind} ${node.name}`;
        for (const ch of node.children) emitDecl(rel, ast, ch, nestedTrail, chunks);
    }
}

export function chunkPy(rel: string, raw, ast) {
    const chunks = [];
    for (const node of ast.roots) emitDecl(rel, ast, node, '', chunks);

    // module-preamble: топ-левел строки, не входящие ни в одну корневую декларацию (импорты,
    // module docstring, константы, top-level код) → один 'file'-чанк (parity с TS).
    const covered = new Array(ast.lines.length + 2).fill(false);
    for (const node of ast.roots) for (let ln = node.chunkStart; ln <= node.bodyEnd; ln++) covered[ln] = true;
    const pre = [];
    for (let ln = 1; ln <= ast.lines.length; ln++) {
        if (covered[ln]) continue;
        const t = ast.lines[ln - 1];
        if (t && t.trim()) pre.push(t);
    }
    if (pre.length) {
        // Полный module-preamble остаётся lexical source of truth; большие агрегаты ниже
        // покрываются character/line windows так же, как TS/JS.
        const content = pre.join('\n');
        const bc = breadcrumb(rel, 'module-preamble', '', '');
        chunks.push({ kind: 'file', symbol_name: null, breadcrumb: bc, start_line: 1, end_line: 1, content, chunk_hash: hashParts(['file', rel, bc, content]) });
    }
    return chunks;
}
