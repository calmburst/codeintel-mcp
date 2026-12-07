import type { CodeIntelConfig } from '../core/config.mjs';
// Один read-only пакет для ревью изменений: git scope → точные изменённые definitions → impact,
// affected plan, clone hints и health. Не индексирует, не запускает проверки/тесты и не пишет в git.
import { readProjectFile } from '../core/paths.mjs';
import { spawnSync } from 'node:child_process';
import ts from 'typescript-parser';
import { openIndexDb } from '../core/db.mjs';
import { parse } from '../index/parser.mjs';
import { chunkFile } from '../index/chunker.mjs';
import { qualifiedSymbol, impact } from '../structural/structural.mjs';
import { loadChunkVectors, dot } from '../search/cosine.mjs';
import { knn, vectorInventory } from '../search/vector.mjs';
import { statusSummary } from '../checks/cache.mjs';
import { affectedPlan } from './affectedPlan.mjs';
import { activeEmbedderVersion } from '../embed/embedder.mjs';
import { hashContent } from '../core/hash.mjs';
import { CodeIntelError, ErrorCode } from '../core/log.mjs';

const MIN_BUDGET_CHARS = 128;

function gitFailure(args, result) {
    const detail = result.error?.message || String(result.stderr || '').trim() || `exit ${result.status}`;
    return new CodeIntelError(ErrorCode.IO, `git ${args.join(' ')}: ${detail}`);
}

function gitCapture(root: string, args, { allowFailure = false }: { allowFailure?: boolean } = {}) {
    const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', timeout: 15000, maxBuffer: 32 * 1024 * 1024, windowsHide: true });
    if (!allowFailure && (result.error || result.status !== 0)) throw gitFailure(args, result);
    return result;
}

function git(root: string, args: string[], options?: { allowFailure?: boolean }) {
    return gitCapture(root, args, options).stdout || '';
}

function gitBlob(root: string, spec) {
    const result = spawnSync('git', ['-C', root, 'show', spec], { encoding: 'utf8', timeout: 15000, maxBuffer: 32 * 1024 * 1024, windowsHide: true });
    return !result.error && result.status === 0 ? result.stdout : null;
}

function parseNameStatusZ(text) {
    const tokens = String(text || '').split('\0');
    const pairs = [];
    for (let i = 0; i < tokens.length;) {
        const status = tokens[i++];
        if (!status) continue;
        const first = tokens[i++];
        if (!first) continue;
        const kind = status[0];
        if (kind === 'R' || kind === 'C') {
            const second = tokens[i++];
            if (second) pairs.push({ beforePath: first.replace(/\\/g, '/'), afterPath: second.replace(/\\/g, '/') });
        } else if (kind === 'A') {
            pairs.push({ beforePath: null, afterPath: first.replace(/\\/g, '/') });
        } else if (kind === 'D') {
            pairs.push({ beforePath: first.replace(/\\/g, '/'), afterPath: null });
        } else {
            const file = first.replace(/\\/g, '/');
            pairs.push({ beforePath: file, afterPath: file });
        }
    }
    return pairs;
}

function filesFromPairs(pairs) {
    return [...new Set<string>(pairs.flatMap((pair) => [pair.beforePath, pair.afterPath]).filter(Boolean))];
}

function diffSnapshot(root: string, args, { allowFailure = false }: { allowFailure?: boolean } = {}) {
    const status = gitCapture(root, ['diff', '--find-renames', '--name-status', '-z', ...args, '--'], { allowFailure });
    if (status.error || status.status !== 0) return { failed: true, status };
    const patch = git(root, ['diff', '--find-renames', '--unified=0', ...args, '--']);
    const pairs = parseNameStatusZ(status.stdout);
    return { failed: false, pairs, files: filesFromPairs(pairs), patch };
}

function gitScope(root: string, scope, range) {
    const actualRange = range || (!['uncommitted', 'staged'].includes(scope) ? scope : null);
    if (actualRange) {
        const parts = actualRange.split(/\.{2,3}/);
        let baseRef = parts[0] || 'HEAD';
        if (actualRange.includes('...') && parts[0] && parts[1]) {
            baseRef = git(root, ['merge-base', parts[0], parts[1]], { allowFailure: true }).trim() || baseRef;
        }
        const snapshot = diffSnapshot(root, [actualRange]);
        return {
            scope: 'range',
            range: actualRange,
            baseRef,
            afterRef: parts[1] || null,
            files: snapshot.files,
            pairs: snapshot.pairs,
            patch: snapshot.patch,
        };
    }
    if (scope === 'staged') {
        const snapshot = diffSnapshot(root, ['--cached']);
        return { scope, range: null, baseRef: 'HEAD', files: snapshot.files, pairs: snapshot.pairs, patch: snapshot.patch };
    }
    let snapshot = diffSnapshot(root, ['HEAD'], { allowFailure: true });
    if (snapshot.failed) {
        const head = gitCapture(root, ['rev-parse', '--verify', '--quiet', 'HEAD'], { allowFailure: true });
        if (!head.error && head.status === 0) throw gitFailure(['diff', '--find-renames', '--name-status', '-z', 'HEAD', '--'], snapshot.status);
        const worktree = gitCapture(root, ['rev-parse', '--is-inside-work-tree']);
        const symbolicHead = gitCapture(root, ['symbolic-ref', '-q', 'HEAD'], { allowFailure: true });
        if (String(worktree.stdout || '').trim() !== 'true' || symbolicHead.error || symbolicHead.status !== 0) {
            throw gitFailure(['diff', '--find-renames', '--name-status', '-z', 'HEAD', '--'], snapshot.status);
        }
        // Репозиторий без HEAD: staged+unstaged всё равно дают полезный пакет.
        const unstaged = diffSnapshot(root, []);
        const staged = diffSnapshot(root, ['--cached']);
        snapshot = {
            failed: false,
            pairs: [...unstaged.pairs, ...staged.pairs],
            files: [...new Set([...unstaged.files, ...staged.files])],
            patch: `${unstaged.patch}\n${staged.patch}`,
        };
    }
    const untracked = String(git(root, ['ls-files', '--others', '--exclude-standard', '-z']) || '')
        .split('\0')
        .filter(Boolean)
        .map((file) => file.replace(/\\/g, '/'));
    return { scope: 'uncommitted', range: null, baseRef: 'HEAD', files: [...new Set([...snapshot.files, ...untracked])], pairs: snapshot.pairs, untracked: new Set(untracked), patch: snapshot.patch };
}

function diffPath(raw, prefix) {
    const value = raw.trim().split('\t')[0];
    if (value === '/dev/null') return null;
    return value.replace(new RegExp(`^${prefix}/`), '').replace(/^"|"$/g, '').replace(/\\/g, '/');
}

function hunkRange(start, count) {
    // Нулевая сторона hunk привязывается к соседней строке: это сохраняет enclosing definition
    // при чистом добавлении/удалении внутри функции.
    return count > 0 ? { start, end: start + count - 1 } : { start: Math.max(1, start - 1), end: Math.max(1, start) };
}

function changedRanges(patch, knownPairs = []) {
    const before = new Map();
    const after = new Map();
    const pairs = [];
    let beforePath = null;
    let afterPath = null;
    let inHunk = false;
    let knownPairIndex = 0;
    const rememberPair = () => {
        if (!beforePath && !afterPath) return;
        const key = `${beforePath || ''}\u0000${afterPath || ''}`;
        if (!pairs.some((pair) => pair.key === key)) pairs.push({ key, beforePath, afterPath });
    };
    for (const line of patch.split(/\r?\n/)) {
        if (line.startsWith('diff --git ')) {
            rememberPair();
            const known = knownPairs[knownPairIndex++] || null;
            beforePath = known?.beforePath || null;
            afterPath = known?.afterPath || null;
            inHunk = false;
            continue;
        }
        if (!knownPairs.length && !inHunk && line.startsWith('--- ')) {
            rememberPair();
            beforePath = diffPath(line.slice(4), 'a');
            afterPath = null;
            continue;
        }
        if (!knownPairs.length && !inHunk && line.startsWith('+++ ')) {
            afterPath = diffPath(line.slice(4), 'b');
            continue;
        }
        if (!knownPairs.length && !inHunk && line.startsWith('rename from ')) {
            beforePath = diffPath(line.slice('rename from '.length), '');
            continue;
        }
        if (!knownPairs.length && !inHunk && line.startsWith('rename to ')) {
            afterPath = diffPath(line.slice('rename to '.length), '');
            continue;
        }
        if (!line.startsWith('@@ ')) continue;
        inHunk = true;
        const match = line.match(/-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?/);
        if (!match) continue;
        if (beforePath) {
            if (!before.has(beforePath)) before.set(beforePath, []);
            before.get(beforePath).push(hunkRange(Number(match[1]), match[2] == null ? 1 : Number(match[2])));
        }
        if (afterPath) {
            if (!after.has(afterPath)) after.set(afterPath, []);
            after.get(afterPath).push(hunkRange(Number(match[3]), match[4] == null ? 1 : Number(match[4])));
        }
    }
    rememberPair();
    return { before, after, pairs: pairs.map(({ beforePath: oldPath, afterPath: newPath }) => ({ beforePath: oldPath, afterPath: newPath })) };
}

function overlaps(chunk, ranges) {
    return ranges.some((range) => Number(chunk.end_line || chunk.start_line) >= range.start && Number(chunk.start_line) <= range.end);
}

function snapshotRaw(root: string, gitState, side, file) {
    if (!file) return null;
    const cache = gitState.snapshotCache || (gitState.snapshotCache = new Map());
    const key = `${side}\u0000${file}`;
    if (cache.has(key)) return cache.get(key);
    let raw;
    if (side === 'before') raw = gitBlob(root, `${gitState.baseRef}:${file}`);
    else if (gitState.scope === 'staged') raw = gitBlob(root, `:${file}`);
    else if (gitState.scope === 'range' && gitState.afterRef) raw = gitBlob(root, `${gitState.afterRef}:${file}`);
    else {
        raw = readProjectFile(root, file, { missing: true });
    }
    cache.set(key, raw);
    return raw;
}

function analyzedPairs(files, diff) {
    const selected = new Set(files);
    const pairs = diff.pairs.filter((pair) => selected.has(pair.afterPath || pair.beforePath) || selected.has(pair.beforePath));
    const represented = new Set<string>(pairs.flatMap((pair) => [pair.beforePath, pair.afterPath].filter(Boolean)));
    for (const file of files) if (!represented.has(file)) pairs.push({ beforePath: file, afterPath: file });
    return pairs;
}

function snapshotConsistency(root: string, db, gitState, files, diff) {
    const lookup = db.prepare('SELECT sha256 FROM files WHERE path=?');
    const fileStates = [];
    for (const pair of analyzedPairs(files, diff)) {
        const expected = [];
        if (pair.afterPath) {
            if (pair.beforePath && pair.beforePath !== pair.afterPath) expected.push({ file: pair.beforePath, raw: null, exists: false });
            expected.push({ file: pair.afterPath, raw: snapshotRaw(root, gitState, 'after', pair.afterPath), exists: true });
        } else if (pair.beforePath) {
            expected.push({ file: pair.beforePath, raw: null, exists: false });
        }
        for (const item of expected) {
            const indexed = lookup.get(item.file);
            const expectedSha = item.raw == null ? null : hashContent(item.raw);
            let reason = null;
            if (item.exists && item.raw == null) reason = 'snapshot-unreadable';
            else if (expectedSha == null && indexed) reason = 'deleted-in-snapshot';
            else if (expectedSha != null && !indexed) reason = 'missing-in-index';
            else if (expectedSha != null && indexed.sha256 !== expectedSha) reason = 'content-mismatch';
            fileStates.push({
                file: item.file,
                consistent: !reason,
                reason,
                expectedSha,
                indexedSha: indexed?.sha256 || null,
            });
        }
    }
    const mismatches = fileStates.filter((item) => !item.consistent);
    const consistent = mismatches.length === 0;
    return {
        complete: true,
        consistent,
        degraded: !consistent,
        compared: fileStates.length,
        files: fileStates,
        mismatchCount: mismatches.length,
        sections: {
            changedSymbols: 'snapshot',
            contractChanges: 'snapshot',
            impact: consistent ? 'indexed-consistent' : 'indexed-working-tree',
            affected: consistent ? 'indexed-consistent' : 'indexed-working-tree',
            cloneHints: consistent ? 'indexed-consistent' : 'filtered-to-consistent-files',
        },
        note: consistent ? undefined : 'impact/affected используют текущий индекс; cloneHints исключают файлы, чей after-snapshot не совпадает с индексом',
    };
}

function symbolsFromSnapshots(root: string, gitState, files, diff) {
    const out = [];
    const failures = [];
    for (const pair of analyzedPairs(files, diff)) {
        for (const [side, file] of [['after', pair.afterPath], ['before', pair.beforePath]]) {
            if (!file) continue;
            const raw = snapshotRaw(root, gitState, side, file);
            if (raw == null) continue;
            try {
                const chunks = chunkFile(file, raw, parse(file, raw));
                const ranges = diff[side].get(file) || [];
                const renamed = pair.beforePath && pair.afterPath && pair.beforePath !== pair.afterPath;
                const includeWholeFile = renamed || (side === 'after' && gitState.untracked?.has(file));
                for (const chunk of chunks) {
                    if (!chunk.symbol_name || chunk.kind === 'window') continue;
                    if (!includeWholeFile && ranges.length && !overlaps(chunk, ranges)) continue;
                    if (!includeWholeFile && !ranges.length) continue;
                    out.push({
                        ...qualifiedSymbol({ name: chunk.symbol_name, file, kind: chunk.kind, line: chunk.start_line }),
                        endLine: chunk.end_line,
                    });
                }
            } catch (error) {
                failures.push({ file, side, error: error.message });
            }
        }
    }
    const unique = new Map(out.map((ref) => [ref.id, ref]));
    return { symbols: [...unique.values()].sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line), failures };
}

function modifiersText(sf, node) {
    if (!ts.canHaveModifiers(node)) return '';
    return (ts.getModifiers(node) || []).map((modifier) => modifier.getText(sf)).join(' ');
}

function typeParametersText(sf, node) {
    return node.typeParameters?.length ? `<${node.typeParameters.map((item) => item.getText(sf)).join(', ')}>` : '';
}

function parametersText(sf, node) {
    return `(${(node.parameters || []).map((parameter) => parameter.getText(sf)).join(', ')})`;
}

function returnTypeText(sf, node) {
    return node.type ? `: ${node.type.getText(sf)}` : '';
}

function compactHeader(parts) {
    return parts.filter(Boolean).join(' ').replace(/\s+([?])(?=<|\()/g, '$1').trim();
}

function callableHeader(sf, node) {
    const modifiers = modifiersText(sf, node);
    const typeParameters = typeParametersText(sf, node);
    const parameters = parametersText(sf, node);
    const returns = returnTypeText(sf, node);
    if (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node)) {
        const name = node.name?.getText(sf) || '';
        return compactHeader([modifiers, `function${node.asteriskToken ? '*' : ''}`, `${name}${typeParameters}${parameters}${returns}`]);
    }
    if (ts.isConstructorDeclaration(node)) return compactHeader([modifiers, `constructor${parameters}`]);
    const name = node.name?.getText(sf) || '';
    const optional = node.questionToken ? '?' : '';
    const accessor = ts.isGetAccessorDeclaration(node) ? 'get' : ts.isSetAccessorDeclaration(node) ? 'set' : '';
    return compactHeader([modifiers, accessor, `${node.asteriskToken ? '*' : ''}${name}${optional}${typeParameters}${parameters}${returns}`]);
}

function declarationKind(list) {
    if (list.flags & ts.NodeFlags.Const) return 'const';
    if (list.flags & ts.NodeFlags.Let) return 'let';
    return 'var';
}

function variableFunctionHeader(sf, statement, declaration) {
    const initializer = declaration.initializer;
    const variableType = declaration.type ? `: ${declaration.type.getText(sf)}` : '';
    let callable = '';
    if (ts.isArrowFunction(initializer)) {
        callable = compactHeader([
            modifiersText(sf, initializer),
            `${typeParametersText(sf, initializer)}${parametersText(sf, initializer)}${returnTypeText(sf, initializer)}`,
            '=>',
        ]);
    } else if (ts.isFunctionExpression(initializer)) {
        callable = callableHeader(sf, initializer);
    }
    return compactHeader([
        modifiersText(sf, statement),
        declarationKind(statement.declarationList),
        `${declaration.name.getText(sf)}${declaration.exclamationToken ? '!' : ''}${variableType}`,
        '=',
        callable,
    ]);
}

function declarationHeader(sf, statement, declaration) {
    if (ts.isFunctionDeclaration(statement)) return callableHeader(sf, statement);
    if (ts.isClassDeclaration(statement)) {
        const heritage = statement.heritageClauses?.map((item) => item.getText(sf)).join(' ') || '';
        return compactHeader([modifiersText(sf, statement), 'class', `${statement.name?.getText(sf) || ''}${typeParametersText(sf, statement)}`, heritage]);
    }
    if (ts.isInterfaceDeclaration(statement)) {
        const heritage = statement.heritageClauses?.map((item) => item.getText(sf)).join(' ') || '';
        const members = statement.members.map((member) => member.getText(sf).trim().replace(/;\s*$/, '')).join('; ');
        return compactHeader([
            modifiersText(sf, statement),
            'interface',
            `${statement.name.getText(sf)}${typeParametersText(sf, statement)}`,
            heritage,
            `{ ${members} }`,
        ]);
    }
    if (ts.isTypeAliasDeclaration(statement)) {
        return compactHeader([modifiersText(sf, statement), 'type', `${statement.name.getText(sf)}${typeParametersText(sf, statement)}`, '=', statement.type.getText(sf)]);
    }
    if (ts.isVariableStatement(statement) && declaration) return variableFunctionHeader(sf, statement, declaration);
    return statement.getText(sf).replace(/;\s*$/, '').trim();
}

function lineOfNode(sf, node) {
    return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

function isExported(node) {
    return ts.canHaveModifiers(node) && (ts.getModifiers(node) || []).some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword);
}

function isDefaultExport(node) {
    return ts.canHaveModifiers(node) && (ts.getModifiers(node) || []).some((modifier) => modifier.kind === ts.SyntaxKind.DefaultKeyword);
}

function publicMember(member) {
    const modifiers = ts.canHaveModifiers(member) ? ts.getModifiers(member) || [] : [];
    return !modifiers.some((modifier) => modifier.kind === ts.SyntaxKind.PrivateKeyword || modifier.kind === ts.SyntaxKind.ProtectedKeyword);
}

function classPropertyHeader(sf, member) {
    const name = member.name?.getText(sf) || '';
    const suffix = `${member.questionToken ? '?' : ''}${member.exclamationToken ? '!' : ''}`;
    const declaredType = member.type ? `: ${member.type.getText(sf)}` : '';
    let inferred = '';
    if (member.initializer && !member.type) {
        if (ts.isArrowFunction(member.initializer)) {
            inferred = compactHeader([
                '=',
                `${typeParametersText(sf, member.initializer)}${parametersText(sf, member.initializer)}${returnTypeText(sf, member.initializer)}`,
                '=>',
            ]);
        } else if (ts.isFunctionExpression(member.initializer)) {
            inferred = `= ${callableHeader(sf, member.initializer)}`;
        } else {
            // Without an annotation the initializer determines the exported inferred type.
            inferred = `= ${member.initializer.getText(sf)}`;
        }
    }
    return compactHeader([modifiersText(sf, member), `${name}${suffix}${declaredType}`, inferred]);
}

function publicClassMethods(sf, classNode, publicClassName) {
    const out = [];
    for (const member of classNode.members) {
        const callable = ts.isMethodDeclaration(member) || ts.isGetAccessorDeclaration(member) || ts.isSetAccessorDeclaration(member) || ts.isConstructorDeclaration(member);
        const property = ts.isPropertyDeclaration(member);
        if (!callable && !property) continue;
        if (!publicMember(member)) continue;
        const name = ts.isConstructorDeclaration(member) ? 'constructor' : member.name?.getText(sf) || '';
        if (!name || name.startsWith('#') || name.startsWith('_')) continue;
        out.push({
            name,
            kind: property ? 'property' : 'method',
            trail: `class ${publicClassName}`,
            signature: property ? classPropertyHeader(sf, member) : callableHeader(sf, member),
            line: lineOfNode(sf, member),
        });
    }
    return out;
}

function tsContractSnapshot(sf) {
    const local = new Map();
    const direct = [];
    const aliases = [];
    const standalone = [];
    const addLocal = (name, entry, classNode = null) => {
        const value = local.get(name) || { entries: [], classNode: null };
        value.entries.push(entry);
        if (classNode) value.classNode = classNode;
        local.set(name, value);
        return value;
    };
    for (const statement of sf.statements) {
        let declarations = [];
        if (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement) || ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement)) {
            const kind = ts.isFunctionDeclaration(statement) ? 'function' : ts.isClassDeclaration(statement) ? 'class' : ts.isInterfaceDeclaration(statement) ? 'interface' : 'type';
            const name = statement.name?.text || (isExported(statement) && isDefaultExport(statement) ? 'default' : null);
            if (name) declarations = [{ name, kind, node: statement, classNode: ts.isClassDeclaration(statement) ? statement : null }];
        } else if (ts.isVariableStatement(statement)) {
            declarations = statement.declarationList.declarations
                .filter((declaration) => ts.isIdentifier(declaration.name) && declaration.initializer && (ts.isArrowFunction(declaration.initializer) || ts.isFunctionExpression(declaration.initializer)))
                .map((declaration) => ({ name: (declaration.name as ts.Identifier).text, kind: 'function', node: declaration, declaration, classNode: null }));
        }
        for (const item of declarations) {
            const entry = {
                name: item.name,
                kind: item.kind,
                trail: null,
                signature: declarationHeader(sf, statement, item.declaration),
                line: lineOfNode(sf, item.node),
            };
            addLocal(item.name, entry, item.classNode);
            if (isExported(statement)) direct.push({ localName: item.name, publicName: item.name });
        }
        if (ts.isExportDeclaration(statement) && statement.exportClause && ts.isNamedExports(statement.exportClause)) {
            for (const element of statement.exportClause.elements) {
                aliases.push({
                    localName: (element.propertyName || element.name).text,
                    publicName: element.name.text,
                    statement,
                    external: Boolean(statement.moduleSpecifier),
                });
            }
        } else if (ts.isExportAssignment(statement)) {
            if (ts.isIdentifier(statement.expression)) {
                aliases.push({ localName: statement.expression.text, publicName: 'default', statement, external: false });
            } else if (ts.isArrowFunction(statement.expression)) {
                standalone.push({
                    name: 'default',
                    kind: 'function',
                    trail: null,
                    signature: compactHeader([
                        'export default',
                        `${typeParametersText(sf, statement.expression)}${parametersText(sf, statement.expression)}${returnTypeText(sf, statement.expression)}`,
                        '=>',
                    ]),
                    line: lineOfNode(sf, statement),
                });
            } else if (ts.isFunctionExpression(statement.expression)) {
                standalone.push({ name: 'default', kind: 'function', trail: null, signature: `export default ${callableHeader(sf, statement.expression)}`, line: lineOfNode(sf, statement) });
            }
        }
    }

    const result = new Map();
    const put = (entry) => {
        const key = `${entry.kind}\u0000${entry.name}\u0000${entry.trail || ''}`;
        const current = result.get(key);
        if (!current) {
            result.set(key, entry);
        } else if (current.signature !== entry.signature && !current.signature.split('\n').includes(entry.signature)) {
            result.set(key, { ...current, signature: `${current.signature}\n${entry.signature}`, line: Math.min(current.line, entry.line) });
        }
    };
    const expose = ({ localName, publicName, statement, external = false }) => {
        const found = local.get(localName);
        if (external || !found) {
            if (!external || !statement) return;
            const entry = { name: publicName, kind: 'export', trail: null, signature: statement.getText(sf).replace(/;\s*$/, ''), line: lineOfNode(sf, statement) };
            put(entry);
            return;
        }
        const [first] = found.entries;
        const signatures = [...new Set(found.entries.map((entry) => entry.signature))];
        const entry = { ...first, name: publicName, signature: signatures.join('\n'), line: Math.min(...found.entries.map((item) => item.line)) };
        put(entry);
        if (found.classNode) {
            for (const method of publicClassMethods(sf, found.classNode, publicName)) put(method);
        }
    };
    for (const item of direct) expose(item);
    for (const item of aliases) expose(item);
    for (const item of standalone) put(item);
    return result;
}

function contractSnapshot(file, raw) {
    if (raw == null) return new Map();
    try {
        const parsed = parse(file, raw);
        if (parsed.family === 'ts') return tsContractSnapshot(parsed.native);
        const chunks = chunkFile(file, raw, parsed);
        const result = new Map();
        for (const chunk of chunks) {
            if (!chunk.symbol_name || chunk.kind === 'window') continue;
            const firstBreadcrumb = String(chunk.breadcrumb || '').split('\n')[0];
            const trail = firstBreadcrumb.includes(' > ') ? firstBreadcrumb.slice(firstBreadcrumb.indexOf(' > ') + 3) : '';
            const signature = String(chunk.breadcrumb || '').match(/^\/\/ signature:\s*(.+)$/m)?.[1]?.trim()
                || String(chunk.content || '').split(/\r?\n/)[0].replace(/\s*\{\s*$/, '').trim();
            const name = String(chunk.symbol_name);
            const topLevel = !trail;
            const publicPythonMethod = parsed.family === 'py'
                && chunk.kind === 'method'
                && /^class [^ >]+$/.test(trail)
                && !trail.slice('class '.length).startsWith('_')
                && !name.startsWith('_');
            const publicContract = publicPythonMethod || (topLevel && !name.startsWith('_'));
            if (!publicContract) continue;
            const key = `${chunk.kind}\u0000${name}\u0000${trail}`;
            result.set(key, { name, kind: chunk.kind, trail: trail || null, signature, line: chunk.start_line });
        }
        return result;
    } catch {
        return new Map();
    }
}

function contractChanges(root: string, gitState, files, diff, maxItems = 60) {
    const added = [];
    const removed = [];
    const signatureChanged = [];
    for (const pair of analyzedPairs(files, diff)) {
        const file = pair.afterPath || pair.beforePath;
        const before = contractSnapshot(pair.beforePath || file, snapshotRaw(root, gitState, 'before', pair.beforePath));
        const after = contractSnapshot(pair.afterPath || file, snapshotRaw(root, gitState, 'after', pair.afterPath));
        for (const [key, value] of after) {
            if (!before.has(key)) added.push({ file, ...value });
            else if (before.get(key).signature !== value.signature) signatureChanged.push({ file, name: value.name, kind: value.kind, trail: value.trail, before: before.get(key).signature, after: value.signature, line: value.line });
        }
        for (const [key, value] of before) if (!after.has(key)) removed.push({ file, ...value });
    }
    const total = added.length + removed.length + signatureChanged.length;
    return {
        total,
        added: added.slice(0, maxItems),
        removed: removed.slice(0, maxItems),
        signatureChanged: signatureChanged.slice(0, maxItems),
        truncated: total > added.slice(0, maxItems).length + removed.slice(0, maxItems).length + signatureChanged.slice(0, maxItems).length,
    };
}

function serializedChars(value) {
    return JSON.stringify(value).length;
}

function withBudget(value, meta) {
    const result = { ...value, budget: { ...meta, used: 0 } };
    for (let attempt = 0; attempt < 10; attempt += 1) {
        const used = serializedChars(result);
        if (result.budget.used === used) break;
        result.budget.used = used;
    }
    return result;
}

function checkedBudget(value, fallback = 32_000) {
    const raw = value == null ? fallback : value;
    const limit = Math.trunc(Number(raw));
    if (!Number.isFinite(limit) || limit < MIN_BUDGET_CHARS) {
        throw new CodeIntelError(ErrorCode.BAD_ARGS, `budget_chars должен быть целым числом >= ${MIN_BUDGET_CHARS}`);
    }
    return limit;
}

function clipped(value, max = 240) {
    if (value == null) return value;
    const text = String(value);
    return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`;
}

function limitedVitest(vitest, max) {
    if (!vitest || typeof vitest !== 'object') return vitest;
    return {
        ...vitest,
        related: Array.isArray(vitest.related) ? vitest.related.slice(0, max) : vitest.related,
        affectedTestFiles: Array.isArray(vitest.affectedTestFiles) ? vitest.affectedTestFiles.slice(0, max) : vitest.affectedTestFiles,
    };
}

function summaryContract(changes, max = 4) {
    const entry = (item) => Object.fromEntries(Object.entries(item).map(([key, value]) => [key, typeof value === 'string' ? clipped(value, 320) : value]));
    return {
        total: changes.total,
        complete: changes.complete,
        added: changes.added.slice(0, max).map(entry),
        removed: changes.removed.slice(0, max).map(entry),
        signatureChanged: changes.signatureChanged.slice(0, max).map(entry),
        truncated: true,
    };
}

function minimalChangePack(pack, budget, original) {
    const essentials = {
        readOnly: true,
        scope: clipped(pack.scope, 40),
        analysis: {
            complete: pack.analysis?.complete !== false,
            totalFiles: pack.analysis?.totalFiles,
            analyzedFiles: pack.analysis?.analyzedFiles,
            omittedCount: pack.analysis?.omittedCount || 0,
        },
        snapshotConsistency: {
            complete: pack.snapshotConsistency?.complete !== false,
            consistent: Boolean(pack.snapshotConsistency?.consistent),
            degraded: Boolean(pack.snapshotConsistency?.degraded),
        },
        contractChanges: {
            total: pack.contractChanges?.total || 0,
            complete: pack.contractChanges?.complete !== false,
            truncated: Boolean(pack.contractChanges?.truncated),
        },
        affected: {
            complete: pack.affected?.complete !== false,
            inconclusive: Boolean(pack.affected?.inconclusive),
        },
    };
    let result = withBudget(essentials, { limit: budget, original, truncated: true, level: 'minimal' });
    if (serializedChars(result) <= budget) return result;
    result = withBudget({
        readOnly: true,
        analysisComplete: essentials.analysis.complete,
        snapshotConsistent: essentials.snapshotConsistency.consistent,
        affectedInconclusive: essentials.affected.inconclusive,
    }, { limit: budget, original, truncated: true, level: 'minimal' });
    if (serializedChars(result) <= budget) return result;
    return withBudget({}, { limit: budget, truncated: true, level: 'minimal' });
}

function fitBudget(pack, limit: number) {
    const budget = checkedBudget(limit);
    const original = serializedChars(pack);
    const full = withBudget(pack, { limit: budget, original, truncated: false });
    if (serializedChars(full) <= budget) return full;
    const compact = {
        ...pack,
        changedFiles: pack.changedFiles.slice(0, 20),
        analyzedFiles: pack.analyzedFiles.slice(0, 20),
        changedSymbols: pack.changedSymbols.slice(0, 20),
        parseFailures: pack.parseFailures.slice(0, 10),
        impact: pack.impact.slice(0, 10).map((item) => ({ ...item, files: item.files?.slice(0, 3) || [] })),
        cloneHints: pack.cloneHints.slice(0, 8).map((hint) => ({ ...hint, family: hint.family.slice(0, 3) })),
        contractChanges: {
            ...pack.contractChanges,
            added: pack.contractChanges.added.slice(0, 15),
            removed: pack.contractChanges.removed.slice(0, 15),
            signatureChanged: pack.contractChanges.signatureChanged.slice(0, 15),
            truncated: true,
        },
        affected: {
            ...pack.affected,
            changedFiles: pack.affected.changedFiles?.slice(0, 20),
            changedSymbols: pack.affected.changedSymbols?.slice(0, 20),
            serverTests: Array.isArray(pack.affected.serverTests) ? pack.affected.serverTests.slice(0, 30) : pack.affected.serverTests,
            vitest: limitedVitest(pack.affected.vitest, 30),
            tests: pack.affected.tests?.slice(0, 30).map((item) => ({ ...item, reasons: item.reasons?.slice(0, 3) })),
            reasons: Object.fromEntries(Object.entries(pack.affected.reasons as Record<string, unknown[]> || {}).slice(0, 30).map(([test, reasons]) => [test, reasons.slice(0, 3)])),
        },
        checks: { ...pack.checks, relevant: pack.checks.relevant.slice(0, 20) },
    };
    const compactResult = withBudget(compact, { limit: budget, original, truncated: true, level: 'compact' });
    if (serializedChars(compactResult) <= budget) return compactResult;

    // Summary ограничивает не только количество элементов, но и сами строки. Это важно для
    // длинных TS signatures, test paths и vitest-массивов: budget остаётся жёстким контрактом.
    const summary = {
        readOnly: true,
        scope: clipped(compact.scope, 120),
        range: clipped(compact.range, 240),
        changedFiles: compact.changedFiles.slice(0, 10).map((file) => clipped(file)),
        changedFilesTotal: compact.changedFilesTotal,
        changedSymbols: compact.changedSymbols.slice(0, 10).map((ref) => ({
            name: clipped(ref.name, 120),
            file: clipped(ref.file),
            kind: clipped(ref.kind, 40),
            line: ref.line,
            endLine: ref.endLine,
        })),
        changedSymbolsTotal: compact.changedSymbolsTotal,
        analysis: compact.analysis,
        contractChanges: summaryContract(compact.contractChanges),
        snapshotConsistency: {
            complete: compact.snapshotConsistency.complete,
            consistent: compact.snapshotConsistency.consistent,
            degraded: compact.snapshotConsistency.degraded,
            compared: compact.snapshotConsistency.compared,
            mismatchCount: compact.snapshotConsistency.mismatchCount,
            unverifiedCount: compact.snapshotConsistency.unverifiedCount,
            files: compact.snapshotConsistency.files.slice(0, 10).map((item) => ({ file: clipped(item.file), consistent: item.consistent, reason: item.reason })),
            sections: compact.snapshotConsistency.sections,
        },
        affected: {
            complete: compact.affected.complete,
            inconclusive: compact.affected.inconclusive,
            selection: clipped(compact.affected.selection, 40),
            blastRadius: compact.affected.blastRadius,
            serverTests: Array.isArray(compact.affected.serverTests) ? compact.affected.serverTests.slice(0, 10).map((file) => clipped(file)) : compact.affected.serverTests,
            vitest: limitedVitest(compact.affected.vitest, 10),
            tests: compact.affected.tests?.slice(0, 10).map((item) => ({ file: clipped(item.file), runner: clipped(item.runner, 40) })) || [],
        },
        index: {
            mode: compact.index.mode,
            embeddingCoverage: compact.index.embeddingCoverage,
            pending: compact.index.pending,
        },
        checks: { count: compact.checks.count, errors: compact.checks.errors, warnings: compact.checks.warnings, stale: compact.checks.stale },
    };
    const arrays = [
        summary.changedSymbols,
        summary.changedFiles,
        summary.contractChanges.signatureChanged,
        summary.contractChanges.added,
        summary.contractChanges.removed,
        summary.affected.tests,
        Array.isArray(summary.affected.serverTests) ? summary.affected.serverTests : [],
        Array.isArray(summary.affected.vitest?.related) ? summary.affected.vitest.related : [],
        Array.isArray(summary.affected.vitest?.affectedTestFiles) ? summary.affected.vitest.affectedTestFiles : [],
        summary.snapshotConsistency.files,
    ];
    let summaryResult = withBudget(summary, { limit: budget, original, truncated: true, level: 'summary' });
    for (const items of arrays) {
        while (serializedChars(summaryResult) > budget && items.length) {
            items.pop();
            summaryResult = withBudget(summary, { limit: budget, original, truncated: true, level: 'summary' });
        }
    }
    if (serializedChars(summaryResult) <= budget) return summaryResult;

    const minimal = {
        readOnly: true,
        scope: clipped(compact.scope, 80),
        range: clipped(compact.range, 120),
        changedFilesTotal: compact.changedFilesTotal,
        changedSymbolsTotal: compact.changedSymbolsTotal,
        analysis: compact.analysis,
        contractChanges: { total: compact.contractChanges.total, complete: compact.contractChanges.complete, added: [], removed: [], signatureChanged: [], truncated: true },
        snapshotConsistency: {
            complete: compact.snapshotConsistency.complete,
            consistent: compact.snapshotConsistency.consistent,
            degraded: compact.snapshotConsistency.degraded,
            compared: compact.snapshotConsistency.compared,
            mismatchCount: compact.snapshotConsistency.mismatchCount,
            unverifiedCount: compact.snapshotConsistency.unverifiedCount,
        },
        affected: { complete: compact.affected.complete, inconclusive: compact.affected.inconclusive, selection: clipped(compact.affected.selection, 40), blastRadius: compact.affected.blastRadius },
        index: { mode: clipped(compact.index.mode, 40) },
        checks: { count: compact.checks.count, errors: compact.checks.errors, warnings: compact.checks.warnings, stale: compact.checks.stale },
    };
    const minimalResult = withBudget(minimal, { limit: budget, original, truncated: true, level: 'summary' });
    return serializedChars(minimalResult) <= budget ? minimalResult : minimalChangePack(pack, budget, original);
}

function compactImpact(file, value, maxItems) {
    return {
        file,
        purpose: value.purpose,
        found: value.found,
        fileCount: value.fileCount ?? value.impactedFileCount ?? value.files?.length ?? 0,
        symbolCount: value.symbolCount,
        files: Array.isArray(value.files) ? value.files.slice(0, maxItems) : [],
        truncated: Boolean(value.truncated || (value.files?.length || 0) > maxItems),
        note: value.note,
    };
}

function cloneHints(db, cfg: CodeIntelConfig, symbols, { threshold, maxSymbols, k }) {
    const hints = [];
    const embedderVersion = activeEmbedderVersion(cfg);
    for (const ref of symbols.slice(0, maxSymbols)) {
        const anchors = loadChunkVectors(db, cfg.embedDim, { symbols: [ref.name], files: [ref.file], kinds: ['function', 'method'], embedderVersion });
        const anchor = anchors.find((item) => item.line === ref.line) || anchors[0];
        if (!anchor) continue;
        // sqlite-vec сначала сужает весь индекс до небольшого top-pool; JS считает точный cosine
        // только по материализованным id, а не делает O(changedSymbols × allVectors).
        const candidates = knn(db, anchor.vec, Math.max(k * 4, k + 1), { kinds: ['function', 'method'], embedderVersion });
        const vectors = loadChunkVectors(db, cfg.embedDim, { ids: candidates.map((item) => item.chunk_id), kinds: ['function', 'method'], embedderVersion });
        const family = vectors
            .filter((item) => item.id !== anchor.id)
            .map((item) => ({ item, sim: dot(anchor.vec, item.vec) }))
            .filter((entry) => entry.sim >= threshold)
            .sort((a, b) => b.sim - a.sim)
            .slice(0, k)
            .map(({ item, sim }) => ({ identity: qualifiedSymbol({ name: item.symbol, file: item.file, kind: item.kind, line: item.line }), sim: +sim.toFixed(4) }));
        if (family.length) hints.push({ identity: ref, source: 'indexed-embedding', family });
    }
    return hints;
}

function indexHealth(db, cfg: CodeIntelConfig) {
    const expected = cfg.embedder === 'hash' ? `hash:${cfg.embedDim}` : cfg.embedderVersion;
    const vectors = vectorInventory(db, { embedderVersion: expected });
    const row = db
        .prepare(`SELECT (SELECT COUNT(*) FROM files) files,
                         (SELECT COUNT(*) FROM chunks) chunks,
                         (SELECT value FROM meta WHERE key='last_reconcile_at') lastReconcileMs,
                         (SELECT value FROM meta WHERE key='embedder_version') embedderVersion`)
        .get();
    return {
        ...row,
        embeddings: vectors.embeddings,
        currentEmbeddings: vectors.current,
        pending: vectors.pending,
        lastReconcileMs: Number(row.lastReconcileMs || 0) || null,
        embeddingCoverage: row.chunks ? +(vectors.current / row.chunks).toFixed(4) : 1,
        expectedEmbedderVersion: expected,
        mode: vectors.current === 0 ? 'bm25-only' : vectors.pending ? 'hybrid-partial' : 'hybrid',
    };
}

export async function changePack(
    root: string,
    cfg: CodeIntelConfig,
    { scope = 'uncommitted', range, maxFiles = 20, maxSymbols = 30, impactItems = 5, cloneThreshold = 0.9, cloneK = 3, budgetChars = 32_000, db: extDb }: {
    scope?: string;
    range?: string;
    maxFiles?: number;
    maxSymbols?: number;
    impactItems?: number;
    cloneThreshold?: number;
    cloneK?: number;
    budgetChars?: number;
    db?: ReturnType<typeof openIndexDb>;
} = {},
) {
    const gitState = gitScope(root, scope, range);
    const ranges = changedRanges(gitState.patch, gitState.pairs);
    const changedFiles = [...new Set([
        ...ranges.pairs.flatMap((pair) => [pair.beforePath, pair.afterPath]).filter(Boolean),
        ...gitState.files,
    ])];
    const analyzedFiles = changedFiles.slice(0, maxFiles);
    const omittedFiles = changedFiles.slice(analyzedFiles.length);
    const analysisComplete = omittedFiles.length === 0;
    const parsed = symbolsFromSnapshots(root, gitState, analyzedFiles, ranges);
    const changedSymbols = parsed.symbols.slice(0, maxSymbols);
    const db = extDb || openIndexDb(root, { embedDim: cfg.embedDim });
    try {
        let consistency: Omit<ReturnType<typeof snapshotConsistency>, "sections"> & { sections: Record<string, string>; unverifiedCount?: number; unverifiedFiles?: string[]; note?: string } = snapshotConsistency(root, db, gitState, analyzedFiles, ranges);
        if (!analysisComplete) {
            consistency = {
                ...consistency,
                complete: false,
                consistent: false,
                degraded: true,
                unverifiedCount: omittedFiles.length,
                unverifiedFiles: omittedFiles,
                sections: Object.fromEntries(Object.keys(consistency.sections).map((section) => [section, 'partial-unverified-files'])),
                note: `${omittedFiles.length} changed files не проверены из-за maxFiles; index-backed sections неполны`,
            };
        }
        const inconsistentFiles = new Set(consistency.files.filter((item) => !item.consistent).map((item) => item.file));
        const cloneSymbols = changedSymbols.filter((ref) => !inconsistentFiles.has(ref.file));
        const impactItemsOut = [];
        for (const file of analyzedFiles) {
            try {
                impactItemsOut.push(compactImpact(file, await impact(root, file), impactItems));
            } catch (error) {
                impactItemsOut.push({ file, unavailable: error.message });
            }
        }
        const tests: ReturnType<typeof affectedPlan> & { complete?: boolean; inconclusive?: boolean; indexSnapshotConsistent?: boolean; analysisNote?: string } = affectedPlan(root, cfg, { changedFiles, changedSymbols, db });
        tests.complete = analysisComplete && consistency.consistent;
        tests.inconclusive = !tests.complete;
        tests.indexSnapshotConsistent = consistency.consistent;
        tests.analysisNote = tests.complete
            ? undefined
            : analysisComplete
              ? 'affected использует текущий индекс, который не совпадает с выбранным git snapshot'
              : `${omittedFiles.length} files не прошли symbol/snapshot analysis; changed-symbol coverage может быть неполным`;
        const checks = statusSummary(root, cfg, {});
        const relevantChecks = checks.items.filter((item) => changedFiles.includes(item.target));
        const contracts: ReturnType<typeof contractChanges> & { complete?: boolean; analyzedFiles?: number; totalFiles?: number; omittedFiles?: string[] } = contractChanges(root, gitState, analyzedFiles, ranges);
        if (!analysisComplete) {
            contracts.complete = false;
            contracts.truncated = true;
            contracts.analyzedFiles = analyzedFiles.length;
            contracts.totalFiles = changedFiles.length;
            contracts.omittedFiles = omittedFiles;
        } else {
            contracts.complete = true;
        }
        const result = {
            readOnly: true,
            scope: gitState.scope,
            range: gitState.range,
            changedFiles,
            changedFilesTotal: changedFiles.length,
            changedFilesTruncated: false,
            analyzedFiles,
            analysis: {
                complete: analysisComplete,
                totalFiles: changedFiles.length,
                analyzedFiles: analyzedFiles.length,
                omittedCount: omittedFiles.length,
                omittedFiles,
            },
            impactFilesTruncated: changedFiles.length > analyzedFiles.length,
            changedSymbols,
            changedSymbolsTotal: parsed.symbols.length,
            changedSymbolsTotalScope: analysisComplete ? 'all-changed-files' : 'analyzed-files-only',
            changedSymbolsTruncated: !analysisComplete || parsed.symbols.length > changedSymbols.length,
            parseFailures: parsed.failures,
            parseFailuresComplete: analysisComplete,
            snapshotConsistency: consistency,
            impact: impactItemsOut,
            affected: tests,
            cloneHints: cloneHints(db, cfg, cloneSymbols, { threshold: cloneThreshold, maxSymbols: Math.min(12, maxSymbols), k: cloneK }),
            contractChanges: contracts,
            index: indexHealth(db, cfg),
            checks: { count: checks.count, errors: checks.errors, warnings: checks.warnings, stale: checks.items.filter((item) => item.status === 'stale').length, relevant: relevantChecks },
        };
        return fitBudget(result, budgetChars);
    } finally {
        if (!extDb) db.close();
    }
}
