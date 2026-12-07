// Парсер с диспетчем по языковому семейству. TS-ветка — TypeScript Compiler API (синтаксический
// разбор, без type-checker — быстро); Python — собственный pure-JS парсер (lang/python.mjs);
// прочие расширения — generic (только чанкинг по строкам, без символов/импортов).
// Общий контракт: parse() → envelope { family, native }; collectSymbols/collectImportSpecifiers
// диспетчат по family. Используется M1 (символы, импорты), M2 (AST-чанки) и M5 (функц-граф).
import ts from 'typescript-parser';
import { parsePython, collectSymbolsPy, collectImportsPy } from './lang/python.mjs';

const PY_EXT = new Set(['.py', '.pyi']);
const TS_EXT = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.cts', '.mts']);

// Языковое семейство по расширению пути. 'generic' — индексируется, но без символьного разбора.
export function langFamily(path: string) {
    const dot = path.lastIndexOf('.');
    const ext = dot >= 0 ? path.slice(dot).toLowerCase() : '';
    if (PY_EXT.has(ext)) return 'py';
    if (TS_EXT.has(ext)) return 'ts';
    return 'generic';
}

function scriptKind(path: string) {
    const lower = path.toLowerCase();
    if (lower.endsWith('.tsx')) return ts.ScriptKind.TSX;
    if (lower.endsWith('.ts') || lower.endsWith('.mts') || lower.endsWith('.cts')) return ts.ScriptKind.TS;
    if (lower.endsWith('.jsx')) return ts.ScriptKind.JSX;
    return ts.ScriptKind.JS; // .js/.mjs/.cjs
}

export function parseTs(path: string, code: string): ts.SourceFile {
    return ts.createSourceFile(path, code, ts.ScriptTarget.Latest, /*setParentNodes*/ true, scriptKind(path));
}

// Разобрать файл → envelope { family, native }. native: ts SourceFile | python AST | { raw }.
export function parse(path: string, code) {
    const family = langFamily(path);
    if (family === 'py') return { family, native: parsePython(path, code) };
    if (family === 'generic') return { family, native: { raw: code ?? '' } };
    return { family: 'ts', native: parseTs(path, code) };
}

// Нормализация: голый TS SourceFile (legacy-вызов) → envelope.
function asEnvelope(parsed) {
    if (parsed && parsed.family) return parsed;
    return { family: 'ts', native: parsed };
}

// 1-based номер строки начала узла.
function lineOf(sf, node) {
    return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}
function endLineOf(sf, node) {
    return sf.getLineAndCharacterOfPosition(node.getEnd()).line + 1;
}

function nameOf(node) {
    if (node.name) {
        if (ts.isIdentifier(node.name)) return node.name.text;
        if (ts.isStringLiteral(node.name)) return node.name.text;
        try {
            return node.name.getText();
        } catch {
            return null;
        }
    }
    return null;
}

// Является ли инициализатор функцией (для const-объявлений-функций).
function isFnInit(init) {
    return init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init));
}

// Сбор символов: function/method/class/interface/type/const. Возвращает [{name,kind,startLine,endLine}].
function collectSymbolsTs(sf) {
    const out = [];
    const visit = (node) => {
        if (ts.isFunctionDeclaration(node) && node.name) {
            out.push({ name: node.name.text, kind: 'function', startLine: lineOf(sf, node), endLine: endLineOf(sf, node) });
        } else if (ts.isClassDeclaration(node) && node.name) {
            out.push({ name: node.name.text, kind: 'class', startLine: lineOf(sf, node), endLine: endLineOf(sf, node) });
            for (const m of node.members) {
                if ((ts.isMethodDeclaration(m) || ts.isGetAccessor(m) || ts.isSetAccessor(m) || ts.isConstructorDeclaration(m)) && (m.name || ts.isConstructorDeclaration(m))) {
                    const nm = ts.isConstructorDeclaration(m) ? 'constructor' : nameOf(m);
                    if (nm) out.push({ name: nm, kind: 'method', startLine: lineOf(sf, m), endLine: endLineOf(sf, m) });
                }
            }
        } else if (ts.isInterfaceDeclaration(node) && node.name) {
            out.push({ name: node.name.text, kind: 'interface', startLine: lineOf(sf, node), endLine: endLineOf(sf, node) });
        } else if (ts.isTypeAliasDeclaration(node) && node.name) {
            out.push({ name: node.name.text, kind: 'type', startLine: lineOf(sf, node), endLine: endLineOf(sf, node) });
        } else if (ts.isVariableStatement(node)) {
            for (const d of node.declarationList.declarations) {
                if (d.name && ts.isIdentifier(d.name)) {
                    const kind = isFnInit(d.initializer) ? 'function' : 'const';
                    out.push({ name: d.name.text, kind, startLine: lineOf(sf, d), endLine: endLineOf(sf, d) });
                }
            }
        }
        ts.forEachChild(node, visit);
    };
    ts.forEachChild(sf, visit);
    return out;
}

// Сбор спецификаторов импорта: import/export-from, require(), dynamic import().
function collectImportSpecifiersTs(sf) {
    const specs = new Set<string>();
    const visit = (node) => {
        if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
            specs.add(node.moduleSpecifier.text);
        } else if (ts.isCallExpression(node)) {
            const isRequire = ts.isIdentifier(node.expression) && node.expression.text === 'require';
            const isDynImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
            if ((isRequire || isDynImport) && node.arguments.length && ts.isStringLiteral(node.arguments[0])) {
                specs.add(node.arguments[0].text);
            }
        }
        ts.forEachChild(node, visit);
    };
    ts.forEachChild(sf, visit);
    return [...specs];
}

// ── Диспетчеры по семейству (публичный контракт) ─────────────────────────

// Символы файла: [{name,kind,startLine,endLine}]. parsed — envelope из parse().
export function collectSymbols(parsed) {
    const p = asEnvelope(parsed);
    if (p.family === 'py') return collectSymbolsPy(p.native);
    if (p.family === 'generic') return [];
    return collectSymbolsTs(p.native);
}

// Спецификаторы импорта: [spec]. parsed — envelope из parse().
export function collectImportSpecifiers(parsed) {
    const p = asEnvelope(parsed);
    if (p.family === 'py') return collectImportsPy(p.native);
    if (p.family === 'generic') return [];
    return collectImportSpecifiersTs(p.native);
}
