import type { CodeIntelConfig } from '../core/config.mjs';
// Affected-test резолвер (§13.4). Честное ограничение графа: TESTED_BY ненадёжен для серверного кода (R6),
// поэтому основа — собственный reverse import-граф (file_deps) + функц-сигнал + filename-эвристика;
// TESTED_BY (CRG) — только дополнение; деградация blast radius >порога → полный сьют.
import { openIndexDb, openDb } from '../core/db.mjs';
import { crgDbPath } from '../core/paths.mjs';
import { readProjectFile } from '../core/paths.mjs';
import { basename } from 'node:path';

const TEST_RE = /\.test\.(mjs|cjs|js|jsx|ts|tsx)$/i;
const WEB_PREFIX = 'apps/web/';

function isTestPath(p) {
    return TEST_RE.test(p) || /(^|\/)test\//.test(p);
}
function isWeb(p) {
    return p.startsWith(WEB_PREFIX);
}

// Reverse import-замыкание: кто (транзитивно) импортирует изменённые файлы.
function reverseImportClosure(db, changedFileIds) {
    const radj = new Map(); // dst → [src]
    for (const e of db.prepare('SELECT src_file_id, dst_file_id FROM file_deps').all()) {
        if (!radj.has(e.dst_file_id)) radj.set(e.dst_file_id, []);
        radj.get(e.dst_file_id).push(e.src_file_id);
    }
    const visited = new Set<number>();
    const queue = [...changedFileIds];
    while (queue.length) {
        const id = queue.shift();
        for (const src of radj.get(id) || []) if (!visited.has(src)) (visited.add(src), queue.push(src));
    }
    return visited;
}

// TESTED_BY-дополнение из CRG (для apps/web работает; для сервера обычно пусто — R6).
function testedBySupplement(root: string, changedFiles) {
    const p = crgDbPath(root);
    if (!p) return [];
    let db;
    try {
        db = openDb(p, { readonly: true, vec: false });
    } catch {
        return [];
    }
    try {
        const out = new Set();
        const bases = changedFiles.map((f) => f.split('/').pop());
        for (const e of db.prepare("SELECT source_qualified, target_qualified, file_path FROM edges WHERE kind='TESTED_BY'").all()) {
            if (bases.some((b) => e.source_qualified.includes(b))) {
                const tf = (e.target_qualified || '').split('::')[0].split('\\').pop();
                if (tf) out.add(tf);
            }
        }
        return [...out];
    } finally {
        db.close();
    }
}

export function normalizeFile(file) {
    const path = String(file || '');
    return (process.platform === 'win32' ? path.replace(/\\/g, '/') : path).replace(/^\.\//, '');
}

function normalizeSymbol(value) {
    if (typeof value === 'string') return { name: value, file: null };
    return { name: value?.name || value?.symbol || null, file: value?.file ? normalizeFile(value.file) : null };
}

// Основной резолвер. changedFiles — относительные пути; changedSymbols принимает и старые строки,
// и qualified refs {name,file,kind,line}. Дополнительные reasons не ломают прежний контракт результата.
export function resolveAffected(root: string, cfg: CodeIntelConfig, { changedFiles = [], changedSymbols = [], db: extDb }: { changedFiles?: string[]; changedSymbols?: (string | { name: string; file?: string; kind?: string; line?: number })[]; db?: ReturnType<typeof openIndexDb> } = {}) {
    changedFiles = [...new Set(changedFiles.map(normalizeFile).filter(Boolean))];
    const symbolRefs = changedSymbols.map(normalizeSymbol).filter((ref) => ref.name);
    const symbolNames = [...new Set(symbolRefs.map((ref) => ref.name))];
    // Текстовая эвристика по одному имени допустима только для legacy string-input. Для qualified ref
    // она снова смешала бы одноимённые symbols из разных файлов; точность дают import graph + coverage.
    const unqualifiedSymbolNames = [...new Set(symbolRefs.filter((ref) => !ref.file).map((ref) => ref.name))];
    const db = extDb || openIndexDb(root, { embedDim: cfg.embedDim });
    try {
        const fileRows = db.prepare('SELECT file_id, path FROM files').all() as { file_id: number; path: string }[];
        const idByPath = new Map(fileRows.map((r) => [r.path, r.file_id]));
        const pathById = new Map(fileRows.map((r) => [r.file_id, r.path]));
        const testFiles = fileRows.map((r) => r.path).filter(isTestPath);
        const changedIds = changedFiles.map((f) => idByPath.get(f)).filter((x) => x != null);

        // (1) reverse import-граф → затронутые файлы (blast radius).
        const importers = reverseImportClosure(db, changedIds);
        const importerPaths = new Set([...importers].map((id) => pathById.get(id)).filter(Boolean));
        const blastRadius = importerPaths.size;
        const affectedServerTests = new Set<string>();
        const affectedVitest = new Set<string>();
        const reasons = new Map();
        const add = (path, reason) => {
            (isWeb(path) ? affectedVitest : affectedServerTests).add(path);
            if (!reasons.has(path)) reasons.set(path, []);
            if (!reasons.get(path).some((item) => JSON.stringify(item) === JSON.stringify(reason))) reasons.get(path).push(reason);
        };

        for (const p of importerPaths) {
            if (!isTestPath(p)) continue;
            add(p, { via: 'import-graph', changedFiles });
        }

        // Изменённый тест всегда должен быть в плане, даже если у него нет importer edge.
        for (const file of changedFiles) if (isTestPath(file)) add(file, { via: 'changed-test', file });

        // (2) filename-эвристика: тест с именем изменённого модуля.
        for (const cf of changedFiles) {
            const base = basename(cf).replace(/\.(mjs|cjs|js|jsx|ts|tsx)$/i, '');
            for (const tf of testFiles) if (base && basename(tf).includes(base)) add(tf, { via: 'filename', changedFile: cf });
        }

        // (3) функц-сигнал: тест содержит имя изменённой функции (субфайловый признак до coverage-matrix M6).
        if (unqualifiedSymbolNames.length) {
            for (const tf of testFiles) {
                if (isWeb(tf)) continue;
                let content = '';
                try {
                    content = readProjectFile(root, tf);
                } catch {
                    continue;
                }
                const matched = unqualifiedSymbolNames.filter((name) => content.includes(name));
                if (matched.length) add(tf, { via: 'symbol-reference', symbols: matched });
            }
        }

        // (4) TESTED_BY-дополнение (CRG) — не основа для сервера (R6).
        for (const tf of testedBySupplement(root, changedFiles)) {
            const match = testFiles.find((t) => basename(t) === tf);
            if (match) add(match, { via: 'crg-tested-by' });
        }

        // vitest-related: сами изменённые файлы apps/web (нативный --related отработает в M6).
        const vitestRelated = changedFiles.filter(isWeb);

        // Деградация: широкий blast radius → полный сьют (§13.4).
        const degraded = blastRadius > cfg.affectedDegradeThreshold;

        return {
            blastRadius,
            degraded,
            method: degraded ? 'full' : symbolNames.length ? 'func-graph+filename' : 'import-graph+filename',
            serverTests: degraded ? 'ALL' : [...affectedServerTests].sort(),
            vitest: { related: vitestRelated, affectedTestFiles: degraded ? 'ALL' : [...affectedVitest].sort() },
            reasons: Object.fromEntries([...reasons].sort(([a], [b]) => a.localeCompare(b))),
            note: degraded ? `blast radius ${blastRadius} > ${cfg.affectedDegradeThreshold} → полный сьют` : undefined,
        };
    } finally {
        if (!extDb) db.close();
    }
}
