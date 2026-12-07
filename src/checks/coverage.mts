// Coverage-matrix (§13.4): «тест → множество покрытых функций/файлов». Авторитетный источник для случаев,
// невидимых статическому функц-графу (моки, динамические импорты). Строится на L2-прогоне с покрытием
// (NODE_V8_COVERAGE), хранится в таблице coverage_matrix. На idle (L1) НЕ пересчитывается.
import { spawnSync } from 'node:child_process';
import { appendFileSync, closeSync, fstatSync, mkdtempSync, readSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { log } from '../core/log.mjs';
import { readProjectFile, resolveProjectPath } from '../core/paths.mjs';

import { createJobLog } from './jobLog.mjs';

function boundedLogSegment(fd, start, end, limit = 5000) {
    const size = Math.max(0, end - start);
    if (!size) return '';

    if (size <= limit) {
        const buffer = Buffer.alloc(size);
        readSync(fd, buffer, 0, size, start);
        return buffer.toString('utf8');
    }
    const tail = Math.min(1600, Math.floor(limit / 3));
    const head = limit - tail;
    const a = Buffer.alloc(head);
    const b = Buffer.alloc(tail);
    readSync(fd, a, 0, head, start);
    readSync(fd, b, 0, tail, end - tail);
    return `${a.toString('utf8')}\n... output compact; full output in durable log ...\n${b.toString('utf8')}`;
}

// Legacy public name retained, but deliberately read-only. Schema ownership belongs to
// core/schema.mjs: an affected-plan/context-pack read must never mutate an old index.
export function ensureCoverageTable(db) {
    try {
        return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='coverage_matrix'").get());
    } catch {
        return false;
    }
}

// Разобрать V8-покрытие из каталога: вернуть множество {path, fn} покрытых функций проекта (count>0).
function parseV8Coverage(covDir, root: string, testRel) {
    const test = resolveProjectPath(root, testRel, { missing: true });
    const covered = new Set<string>();
    let testObserved = false;
    const files = readdirSync(covDir).filter(f => f.startsWith('coverage') && f.endsWith('.json'));
    if (!files.length) throw new Error('V8 coverage report missing');
    for (const f of files) {
        const data = JSON.parse(readProjectFile(covDir, f));
        if (!Array.isArray(data?.result) || !data.result.length) throw new Error('invalid V8 coverage report');
        for (const r of data.result) {
            if (typeof r?.url !== 'string' || !Array.isArray(r.functions)) throw new Error('invalid V8 script coverage');
            for (const fn of r.functions) {
                if (typeof fn?.functionName !== 'string' || !Array.isArray(fn.ranges) || !fn.ranges.length
                    || !fn.ranges.every(rg => Number.isSafeInteger(rg?.count) && rg.count >= 0
                        && Number.isSafeInteger(rg.startOffset) && Number.isSafeInteger(rg.endOffset)
                        && rg.startOffset >= 0 && rg.endOffset >= rg.startOffset)) throw new Error('invalid V8 function coverage');
            }
            if (!r.url.startsWith('file:')) continue;
            let target;
            try {
                target = resolveProjectPath(root, fileURLToPath(r.url));
            } catch {
                continue;
            }
            const rel = target.rel;
            if (rel.split('/').includes('node_modules')) continue;
            if (target.identity === test.identity) {
                if (r.functions.some(fn => fn.ranges.some(range => range.count > 0))) testObserved = true;
                continue;
            }
            for (const fn of r.functions || []) {
                const executed = (fn.ranges || []).some((rg) => rg.count > 0);
                if (executed && fn.functionName) covered.add(rel + '::' + fn.functionName);
            }
        }
    }
    if (!testObserved) throw new Error('V8 coverage report does not include execution of ' + testRel);
    return [...covered].map((s) => {
        const i = s.lastIndexOf('::');
        return { path: s.slice(0, i), fn: s.slice(i + 2) };
    });
}

// Построить матрицу для набора серверных test-файлов (node:test). Каждый тест прогоняется отдельно с покрытием.
function compactDiagnostic(value, limit = 2000) {
    const text = String(value || '').trim();
    if (text.length <= limit) return text;
    const tail = Math.min(600, Math.floor(limit / 3));
    return `${text.slice(0, limit - tail - 22)}\n... output compact ...\n${text.slice(-tail)}`;
}

function failureDiagnostic(testFile, result, error = null) {
    const processError = result?.error || error;
    const timedOut = processError?.code === 'ETIMEDOUT';
    return {
        testFile,
        status: Number.isInteger(result?.status) ? result.status : null,
        signal: result?.signal || null,
        timedOut,
        error: processError?.message || error?.message || null,
        stdout: compactDiagnostic(result?.combinedOutput ?? result?.stdout),
        stderr: compactDiagnostic(result?.stderr),
        logPath: result?.logPath || null,
    };
}

export function buildCoverageMatrix(db, root: string, testFiles, { timeoutMs = 120000, jobId }: { timeoutMs?: number; jobId?: string } = {}) {
    if (!ensureCoverageTable(db)) {
        return {
            built: false,
            tests: testFiles.length,
            succeeded: 0,
            failed: testFiles.length,
            stale: testFiles.length,
            entries: 0,
            failures: [{ testFile: null, status: null, signal: null, timedOut: false, error: 'coverage_matrix отсутствует в схеме индекса', stdout: '', stderr: '' }],
        };
    }
    const ins = db.prepare('INSERT OR REPLACE INTO coverage_matrix(test_file, covered_path, covered_fn, updated_at) VALUES(?,?,?,?)');
    const del = db.prepare('DELETE FROM coverage_matrix WHERE test_file=?');
    const durableLog = createJobLog(root, 'coverage', jobId);
    try {
        appendFileSync(durableLog.fd, `# codeintel L2 coverage\n# started: ${new Date().toISOString()}\n`, 'utf8');
        let total = 0;
        let succeeded = 0;
        const failures = [];
        for (const tf of testFiles) {
            const covDir = mkdtempSync(join(tmpdir(), 'ci-cov-'));
            try {
                // NODE_TEST_CONTEXT, унаследованный, если родитель сам идёт под node:test, ломает вложенный прогон — чистим.
                const env: NodeJS.ProcessEnv = { ...process.env, NODE_V8_COVERAGE: covDir };
                delete env.NODE_TEST_CONTEXT;
                // Every coverage invocation already targets one test file. Running it without the
                // test runner's default process isolation keeps the timeout boundary on the actual
                // test process. Otherwise Windows can leave the isolated worker alive after
                // spawnSync times out, temporarily locking the project/coverage directory.
                delete env.CODEINTEL_GATEWAY_TOKEN;
                delete env.CODEINTEL_EMBEDDING_TOKEN;
                for (const key of Object.keys(env)) if (/^CODEINTEL_CLIENT_.*_TOKEN$/i.test(key)) delete env[key];
                const testArgs = ['--test', '--test-isolation=none', '--experimental-test-module-mocks', resolveProjectPath(root, tf).abs];
                appendFileSync(durableLog.fd, `\n# test: ${tf}\n# command: ${process.execPath} ${testArgs.join(' ')}\n`, 'utf8');
                const outputStart = fstatSync(durableLog.fd).size;
                const fd = durableLog.fd;
                const result: ReturnType<typeof spawnSync> & { combinedOutput?: string; logPath?: string } = spawnSync(process.execPath, testArgs, {
                    cwd: root,
                    env,
                    timeout: timeoutMs,
                    windowsHide: true, // не открывать консольное окно на каждый тест-файл (Windows)
                    stdio: ['ignore', fd, fd],
                });
                const outputEnd = fstatSync(durableLog.fd).size;
                result.combinedOutput = boundedLogSegment(durableLog.fd, outputStart, outputEnd);
                result.logPath = durableLog.abs;
                if (result.error) appendFileSync(durableLog.fd, `\n# spawn error: ${result.error.stack || result.error.message}\n`, 'utf8');
                appendFileSync(durableLog.fd, `\n# test finished: exit=${result.status} signal=${result.signal || 'none'}\n`, 'utf8');
                if (result.error || result.signal || result.status !== 0) {
                    const diagnostic = failureDiagnostic(tf, result);
                    failures.push(diagnostic);
                    // Last known-good rows remain authoritative-but-stale. Never replace them with
                    // partial V8 output from a failed/timed-out/signalled test process.
                    log.warn('coverage', tf, diagnostic.error || `exit ${diagnostic.status ?? diagnostic.signal ?? 'unknown'}`);
                    continue;
                }
                let covered;
                try {
                    covered = parseV8Coverage(covDir, root, tf);
                    db.exec('BEGIN');
                    del.run(tf);
                    const updatedAt = Date.now();
                    for (const c of covered) ins.run(tf, c.path, c.fn, updatedAt);
                    db.exec('COMMIT');
                } catch (error) {
                    try {
                        db.exec('ROLLBACK');
                    } catch {
                        // Preserve the original write failure below.
                    }
                    failures.push(failureDiagnostic(tf, result, error));
                    log.warn('coverage', tf, error.message);
                    continue;
                }
                total += covered.length;
                succeeded++;
                log.debug('coverage', tf, covered.length, 'функций');
            } catch (e) {
                failures.push(failureDiagnostic(tf, null, e));
                log.warn('coverage', tf, e.message);
            } finally {
                rmSync(covDir, { recursive: true, force: true });
            }
        }
        return {
            built: true,
            tests: testFiles.length,
            succeeded,
            failed: failures.length,
            stale: failures.length,
            entries: total,
            failures,
            logPath: durableLog.abs,
            logBytes: fstatSync(durableLog.fd).size,
        };
    } finally { closeSync(durableLog.fd); }
}

function symbolRef(value) {
    if (typeof value === 'string') return { name: value, file: null };
    const name = value?.name || value?.symbol || null;
    const file = value?.file || value?.path || null;
    return { name, file: file ? String(file).replace(/\\/g, '/').replace(/^\.\//, '') : null };
}

// Детальная affected-выдача нужна агентскому планировщику: список тестов плюс точная причина.
// Qualified symbol ({name,file}) сужает coverage до пары covered_path+covered_fn; строка сохраняет
// старое широкое поведение по имени для обратной совместимости.
export function coverageAffectedDetailed(db, { changedFiles = [], changedSymbols = [] }: { changedFiles?: string[]; changedSymbols?: (string | { name: string; file?: string; kind?: string; line?: number })[] } = {}) {
    if (!ensureCoverageTable(db)) return { built: false, tests: [], reasons: {} };
    const tests = new Set<string>();
    const reasons = new Map<string, Array<{ file: string; symbol?: string }>>();
    const add = (test, reason) => {
        tests.add(test);
        if (!reasons.has(test)) reasons.set(test, []);
        const key = JSON.stringify(reason);
        if (!reasons.get(test).some((item) => JSON.stringify(item) === key)) reasons.get(test).push(reason);
    };
    if (changedSymbols.length) {
        const byName = db.prepare('SELECT DISTINCT test_file,covered_path FROM coverage_matrix WHERE covered_fn=?');
        const byQualified = db.prepare('SELECT DISTINCT test_file,covered_path FROM coverage_matrix WHERE covered_fn=? AND covered_path=?');
        for (const value of changedSymbols) {
            const ref = symbolRef(value);
            if (!ref.name) continue;
            const rows = ref.file ? byQualified.all(ref.name, ref.file) : byName.all(ref.name);
            for (const row of rows) add(row.test_file, { via: 'coverage-symbol', symbol: ref.name, file: row.covered_path });
        }
    }
    if (changedFiles.length) {
        const q = db.prepare('SELECT DISTINCT test_file FROM coverage_matrix WHERE covered_path=?');
        for (const raw of changedFiles) {
            const file = String(raw).replace(/\\/g, '/').replace(/^\.\//, '');
            for (const row of q.all(file)) add(row.test_file, { via: 'coverage-file', file });
        }
    }
    const sorted = [...tests].sort();
    return { built: true, tests: sorted, reasons: Object.fromEntries(sorted.map((test) => [test, reasons.get(test)])) };
}

// Affected по coverage-matrix: тесты, чьё покрытие включает изменённые функции (авторитет для моков).
export function coverageAffected(db, opts: Record<string, any> = {}) {
    return coverageAffectedDetailed(db, opts).tests;
}

export function coverageMatrixSize(db) {
    if (!ensureCoverageTable(db)) return 0;
    try {
        return db.prepare('SELECT COUNT(*) c FROM coverage_matrix').get().c;
    } catch {
        return 0;
    }
}
