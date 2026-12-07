import type { CodeIntelConfig } from '../core/config.mjs';
// L2-работа (§13.1/§13.5), исполняется detached-воркером по jobId. Тяжёлый путь: тесты/сборка/E2E.
// Полный статанализ check_run пишет нормализованную диагностику в check_cache (как M5).
import { spawnSync } from 'node:child_process';
import { appendFileSync, closeSync, fstatSync, readSync, realpathSync, statSync } from 'node:fs';
import { delimiter, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { openIndexDb } from '../core/db.mjs';
import { runL1, runStaticForFile } from './policy.mjs';
import { resolveAffected } from './affected.mjs';
import { buildCoverageMatrix, coverageAffected } from './coverage.mjs';
import { putResult } from './cache.mjs';
import { diag, Severity } from './normalize.mjs';
import { reindex } from '../index/indexer.mjs';
import { buildChunkWriter, embedPending, embedRebuild } from '../search/chunkPipeline.mjs';
import { scanRoots } from '../catalog/catalog.mjs';
import { rootWriteResource, withResources } from '../coordinator/resourceLease.mjs';
import { readProjectFile, resolveProjectPath, withProjectState } from '../core/paths.mjs';
import { getTrustedSearchPath, trustedExecutable } from '../core/executables.mjs';
import { CodeIntelError, ErrorCode } from '../core/log.mjs';

import { createJobLog } from './jobLog.mjs';

function boundedTail(text, maxLines = 30, maxChars = 8000) {
    const tail = String(text || '').split(/\r?\n/).slice(-maxLines).join('\n');
    return tail.length <= maxChars ? tail : tail.slice(-maxChars);
}

function readLogTail(fd, maxBytes = 128 * 1024) {
    const size = fstatSync(fd).size;
    const length = Math.min(size, maxBytes);
    if (!length) return '';
    const buffer = Buffer.allocUnsafe(length);
    const read = readSync(fd, buffer, 0, length, size - length);
    return boundedTail(buffer.subarray(0, read).toString('utf8'));
}

// Scan the transcript with fixed memory. A full test log can be arbitrarily large,
// while TAP totals and failure names are line-oriented and cheap to extract.
function scanTapLog(fd) {
    let position = 0;
    const buffer = Buffer.allocUnsafe(64 * 1024);
    const decoder = new TextDecoder();
    let carry = '';
    let passed = 0;
    let failed = 0;
    const failures = [];
    const consume = (line) => {
        const passMatch = line.match(/^\s*# pass (\d+)/);
        const failMatch = line.match(/^\s*# fail (\d+)/);
        const failureMatch = line.match(/^\s*not ok \d+ - (.+)$/);
        if (passMatch) passed = Number(passMatch[1]);
        if (failMatch) failed = Number(failMatch[1]);
        if (failureMatch && failures.length < 50) failures.push(failureMatch[1].slice(0, 500));
    };
    for (;;) {
        const read = readSync(fd, buffer, 0, buffer.length, position);
        position += read;
        if (!read) break;
        const text = carry + decoder.decode(buffer.subarray(0, read), { stream: true });
        const lines = text.split(/\r?\n/);
        carry = lines.pop() || '';
        if (carry.length > 8192) carry = carry.slice(-8192);
        for (const line of lines) consume(line);
    }
    carry += decoder.decode();
    if (carry) consume(carry);
    return { passed, failed, failures };
}

function runLogged(root: string, cmd, args, { type, jobId, timeoutMs, env = process.env, tap = false }: { type?: string; jobId?: string; timeoutMs?: number; env?: NodeJS.ProcessEnv; tap?: boolean } = {}) {
    const log = createJobLog(root, type, jobId);
    const header = `# codeintel L2 ${type || 'process'}\n# command: ${cmd} ${args.join(' ')}\n# started: ${new Date().toISOString()}\n`;
    const fd = log.fd;
    try {
        appendFileSync(fd, header, 'utf8');
        const result = spawnSync(cmd, args, {
            cwd: root,
            env: Object.fromEntries(Object.entries(env).filter(([key]) => !/^CODEINTEL_(GATEWAY|EMBEDDING|CLIENT_.*)_TOKEN$/i.test(key))),
            timeout: timeoutMs,
            windowsHide: true,
            shell: false,
            stdio: ['ignore', fd, fd],
        });
        if (result.error) appendFileSync(fd, String(result.error.stack || result.error.message) + '\n');
        appendFileSync(fd, `\n# finished: ${new Date().toISOString()} exit=${result.status} signal=${result.signal || 'none'}\n`);
        return { result, tail: readLogTail(fd), summary: tap ? scanTapLog(fd) : undefined,
            logPath: log.abs, logBytes: fstatSync(fd).size };
    } finally { closeSync(fd); }
}

// Прогон серверных node:test файлов; разбор TAP-сводки node --test.
function runNodeTests(root: string, files: string[], { type = 'node-test', jobId }: { type?: string; jobId?: string } = {}) {
    if (!files.length) return { passed: 0, failed: 0, failures: [], testsRun: 0 };
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT; // не ломать вложенный node:test, если родитель сам под node:test
    const targets = [...new Map(files.map(file => {
        const target = resolveProjectPath(root, file, { missing: true });
        return [target.identity || target.abs, target] as const;
    })).values()];
    const missing = targets.filter(target => !target.exists);
    if (missing.length) {
        const log = createJobLog(root, type, jobId);
        const failures = missing.map(target => `test file is missing: ${target.rel}`);
        try {
            appendFileSync(log.fd, failures.join('\n') + '\n');
            return { passed: 0, failed: missing.length, failures: failures.slice(0, 50), exit: 1, testsRun: 0,
                signal: null, tail: readLogTail(log.fd), logPath: log.abs, logBytes: fstatSync(log.fd).size };
        } finally { closeSync(log.fd); }
    }
    const logged = runLogged(root, process.execPath, ['--test', '--experimental-test-module-mocks', '--test-reporter=tap', ...targets.map(target => target.abs)], {
        type,
        jobId,
        env,
        timeoutMs: 300000, tap: true,
    });
    const r = logged.result;
    const summary = logged.summary;
    const processFailed = Boolean(r.error || r.signal || r.status !== 0);
    if (processFailed && summary.failed === 0) summary.failed = Math.max(1, summary.failures.length);
    if (processFailed && summary.failures.length === 0) {
        summary.failures.push(r.error?.message || `test process failed: exit=${r.status ?? 'none'} signal=${r.signal || 'none'}; ${logged.tail}`);
    }
    return {
        passed: summary.passed,
        failed: summary.failed,
        testsRun: r.status === 0 && !r.error ? targets.length : null,
        failures: summary.failures,
        exit: r.status,
        signal: r.signal || null,
        error: r.error?.message,
        tail: logged.tail,
        logPath: logged.logPath,
        logBytes: logged.logBytes,
    };
}

export function pnpmInvocation(root: string, { platform = process.platform, path = process.env.PATH ?? '' }: { platform?: any; path?: string } = {}) {
    const managed = /^(PATH|NPM_CONFIG_MANAGE_PACKAGE_MANAGER_VERSIONS|PNPM_CONFIG_PM_ON_FAIL)$/i;
    const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !managed.test(key))),
        PATH: getTrustedSearchPath(path, root), COREPACK_ENV_FILE: '0', COREPACK_ENABLE_PROJECT_SPEC: '0',
        COREPACK_ENABLE_AUTO_PIN: '0', COREPACK_ENABLE_UNSAFE_CUSTOM_URLS: '0',
        npm_config_manage_package_manager_versions: 'false', PNPM_CONFIG_PM_ON_FAIL: 'ignore' };
    if (platform === 'win32' && process.env.CODEINTEL_PNPM_JS) {
        const configured = process.env.CODEINTEL_PNPM_JS;
        if (!isAbsolute(configured)) throw new CodeIntelError(ErrorCode.BAD_ARGS, 'CODEINTEL_PNPM_JS должен быть абсолютным путём');
        const file = realpathSync.native(configured);
        const rel = relative(realpathSync.native(root), file);
        if ((!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)) || !/\.[cm]?js$/i.test(file) || !statSync(file).isFile()) {
            throw new CodeIntelError(ErrorCode.BAD_ARGS, 'нужна доверенная JS-точка входа pnpm вне проекта');
        }
        return { command: process.execPath, args: [file], env };
    }
    try { return { command: trustedExecutable('pnpm', { excludedRoot: root, path }), args: [], env }; }
    catch (error) { if (platform !== 'win32') throw error; }
    // npm and Corepack Windows shims point to JS entry points next to their installation.
    const entries = ['node_modules/pnpm/bin/pnpm.cjs', 'node_modules/corepack/dist/pnpm.js', 'node_modules/corepack/dist/pnpm.cjs'];
    const roots = getTrustedSearchPath(path + delimiter + dirname(process.execPath), root).split(delimiter);
    const project = realpathSync.native(root);
    for (const dir of roots) {
        for (const entry of entries) {
            let file;
            try { file = realpathSync.native(join(dir, entry)); if (!statSync(file).isFile()) continue; }
            catch { continue; }
            const rel = relative(project, file);
            if (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)) continue;
            return { command: process.execPath, args: [file], env };
        }
    }
    throw new CodeIntelError(ErrorCode.BAD_ARGS, 'доверенная установка pnpm не найдена');
}

function runCmd(root: string, cmd, args, timeoutMs = 600000, { type = 'command', jobId }: { type?: string; jobId?: string } = {}) {
    const invocation = cmd === 'pnpm' ? pnpmInvocation(root) : { command: cmd, args: [], env: undefined };
    const logged = runLogged(root, invocation.command, [...invocation.args, ...args], { type, jobId, timeoutMs, env: invocation.env });
    const r = logged.result;
    return {
        exit: r.status,
        signal: r.signal || null,
        error: r.error?.message,
        ok: r.status === 0 && !r.error,
        tail: logged.tail,
        logPath: logged.logPath,
        logBytes: logged.logBytes,
    };
}

// Диспетчер L2-работы. Возвращает result для finishJob.
export async function runJobWork(root: string, cfg: CodeIntelConfig, type, payload: Record<string, any> = {}, options: Record<string, any> = {}) {
    return withProjectState(() => runJobInProjectState(root, cfg, type, payload, options));
}

async function runJobInProjectState(root: string, cfg: CodeIntelConfig, type, payload, { onProgress, jobId, deadline }: { onProgress?: (data: unknown) => void; jobId?: string; deadline?: number }) {
    // catalog_scan — глобальная операция и не требует project index. Остальные L2 используют
    // index.db; открытие остаётся вне switch, чтобы один job делил один connection.
    const db = type === 'catalog_scan' ? null : openIndexDb(root, { embedDim: cfg.embedDim });
    try {
        switch (type) {
            case 'check_run': {
                return await withResources([rootWriteResource(root)], async () => {
                    const targets = payload.targets || payload.changedFiles || [];
                    const statuses = {};
                    for (const t of targets) statuses[t] = await runStaticForFile(db, root, cfg, t);
                    return { type, targets: targets.length, statuses };
                });
            }
            case 'test_affected': {
                const changedFiles = (payload.changedFiles || []).map(file => resolveProjectPath(root, file, { missing: true }).rel);
                const aff = resolveAffected(root, cfg, { changedFiles, changedSymbols: payload.changedSymbols || [] });
                let serverTests = aff.serverTests === 'ALL' ? listServerTests(root, db) : aff.serverTests;
                // coverage-matrix уточняет (моки/динамика) — добавляем тесты, покрывающие изменённые функции.
                const covTests = coverageAffected(db, { changedFiles, changedSymbols: payload.changedSymbols });
                serverTests = [...new Set([...serverTests, ...covTests])].filter(file => !file.startsWith('apps/web/'));
                const res = runNodeTests(root, serverTests, { type: 'test-affected', jobId });
                const fromCoverage = covTests.filter(file => file.startsWith('apps/web/'));
                const webFiles = aff.vitest.affectedTestFiles === 'ALL'
                    ? (resolveProjectPath(root, 'apps/web', { missing: true, directory: true }).exists ? 'ALL' : fromCoverage)
                    : [...new Set([...aff.vitest.affectedTestFiles, ...fromCoverage])];
                const webPlan = { ...aff.vitest, affectedTestFiles: webFiles };
                const webPlanned = webFiles.length > 0 || webPlan.related.length > 0;
                const complete = !webPlanned && res.testsRun > 0;
                await withResources([rootWriteResource(root)], async () => {
                    if (complete || res.failed) writeTestResult(db, root, cfg, 'affected', res);
                    else db.prepare("DELETE FROM check_cache WHERE target='tests:affected' AND check_type='node-test'").run();
                });
                return { type, affected: aff, complete, status: res.failed ? 'failed' : complete ? 'passed' : 'incomplete',
                    web: { status: webPlanned ? 'not-run' : 'not-applicable', plan: webPlan }, serverTestsRun: res.testsRun, ...res };
            }
            case 'test_full': {
                let res;
                const script = resolveProjectPath(root, 'scripts/run-tests.mjs', { missing: true });
                if (script.exists) res = wrapCmd(runCmd(root, process.execPath, [script.abs], 600000, { type: 'test-full', jobId }));
                else res = runNodeTests(root, listServerTests(root, db), { type: 'test-full', jobId });
                await withResources([rootWriteResource(root)], async () => writeTestResult(db, root, cfg, 'full', res));
                return { type, ...res };
            }
            case 'build': {
                const target = resolveProjectPath(root, 'apps/web', { missing: true, directory: true });
                if (target.exists) resolveProjectPath(root, 'apps/web/package.json');
                const web: Partial<ReturnType<typeof runCmd>> & { ok: boolean; tail: string } = target.exists ? runCmd(root, 'pnpm', ['--dir', target.abs, 'run', 'build'], 600000, { type: 'build-web', jobId }) : { ok: true, tail: 'no apps/web' };
                return { type, web: { ok: web.ok, exit: web.exit, signal: web.signal, error: web.error, tail: web.tail, logPath: web.logPath, logBytes: web.logBytes } };
            }
            case 'e2e': {
                const script = payload.script === undefined ? 'test:e2e' : payload.script;
                if (typeof script !== 'string' || !script.trim() || script.startsWith('-')
                    || (script.startsWith('/') && script.endsWith('/')) || /[\x00-\x1f\x7f]/u.test(script)) {
                    throw new CodeIntelError(ErrorCode.BAD_ARGS, 'некорректное имя pnpm-скрипта');
                }
                const manifest = JSON.parse(readProjectFile(root, 'package.json'));
                if (typeof manifest.scripts?.[script] !== 'string' || !Object.hasOwn(manifest.scripts, script)) {
                    throw new CodeIntelError(ErrorCode.BAD_ARGS, 'pnpm-скрипт отсутствует в package.json проекта');
                }
                const r = runCmd(root, 'pnpm', ['run', script], 600000, { type: 'e2e', jobId });
                return { type, ok: r.ok, exit: r.exit, signal: r.signal, error: r.error, tail: r.tail, logPath: r.logPath, logBytes: r.logBytes };
            }
            case 'coverage': {
                const tests = payload.testFiles && payload.testFiles.length ? payload.testFiles : listServerTests(root, db);
                const m = await withResources([rootWriteResource(root)], async () => buildCoverageMatrix(db, root, tests, { timeoutMs: payload.timeoutMs, jobId }));
                return { type, ...m };
            }
            case 'reindex': {
                return await withResources([rootWriteResource(root)], async () => {
                    onProgress?.({ phase: 'reconcile', completed: 0 });
                    const stats = reindex(root, cfg, { onChangedFile: buildChunkWriter(cfg), full: !!payload.full, lease: false });
                    onProgress?.({ phase: 'reconcile', completed: stats.scanned, total: stats.scanned, chunksPending: true });
                    const embed = payload.noEmbed
                        ? null
                        : await withResources(['ollama-background'], () => embedPending(root, cfg, {
                            limit: payload.limit,
                            deadline,
                            lease: false,
                            onProgress: (value) => onProgress?.({ phase: 'embedding', ...value }),
                        }));
                    // full=true перечанкивает все файлы, но L1 должен проверять только реальную content delta,
                    // иначе rebuild индекса неожиданно запускает сотни static checks по неизменному проекту.
                    if (!payload.noChecks && stats.contentChangedRels?.length) {
                        onProgress?.({ phase: 'checks', completed: 0, total: stats.contentChangedRels.length });
                        await runL1(root, cfg, stats.contentChangedRels);
                    }
                    onProgress?.({ phase: 'done', completed: 1, total: 1 });
                    return { type, ...stats, embed };
                });
            }
            case 'embed_rebuild': {
                return { type, ...(await embedRebuild(root, cfg, {
                    deadline, onProgress: (value) => onProgress?.({ phase: 'embedding', ...value }),
                })) };
            }
            case 'catalog_scan': {
                return { type, ...scanRoots(cfg) };
            }
            default:
                return { type, error: 'неизвестный тип L2-задачи' };
        }
    } finally {
        db?.close();
    }
}

function listServerTests(root: string, db) {
    return db
        .prepare("SELECT path FROM files WHERE path LIKE 'test/%' OR path LIKE '%.test.mjs'")
        .all()
        .map((r) => r.path)
        .filter((p) => !p.startsWith('apps/web/'));
}

function wrapCmd(r) {
    return {
        passed: r.ok ? 1 : 0,
        failed: r.ok ? 0 : 1,
        failures: r.ok ? [] : [r.tail],
        exit: r.exit,
        signal: r.signal,
        error: r.error,
        logPath: r.logPath,
        logBytes: r.logBytes,
    };
}

function writeTestResult(db, root: string, cfg: CodeIntelConfig, target, res) {
    const diagnostics = (res.failures || []).map((msg) => diag({ source: 'node:test', file: join(root, 'test'), severity: Severity.Error, code: 'test-fail', message: String(msg).slice(0, 300) }));
    putResult(db, root, { target: `tests:${target}`, checkType: 'node-test', runnerVersion: process.version, diagnostics, ttlMs: cfg.checkTtlMs });
}
