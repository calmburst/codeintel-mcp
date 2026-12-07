// AST-чанкинг §10.1 + breadcrumb-обогащение §10.2.
// Чанк — синтаксическая декларация (function/method/class-header/interface/type) либо агрегат
// module-preamble (импорты + top-level выражения + мелкие const). Крупная функция остаётся ОДНИМ чанком.
import ts from 'typescript-parser';
import { hashParts } from '../core/hash.mjs';
import { chunkPy } from './lang/python.mjs';

// Bump whenever unchanged source files must be re-chunked after a semantic format change.
// indexer persists this value only after a clean full reconcile.
export const CHUNKER_VERSION = 7;

function isFunctionDeclarator(d: ts.VariableDeclaration): d is ts.VariableDeclaration & { name: ts.Identifier; initializer: ts.ArrowFunction | ts.FunctionExpression } {
    return ts.isIdentifier(d.name) && d.initializer && (ts.isArrowFunction(d.initializer) || ts.isFunctionExpression(d.initializer));
}

function text(sf, raw, node) {
    return raw.slice(node.getStart(sf), node.getEnd());
}

// Полный leading trivia комментариев. Короткая выжимка идёт в breadcrumb, а исходный
// текст — в content декларации: иначе хвост длинного JSDoc навсегда выпадал из FTS.
function leadingComments(raw, node) {
    const ranges = ts.getLeadingCommentRanges(raw, node.getFullStart());
    if (!ranges || !ranges.length) return '';
    return ranges.map((range) => raw.slice(range.pos, range.end)).join('\n');
}

function mergeLeading(...parts) {
    return [...new Set(parts.map((part) => part?.trim()).filter(Boolean))].join('\n');
}

function leadingDoc(comment) {
    if (!comment) return '';
    comment = comment
        .replace(/^\/\*\*?/, '')
        .replace(/\*\/$/, '')
        .replace(/^\s*\/\//, '')
        .split('\n')
        .map((l) => l.replace(/^\s*\*\s?/, '').trim())
        .filter(Boolean)
        .join(' ');
    return comment.slice(0, 200);
}

function withLeading(comment, content) {
    return comment ? `${comment}\n${content}` : content;
}

function paramsSig(node) {
    if (!node.parameters) return '';
    try {
        return node.parameters.map((p) => p.getText()).join(', ');
    } catch {
        return '';
    }
}

function lineRange(sf, node) {
    return [sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1, sf.getLineAndCharacterOfPosition(node.getEnd()).line + 1];
}

// Сформировать breadcrumb-текст (идёт ТОЛЬКО в эмбеддер; в выдачу — исходный фрагмент).
function breadcrumb(rel: string, trail, sig, doc) {
    const lines = [`// file: ${rel}${trail ? ' > ' + trail : ''}`];
    if (sig) lines.push(`// signature: ${sig}`);
    if (doc) lines.push(`// doc: ${doc}`);
    return lines.join('\n');
}

function mkChunk(rel: string, kind, name, trail, sig, doc, content, sf, node) {
    const bc = breadcrumb(rel, trail, sig, doc);
    const [start, end] = lineRange(sf, node);
    return {
        kind,
        symbol_name: name || null,
        breadcrumb: bc,
        start_line: start,
        end_line: end,
        content,
        chunk_hash: hashParts([kind, name || '', bc, content]),
    };
}

// Заголовок класса: имя + heritage + поля + сигнатуры методов (без тел).
function classHeader(sf, raw, node) {
    const heritage = node.heritageClauses ? ' ' + node.heritageClauses.map((h) => h.getText()).join(' ') : '';
    const parts = [`class ${node.name?.text || ''}${heritage} {`];
    for (const m of node.members) {
        if (ts.isPropertyDeclaration(m) || ts.isPropertySignature(m)) {
            parts.push('  ' + text(sf, raw, m));
        } else if (ts.isMethodDeclaration(m) || ts.isGetAccessor(m) || ts.isSetAccessor(m) || ts.isConstructorDeclaration(m)) {
            const nm = ts.isConstructorDeclaration(m) ? 'constructor' : m.name?.getText() || '';
            parts.push(`  ${nm}(${paramsSig(m)})`);
        } else {
            // Static blocks and less common class elements have no dedicated semantic chunk.
            // Keep their full source in the class header so no source becomes unsearchable.
            parts.push('  ' + text(sf, raw, m));
        }
    }
    parts.push('}');
    return parts.join('\n');
}

// Перекрывающиеся суб-чанковые окна для крупных тел (§10.1, расширение): kind='window'. Эмбеддятся ТОЛЬКО
// в vec (не в fts/symbols — см. buildChunkWriter), служат для фрагмент-дублей и recall внутри больших функций.
function windowChunks(rel: string, base, sc) {
    const out = [];
    const maxWindows = Math.max(1, Number(sc.maxWindowsPerFile) || 2048);
    // In a deeply nested declaration chain, preserve the most specific (usually leaf) bodies first.
    // parentOrdinal still points to the original base order used by buildChunkWriter.
    const candidates = base
        .map((chunk, parentOrdinal) => ({ chunk, parentOrdinal }))
        .sort((a, b) => (a.chunk.content?.length || 0) - (b.chunk.content?.length || 0) || a.parentOrdinal - b.parentOrdinal);
    for (const { chunk: c, parentOrdinal } of candidates) {
        if (out.length >= maxWindows) break;
        if (c.kind === 'window') continue;
        if (!c.content || c.content.length <= sc.minChars) continue;
        const lines = c.content.split('\n');
        const charWidth = Math.max(256, Number(sc.windowChars) || 4800);
        let rollingChars = 0;
        const rollingLineLengths = [];
        let lineWindowTooWide = false;
        for (const line of lines) {
            const size = line.length + 1;
            rollingLineLengths.push(size);
            rollingChars += size;
            if (rollingLineLengths.length > sc.windowLines) rollingChars -= rollingLineLengths.shift();
            if (rollingLineLengths.length === sc.windowLines && rollingChars > charWidth) {
                lineWindowTooWide = true;
                break;
            }
        }
        if (lines.length <= sc.windowLines || lineWindowTooWide) {
            // Однострочный/minified source нельзя покрыть line-window: иначе embedCharCap видит
            // только начало огромного declaration. То же верно для многострочного кода с очень
            // длинными строками: oversized line-window целиком заменяется char-window сеткой.
            const width = charWidth;
            const stride = Math.max(128, Math.min(width, Number(sc.strideChars) || 3000));
            const newlineOffsets = [];
            for (let pos = c.content.indexOf('\n'); pos >= 0; pos = c.content.indexOf('\n', pos + 1)) newlineOffsets.push(pos);
            const lineAt = (pos) => {
                let low = 0;
                let high = newlineOffsets.length;
                while (low < high) {
                    const mid = (low + high) >> 1;
                    if (newlineOffsets[mid] < pos) low = mid + 1;
                    else high = mid;
                }
                return c.start_line + low;
            };
            for (let start = 0; start < c.content.length; start += stride) {
                const end = Math.min(c.content.length, start + width);
                const content = c.content.slice(start, end);
                if (content.length < 120) break;
                const startAbs = lineAt(start);
                const endAbs = lineAt(end);
                const name = `${c.symbol_name || 'block'}#C${start + 1}-${end}`;
                out.push({
                    kind: 'window',
                    symbol_name: name,
                    breadcrumb: `${c.breadcrumb}\n// window: C${start + 1}-${end} L${startAbs}-${endAbs}`,
                    start_line: startAbs,
                    end_line: endAbs,
                    content,
                    // Parent hash carries breadcrumb/trail metadata. Without it a moved nested
                    // declaration could reuse a stale vector although its semantic context changed.
                    chunk_hash: hashParts(['window', rel, c.chunk_hash, name, content]),
                    // Неперсистентная occurrence-ссылка. hash+line недостаточно: две одинаковые
                    // minified declarations на одной строке имеют и тот же hash, и ту же строку.
                    parent_ordinal: parentOrdinal,
                });
                if (out.length >= maxWindows) return out;
                if (end >= c.content.length) break;
            }
            continue;
        }
        for (let i = 0; i < lines.length; i += sc.strideLines) {
            const slice = lines.slice(i, i + sc.windowLines);
            if (slice.length < 6) break; // хвост слишком мал — покрыт предыдущим окном
            const content = slice.join('\n');
            if (content.length < 120) {
                if (i + sc.windowLines >= lines.length) break;
                continue;
            }
            const startAbs = c.start_line + i;
            const endAbs = startAbs + slice.length - 1;
            const name = `${c.symbol_name || 'block'}#L${startAbs}`;
            out.push({
                kind: 'window',
                symbol_name: name,
                breadcrumb: `${c.breadcrumb}\n// window: L${startAbs}-${endAbs}`,
                start_line: startAbs,
                end_line: endAbs,
                content,
                chunk_hash: hashParts(['window', rel, c.chunk_hash, name, content]),
                parent_ordinal: parentOrdinal,
            });
            if (out.length >= maxWindows) return out;
            if (i + sc.windowLines >= lines.length) break; // хвост покрыт
        }
    }
    return out;
}

// TS-чанкинг: function/method/class-header/interface/type + module-preamble. Без окон — их
// добавляет диспетчер chunkFile() единообразно для всех языков.
function chunkFileTs(rel: string, raw, sf) {
    const chunks = [];
    const preamble = [];

    const childTrail = (trail, kind, name) => `${trail ? `${trail} > ` : ''}${kind} ${name}`;
    const handleFnInit = (name, decl, trail, inheritedLeading = '') => {
        const sig = `${name}(${paramsSig(decl.initializer)})`;
        const leading = mergeLeading(inheritedLeading, leadingComments(raw, decl));
        chunks.push(mkChunk(rel, 'function', name, trail, sig, leadingDoc(leading), withLeading(leading, text(sf, raw, decl)), sf, decl));
    };

    const visit = (node, trail = '') => {
        if (ts.isFunctionDeclaration(node) && node.name) {
            const sig = `${node.name.text}(${paramsSig(node)})`;
            const leading = leadingComments(raw, node);
            chunks.push(mkChunk(rel, 'function', node.name.text, trail, sig, leadingDoc(leading), withLeading(leading, text(sf, raw, node)), sf, node));
            const nestedTrail = childTrail(trail, 'function', node.name.text);
            ts.forEachChild(node, (child) => visit(child, nestedTrail));
        } else if (ts.isClassDeclaration(node) && node.name) {
            const cname = node.name.text;
            const leading = leadingComments(raw, node);
            chunks.push(mkChunk(rel, 'class', cname, trail, '', leadingDoc(leading), withLeading(leading, classHeader(sf, raw, node)), sf, node));
            const classTrail = childTrail(trail, 'class', cname);
            for (const m of node.members) {
                if (ts.isMethodDeclaration(m) || ts.isGetAccessor(m) || ts.isSetAccessor(m) || ts.isConstructorDeclaration(m)) {
                    const nm = ts.isConstructorDeclaration(m) ? 'constructor' : m.name?.getText() || '';
                    const sig = `${nm}(${paramsSig(m)})`;
                    const leading = leadingComments(raw, m);
                    chunks.push(mkChunk(rel, 'method', nm, classTrail, sig, leadingDoc(leading), withLeading(leading, text(sf, raw, m)), sf, m));
                    const methodTrail = childTrail(classTrail, 'method', nm);
                    ts.forEachChild(m, (child) => visit(child, methodTrail));
                } else {
                    visit(m, classTrail);
                }
            }
        } else if (ts.isInterfaceDeclaration(node) && node.name) {
            const leading = leadingComments(raw, node);
            chunks.push(mkChunk(rel, 'interface', node.name.text, trail, '', leadingDoc(leading), withLeading(leading, text(sf, raw, node)), sf, node));
        } else if (ts.isTypeAliasDeclaration(node) && node.name) {
            const leading = leadingComments(raw, node);
            chunks.push(mkChunk(rel, 'type', node.name.text, trail, '', leadingDoc(leading), withLeading(leading, text(sf, raw, node)), sf, node));
        } else if (ts.isVariableStatement(node)) {
            let statementLeading = leadingComments(raw, node);
            for (const d of node.declarationList.declarations) {
                if (isFunctionDeclarator(d)) {
                    // Statement-level JSDoc belongs to the first emitted function declarator only.
                    // Residual preamble starts at node.getStart(), so this keeps the comment unique.
                    handleFnInit(d.name.text, d, trail, statementLeading);
                    statementLeading = '';
                    const nestedTrail = childTrail(trail, 'function', d.name.text);
                    ts.forEachChild(d.initializer, (child) => visit(child, nestedTrail));
                } else {
                    ts.forEachChild(d, (child) => visit(child, trail));
                }
            }
        } else {
            ts.forEachChild(node, (child) => visit(child, trail));
        }
    };

    // Preamble остаётся только top-level агрегатом; семантические declarations, включая
    // вложенные named functions, собираются отдельным рекурсивным проходом ниже.
    for (const node of sf.statements) {
        if (ts.isVariableStatement(node)) {
            const fnDecls = node.declarationList.declarations.filter(
                isFunctionDeclarator,
            );
            if (!fnDecls.length) {
                preamble.push(withLeading(leadingComments(raw, node), text(sf, raw, node)));
            } else {
                // Preserve exactly the statement ranges not emitted as function chunks: modifiers,
                // mixed non-function declarators, commas/comments and suffix. This prevents
                // `const fn=()=>1, marker='TAIL'` from silently losing marker while avoiding a
                // duplicate copy of the function body in the file chunk.
                let cursor = node.getStart(sf);
                for (const decl of fnDecls) {
                    const residual = raw.slice(cursor, decl.getStart(sf));
                    if (residual.trim()) preamble.push(residual);
                    cursor = decl.getEnd();
                }
                const residual = raw.slice(cursor, node.getEnd());
                if (residual.trim()) preamble.push(residual);
            }
        } else if (
            !(ts.isFunctionDeclaration(node) && node.name)
            && !(ts.isClassDeclaration(node) && node.name)
            && !ts.isInterfaceDeclaration(node)
            && !ts.isTypeAliasDeclaration(node)
        ) {
            preamble.push(withLeading(leadingComments(raw, node), text(sf, raw, node))); // imports и top-level expressions
        }
        visit(node);
    }

    if (preamble.length) {
        // Не обрезаем: хвост больших/minified top-level payload должен попасть в FTS,
        // а character windows обеспечат полное embedding-покрытие.
        const content = preamble.join('\n');
        const bc = breadcrumb(rel, 'module-preamble', '', '');
        chunks.push({
            kind: 'file',
            symbol_name: null,
            breadcrumb: bc,
            start_line: 1,
            end_line: 1,
            content,
            chunk_hash: hashParts(['file', rel, bc, content]),
        });
    }
    return chunks;
}

// Generic-фолбэк для языков без специального парсера: режем и по строкам,
// и по символам. Это не теряет minified/one-line JSON, CSS и шаблоны и не отдаёт
// эмбеддеру неограниченные однострочные chunks.
function* rawLines(raw) {
    let start = 0;
    let lineNo = 1;
    while (start <= raw.length) {
        const newline = raw.indexOf('\n', start);
        if (newline < 0) {
            yield { line: raw.slice(start), lineNo };
            return;
        }
        yield { line: raw.slice(start, newline), lineNo };
        start = newline + 1;
        lineNo++;
        if (start === raw.length) {
            yield { line: '', lineNo };
            return;
        }
    }
}

function* chunkGeneric(rel: string, raw) {
    const MAX_LINES = 50;
    const MAX_CHARS = 4800;
    const LONG_LINE_OVERLAP = 256;
    let buffered = [];
    let bufferedChars = 0;
    let bufferedStart = 1;

    const makeChunk = (content, start, end, label = `lines ${start}-${end}`) => {
        if (!content.trim()) return null;
        const bc = breadcrumb(rel, label, '', '');
        return { kind: 'file', symbol_name: null, breadcrumb: bc, start_line: start, end_line: end, content, chunk_hash: hashParts(['file', rel, bc, content]) };
    };
    const flush = () => {
        if (!buffered.length) return null;
        const chunk = makeChunk(buffered.join('\n'), bufferedStart, bufferedStart + buffered.length - 1);
        buffered = [];
        bufferedChars = 0;
        return chunk;
    };

    for (const { line, lineNo } of rawLines(raw)) {
        if (line.length > MAX_CHARS) {
            const pending = flush();
            if (pending) yield pending;
            const stride = MAX_CHARS - LONG_LINE_OVERLAP;
            for (let start = 0, part = 1; start < line.length; start += stride, part++) {
                const end = Math.min(line.length, start + MAX_CHARS);
                const chunk = makeChunk(line.slice(start, end), lineNo, lineNo, `line ${lineNo} chars ${start + 1}-${end} part ${part}`);
                if (chunk) yield chunk;
                if (end === line.length) break;
            }
            bufferedStart = lineNo + 1;
            continue;
        }
        const addedChars = line.length + (buffered.length ? 1 : 0);
        if (buffered.length && (buffered.length >= MAX_LINES || bufferedChars + addedChars > MAX_CHARS)) {
            const pending = flush();
            if (pending) yield pending;
            bufferedStart = lineNo;
        }
        if (!buffered.length) bufferedStart = lineNo;
        buffered.push(line);
        bufferedChars += line.length + (buffered.length > 1 ? 1 : 0);
    }
    const pending = flush();
    if (pending) yield pending;
}

// Извлечь чанки файла (диспетч по семейству). parsed — envelope из parser.parse().
// opts.subChunk — параметры суб-чанковых окон (для ts/py); generic уже нарезан по строкам.
export function* chunkFileIter(rel: string, raw, parsed, opts: Record<string, any> = {}) {
    const p = parsed && parsed.family ? parsed : { family: 'ts', native: parsed };
    if (p.family === 'generic') {
        yield* chunkGeneric(rel, raw);
        return;
    }
    let base;
    if (p.family === 'py') base = chunkPy(rel, raw, p.native);
    else base = chunkFileTs(rel, raw, p.native);
    if (opts.subChunk) base = base.concat(windowChunks(rel, base, opts.subChunk));
    yield* base;
}

// Backward-compatible materialized API for callers that explicitly need an array.
export function chunkFile(rel: string, raw, parsed, opts: Record<string, any> = {}) {
    return [...chunkFileIter(rel, raw, parsed, opts)];
}

// Текст для эмбеддера: breadcrumb + тело (§10.2).
export function embedText(chunk) {
    return `${chunk.breadcrumb}\n${chunk.content}`;
}
