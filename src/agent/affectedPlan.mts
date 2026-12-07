import type { CodeIntelConfig } from '../core/config.mjs';
// Read-only affected-test plan: объединяет статический resolver и coverage matrix, но никогда
// не запускает процесс/задачу. Это безопасная разведка перед явным test_affected.
import { openIndexDb } from '../core/db.mjs';
import { resolveAffected } from '../checks/affected.mjs';
import { coverageAffectedDetailed, coverageMatrixSize } from '../checks/coverage.mjs';

const WEB_PREFIX = 'apps/web/';

function normalizeFile(file) {
    const path = String(file || '');
    return (process.platform === 'win32' ? path.replace(/\\/g, '/') : path).replace(/^\.\//, '');
}

function mergeReason(map, test, reason) {
    if (!map.has(test)) map.set(test, []);
    const key = JSON.stringify(reason);
    if (!map.get(test).some((item) => JSON.stringify(item) === key)) map.get(test).push(reason);
}

export function affectedPlan(root: string, cfg: CodeIntelConfig, { changedFiles = [], changedSymbols = [], db: extDb }: { changedFiles?: string[]; changedSymbols?: (string | { name: string; file?: string; kind?: string; line?: number })[]; db?: ReturnType<typeof openIndexDb> } = {}) {
    const files = [...new Set(changedFiles.map(normalizeFile).filter(Boolean))];
    const db = extDb || openIndexDb(root, { embedDim: cfg.embedDim });
    try {
        const staticResult = resolveAffected(root, cfg, { changedFiles: files, changedSymbols, db });
        const coverage = coverageAffectedDetailed(db, { changedFiles: files, changedSymbols });
        const reasons = new Map(Object.entries(staticResult.reasons || {}));
        for (const [test, items] of Object.entries(coverage.reasons as Record<string, unknown[]>)) for (const reason of items) mergeReason(reasons, test, reason);

        const server = new Set<string>(staticResult.serverTests === 'ALL' ? [] : staticResult.serverTests);
        const vitest = new Set<string>(staticResult.vitest.affectedTestFiles === 'ALL' ? [] : staticResult.vitest.affectedTestFiles);
        if (!staticResult.degraded) {
            for (const test of coverage.tests) (test.startsWith(WEB_PREFIX) ? vitest : server).add(test);
        }
        const tests = [...new Set([...server, ...vitest, ...coverage.tests])]
            .sort()
            .map((file) => ({ file, runner: file.startsWith(WEB_PREFIX) ? 'vitest' : 'node:test', reasons: reasons.get(file) || [] }));

        return {
            readOnly: true,
            launched: false,
            changedFiles: files,
            changedSymbols,
            selection: staticResult.degraded ? 'full' : 'targeted',
            blastRadius: staticResult.blastRadius,
            method: coverage.tests.length ? `${staticResult.method}+coverage` : staticResult.method,
            serverTests: staticResult.degraded ? 'ALL' : [...server].sort(),
            vitest: {
                related: staticResult.vitest.related,
                affectedTestFiles: staticResult.degraded ? 'ALL' : [...vitest].sort(),
            },
            tests,
            reasons: Object.fromEntries([...reasons].sort(([a], [b]) => a.localeCompare(b))),
            coverage: {
                built: coverageMatrixSize(db) > 0,
                matchedTests: coverage.tests.length,
            },
            note: staticResult.note,
        };
    } finally {
        if (!extDb) db.close();
    }
}
