// Read-only адаптер code-review-graph (§11). Читаем .code-review-graph/graph.db, НЕ пишем (инвариант R11).
// Граф остаётся источником структуры; codeintel только нормализует выдачу в единый формат фасада.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { openDb } from '../core/db.mjs';
import { crgDbPath } from '../core/paths.mjs';
import { CodeIntelError, ErrorCode } from '../core/log.mjs';

const IMPACT_KINDS = new Set(['CALLS', 'IMPORTS_FROM', 'REFERENCES']);

export function crgAvailable(root: string) {
    return !!crgDbPath(root);
}

function openCrg(root: string) {
    const p = crgDbPath(root);
    if (!p) throw new CodeIntelError(ErrorCode.DB, 'граф CRG не найден (.code-review-graph/graph.db); структурный слой недоступен');
    return openDb(p, { readonly: true, vec: false });
}

// CRG хранит абсолютные пути с обратными слэшами. Привести аргумент-файл к такому виду + суффикс для LIKE.
function fileMatchers(root: string, file) {
    const absBack = join(root, file).split('/').join('\\');
    const relBack = file.split('/').join('\\');
    return { absBack, relBack };
}

// Разрешить target (файл или символ) в множество qualified_name узлов CRG.
function resolveTargets(db, root: string, target) {
    // Похоже на файл (есть расширение кода)?
    if (/\.(mjs|cjs|js|jsx|ts|tsx)$/i.test(target)) {
        const { absBack, relBack } = fileMatchers(root, target);
        let nodes = db.prepare('SELECT qualified_name, file_path, kind, name, line_start FROM nodes WHERE file_path = ?').all(absBack);
        if (!nodes.length) nodes = db.prepare("SELECT qualified_name, file_path, kind, name, line_start FROM nodes WHERE file_path LIKE ?").all('%' + relBack);
        return nodes;
    }
    // Символ по имени или хвосту qualified_name.
    return db
        .prepare("SELECT qualified_name, file_path, kind, name, line_start FROM nodes WHERE name = ? OR qualified_name LIKE ? OR qualified_name LIKE ?")
        .all(target, '%::' + target, '%.' + target);
}

// Загрузить рёбра и карты узлов один раз (граф мал — 26k рёбер).
function loadGraph(db) {
    const qnToFile = new Map();
    for (const n of db.prepare('SELECT qualified_name, file_path FROM nodes').all()) qnToFile.set(n.qualified_name, n.file_path);
    const reverse = new Map(); // target_qualified → [source_qualified] (для impact: кто зависит от X)
    const forwardCalls = new Map(); // source → [target] (callees)
    const reverseCalls = new Map(); // target → [source] (callers)
    for (const e of db.prepare('SELECT kind, source_qualified, target_qualified FROM edges').all()) {
        if (IMPACT_KINDS.has(e.kind)) {
            if (!reverse.has(e.target_qualified)) reverse.set(e.target_qualified, []);
            reverse.get(e.target_qualified).push(e.source_qualified);
        }
        if (e.kind === 'CALLS') {
            if (!forwardCalls.has(e.source_qualified)) forwardCalls.set(e.source_qualified, []);
            forwardCalls.get(e.source_qualified).push(e.target_qualified);
            if (!reverseCalls.has(e.target_qualified)) reverseCalls.set(e.target_qualified, []);
            reverseCalls.get(e.target_qualified).push(e.source_qualified);
        }
    }
    return { qnToFile, reverse, forwardCalls, reverseCalls };
}

// impact radius — what-may-break (§11.2). Транзитивное reverse-замыкание по CALLS/IMPORTS_FROM/REFERENCES.
// ОБЯЗАТЕЛЬНАЯ пометка purpose/not_for: это НЕ селектор affected-tests (R7, §13.4).
export function impact(root: string, { target, maxNodes = 5000, maxDepth = Infinity }: { target?: string; maxNodes?: number; maxDepth?: number } = {}) {
    if (!crgAvailable(root))
        return { purpose: 'what-may-break', not_for: 'affected-tests', source: 'crg', target, found: false, fileCount: 0, files: [], note: 'граф CRG отсутствует (.code-review-graph/graph.db)' };
    const db = openCrg(root);
    try {
        const seeds = resolveTargets(db, root, target);
        if (!seeds.length) return { purpose: 'what-may-break', not_for: 'affected-tests', target, found: false, files: [], fileCount: 0 };
        const { qnToFile, reverse } = loadGraph(db);
        const visited = new Set<string>(seeds.map((s) => s.qualified_name));
        const queue = [...visited].map(qn => ({ qn, depth: 0 }));
        const files = new Set<string>();
        let guard = 0;
        while (guard < queue.length && guard < maxNodes) {
            const { qn, depth } = queue[guard];
            guard++;
            const f = qnToFile.get(qn);
            if (f) files.add(f);
            if (depth >= maxDepth) continue;
            for (const src of reverse.get(qn) || []) {
                if (!visited.has(src)) {
                    visited.add(src);
                    queue.push({ qn: src, depth: depth + 1 });
                }
            }
        }
        // Файлы-источники (исключаем сам seed-файл из списка «что сломается»? оставляем — он тоже в радиусе).
        const fileList = [...files].sort();
        return {
            purpose: 'what-may-break',
            not_for: 'affected-tests',
            note: 'impact radius широк (транзитивные зависимости); НЕ использовать как селектор затронутых тестов — см. test_affected',
            target,
            found: true,
            fileCount: fileList.length,
            symbolCount: visited.size,
            files: fileList.map((f) => f.split('\\').pop()),
            truncated: guard >= maxNodes,
        };
    } finally {
        db.close();
    }
}

export function callers(root: string, symbol) {
    if (!crgAvailable(root)) return { symbol, count: 0, callers: [] };
    const db = openCrg(root);
    try {
        const seeds = resolveTargets(db, root, symbol);
        const { reverseCalls, qnToFile } = loadGraph(db);
        const out = [];
        const seen = new Set();
        for (const s of seeds)
            for (const src of reverseCalls.get(s.qualified_name) || []) {
                if (seen.has(src)) continue;
                seen.add(src);
                out.push({ symbol: src.split('::').pop(), qualified: src, file: (qnToFile.get(src) || '').split('\\').pop() });
            }
        return { symbol, count: out.length, callers: out };
    } finally {
        db.close();
    }
}

export function callees(root: string, symbol) {
    if (!crgAvailable(root)) return { symbol, count: 0, callees: [] };
    const db = openCrg(root);
    try {
        const seeds = resolveTargets(db, root, symbol);
        const { forwardCalls, qnToFile } = loadGraph(db);
        const out = [];
        const seen = new Set();
        for (const s of seeds)
            for (const tgt of forwardCalls.get(s.qualified_name) || []) {
                if (seen.has(tgt)) continue;
                seen.add(tgt);
                out.push({ symbol: tgt.split('::').pop(), qualified: tgt, file: (qnToFile.get(tgt) || '').split('\\').pop() });
            }
        return { symbol, count: out.length, callees: out };
    } finally {
        db.close();
    }
}

// Определения + графовые (эвристические ~70-80%) references символа. Точные references — serena (§11.2).
export function symbolGraph(root: string, name) {
    if (!crgAvailable(root)) return { name, definitions: [] };
    const db = openCrg(root);
    try {
        const defs = resolveTargets(db, root, name).map((n) => ({
            name: n.name,
            qualified: n.qualified_name,
            kind: n.kind,
            file: (n.file_path || '').split('\\').pop(),
            line: n.line_start,
        }));
        return { name, definitions: defs };
    } finally {
        db.close();
    }
}

export function communities(root: string) {
    const db = openCrg(root);
    try {
        return {
            communities: db.prepare('SELECT name, purpose, risk, size, dominant_language FROM community_summaries ORDER BY size DESC').all(),
        };
    } finally {
        db.close();
    }
}

export function flows(root: string, { limit = 20 }: { limit?: number } = {}) {
    const db = openCrg(root);
    try {
        return {
            flows: db.prepare('SELECT name, criticality, node_count, file_count FROM flow_snapshots ORDER BY criticality DESC LIMIT ?').all(BigInt(limit)),
        };
    } finally {
        db.close();
    }
}
