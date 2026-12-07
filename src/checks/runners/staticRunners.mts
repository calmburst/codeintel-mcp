// Раннеры статанализа (§13.3): prettier (API) → eslint (--cache content) → tsc (LanguageService, тёплый кеш).
// Инструменты резолвятся из ЦЕЛЕВОГО проекта (его node_modules), не из codeintel.
// Каждый раннер возвращает {available, version, diagnostics, skipped?} в нормализованном LSP-формате.
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { diag, Severity } from '../normalize.mjs';
import { nearestUp } from '../cacheKey.mjs';
import { hashContent } from '../../core/hash.mjs';
import { log } from '../../core/log.mjs';
import { readOrdinaryFile, resolveProjectPath } from '../../core/paths.mjs';

// Резолвим инструмент от пути ФАЙЛА: Node идёт вверх по node_modules (apps/web/node_modules → root) —
// в pnpm-монорепо typescript/eslint могут жить в пакете, а не в корне.
function targetRequire(root: string, relPath) {
    return createRequire(resolveProjectPath(root, relPath || 'package.json', { missing: true }).abs);
}

function loadFailure(req: NodeRequire, name: string, root: string, rel: string, error: Error) {
    // Resolution and module evaluation fail for different reasons. Only an absent package is optional.
    const exists = (req.resolve.paths(name) || []).some(dir => existsSync(resolve(dir, name, 'package.json')));
    if (!exists) return { available: false, version: '', diagnostics: [], skipped: name + '-not-resolved' };
    return { available: true, version: '', diagnostics: [diag({ source: name === 'typescript' ? 'tsc' : name,
        file: resolve(root, rel), severity: Severity.Error, code: 'RUNNER_LOAD_FAILED', message: error.message })] };
}

export async function runPrettier(root: string, relPath) {
    const req = targetRequire(root, relPath);
    let prettier, version;
    try {
        prettier = req('prettier');
        version = req('prettier/package.json').version;
    } catch (error) {
        return loadFailure(req, 'prettier', root, relPath, error);
    }
    const target = resolveProjectPath(root, relPath);
    const abs = resolve(root, target.rel);
    const src = readOrdinaryFile(target.abs, target);
    try {
        const options = (await prettier.resolveConfig(abs)) || {};
        options.filepath = abs;
        const ok = await prettier.check(src, options);
        return {
            available: true,
            version,
            diagnostics: ok ? [] : [diag({ source: 'prettier', file: abs, severity: Severity.Warning, code: 'prettier/format', message: 'файл не отформатирован по prettier', fixable: true })],
        };
    } catch (e) {
        return { available: true, version, diagnostics: [diag({ source: 'prettier', file: abs, severity: Severity.Error, code: 'PRETTIER_RUNNER_FAILED', message: 'prettier: ' + e.message })] };
    }
}

export async function runEslint(root: string, relPath) {
    const req = targetRequire(root, relPath);
    let ESLint, version;
    try {
        ({ ESLint } = req('eslint'));
        version = req('eslint/package.json').version;
    } catch (error) {
        return loadFailure(req, 'eslint', root, relPath, error);
    }
    const abs = resolveProjectPath(root, relPath).abs;
    try {
        const eslint = new ESLint({ cwd: root, cache: true, cacheStrategy: 'content', errorOnUnmatchedPattern: false });
        if (await eslint.isPathIgnored(abs)) return { available: true, version, diagnostics: [], skipped: 'eslint-ignored' };
        const results = await eslint.lintFiles([abs]);
        const diagnostics = [];
        for (const r of results)
            for (const m of r.messages)
                diagnostics.push(
                    diag({
                        source: 'eslint',
                        file: r.filePath,
                        line: m.line || 1,
                        character: m.column || 1,
                        endLine: m.endLine,
                        endCharacter: m.endColumn,
                        severity: m.severity === 2 ? Severity.Error : Severity.Warning,
                        code: m.ruleId,
                        message: m.message,
                        fixable: !!m.fix,
                    }),
                );
        return { available: true, version, diagnostics };
    } catch (e) {
        log.debug('eslint runner', e.message);
        return { available: true, version, diagnostics: [diag({ source: 'eslint', file: abs, severity: Severity.Error, code: 'ESLINT_RUNNER_FAILED', message: 'eslint: ' + e.message })] };
    }
}

// Тёплый кеш LanguageService на tsconfig — приближение «прогретого tsserver» (§13.3); в шлюзе M8 живёт постоянно.
const lsCache = new Map();

function getLanguageService(ts, tsconfigPath, root: string) {
    let entry = lsCache.get(tsconfigPath);
    const { config, error } = ts.readConfigFile(tsconfigPath, ts.sys.readFile);
    if (error) throw new Error(ts.flattenDiagnosticMessageText(error.messageText, ' '));
    const parsed = ts.parseJsonConfigFileContent(config, ts.sys, tsconfigPath.replace(/[^\\/]+$/, ''));
    if (parsed.errors?.length) throw new Error(parsed.errors.map(d => ts.flattenDiagnosticMessageText(d.messageText, ' ')).join('\n'));
    const configKey = JSON.stringify([parsed.options, parsed.fileNames, parsed.projectReferences]);
    if (entry?.configKey === configKey && entry.ts === ts) return entry;
    entry?.service.dispose();
    lsCache.delete(tsconfigPath);
    const versions = new Map();
    const host = {
        getScriptFileNames: () => parsed.fileNames,
        getScriptVersion: (f) => {
            try {
                return hashContent(readFileSync(f, 'utf8'));
            } catch {
                return versions.get(f) || '0';
            }
        },
        getScriptSnapshot: (f) => {
            try {
                return ts.ScriptSnapshot.fromString(readFileSync(f, 'utf8'));
            } catch {
                return undefined;
            }
        },
        getCurrentDirectory: () => root,
        getCompilationSettings: () => parsed.options,
        getDefaultLibFileName: (o) => ts.getDefaultLibFilePath(o),
        fileExists: ts.sys.fileExists,
        readFile: ts.sys.readFile,
        readDirectory: ts.sys.readDirectory,
        directoryExists: ts.sys.directoryExists,
        getDirectories: ts.sys.getDirectories,
    };
    const service = ts.createLanguageService(host, ts.createDocumentRegistry());
    entry = { service, ts, options: parsed.options, configKey };
    lsCache.set(tsconfigPath, entry);
    return entry;
}

export async function runTsc(root: string, relPath) {
    const req = targetRequire(root, relPath);
    let ts, version;
    try {
        ts = req('typescript');
        version = req('typescript/package.json').version;
    } catch (error) {
        return loadFailure(req, 'typescript', root, relPath, error);
    }
    if (!/\.(?:[mc]?ts|tsx)$/i.test(relPath)) return { available: false, version, diagnostics: [], skipped: 'not-ts' };
    const target = resolveProjectPath(root, relPath).abs;
    const tsconfig = nearestUp(relPath, root, 'tsconfig.json');
    if (!tsconfig) return { available: false, version, diagnostics: [], skipped: 'no-tsconfig' };
    const abs = target.replace(/\\/g, '/');
    try {
        if (Number(version.split('.')[0]) >= 7) {
            const apiModule: typeof import('typescript/unstable/sync') =
                await import(pathToFileURL(req.resolve('typescript/unstable/sync')).href);
            const api = new apiModule.API({ cwd: root });
            try {
                const snapshot = api.updateSnapshot({ openProjects: [tsconfig] });
                const program = snapshot.getProject(tsconfig)?.program;
                const configErrors = program?.getConfigFileParsingDiagnostics() ?? [];
                if (configErrors.length) return { available: true, version, diagnostics: configErrors.map(d =>
                    diag({ source: 'tsc', file: tsconfig, severity: Severity.Error, code: 'TS' + d.code, message: d.text })) };
                const source = program?.getSourceFile(abs);
                if (!source) return { available: false, version, diagnostics: [], skipped: 'not-in-project' };
                const errors = [...program.getSyntacticDiagnostics(abs), ...program.getSemanticDiagnostics(abs)];
                const diagnostics = errors.map(d => {
                    const pos = source.getLineAndCharacterOfPosition(d.pos);
                    return diag({ source: 'tsc', file: abs, line: pos.line + 1, character: pos.character + 1,
                        severity: d.category === apiModule.DiagnosticCategory.Error ? Severity.Error : Severity.Warning,
                        code: 'TS' + d.code, message: d.text });
                });
                return { available: true, version, diagnostics };
            } finally { api.close(); }
        }
        const { service } = getLanguageService(ts, tsconfig, root);
        const ds = [...service.getSyntacticDiagnostics(abs), ...service.getSemanticDiagnostics(abs)];
        const diagnostics = ds.map((d) => {
            const pos = d.file && d.start != null ? d.file.getLineAndCharacterOfPosition(d.start) : { line: 0, character: 0 };
            return diag({
                source: 'tsc',
                file: abs,
                line: pos.line + 1,
                character: pos.character + 1,
                severity: d.category === ts.DiagnosticCategory.Error ? Severity.Error : Severity.Warning,
                code: 'TS' + d.code,
                message: ts.flattenDiagnosticMessageText(d.messageText, ' '),
            });
        });
        return { available: true, version, diagnostics };
    } catch (e) {
        return { available: true, version, diagnostics: [diag({ source: 'tsc', file: abs, severity: Severity.Error, code: 'TSC_RUNNER_FAILED', message: 'tsc: ' + e.message })] };
    }
}

// Серверный «build-статус» (§13.5): node --check (синтаксис) для .mjs/.cjs/.js.
export function runNodeCheck(root: string, relPath) {
    if (!/\.(mjs|cjs|js)$/i.test(relPath)) return { available: false, diagnostics: [], skipped: 'not-node' };
    const abs = resolveProjectPath(root, relPath).abs;
    try {
        execFileSync(process.execPath, ['--check', abs], { stdio: 'pipe' });
        return { available: true, version: process.version, diagnostics: [] };
    } catch (e) {
        const msg = (e.stderr || '').toString();
        const m = msg.match(/:(\d+)\n/) || msg.match(/:(\d+):/);
        return {
            available: true,
            version: process.version,
            diagnostics: [diag({ source: 'build', file: abs, line: m ? +m[1] : 1, severity: Severity.Error, code: 'node-check', message: msg.split('\n').slice(0, 4).join(' ').slice(0, 300) })],
        };
    }
}

export function clearLsCache() {
    lsCache.clear();
}
