// Составной ключ check_cache (§8.4): content_hash(цель) ⊕ closure_hash(транзитивные deps) ⊕
// config_hash(tsconfig/eslintrc/prettierrc/.editorconfig) ⊕ tool_version. Инвалидация — любое расхождение.
import { join, dirname } from 'node:path';
import { hashParts, hashContent } from '../core/hash.mjs';
import { canonicalProjectRoot, readOrdinaryFile, resolveProjectPath } from '../core/paths.mjs';

// Релевантные конфиги по типу проверки (читаем содержимое, чтобы config_hash сдвигался при правке конфига).
const CONFIG_FILES = {
    prettier: ['.prettierrc', '.prettierrc.json', '.prettierrc.mjs', '.prettierrc.cjs', 'prettier.config.mjs', '.editorconfig'],
    eslint: ['eslint.config.mjs', 'eslint.config.js', '.eslintrc', '.eslintrc.json', '.eslintrc.cjs'],
    tsc: ['tsconfig.json', 'tsconfig.base.json'],
    'node-test': [],
    vitest: ['vitest.config.ts', 'vitest.config.mjs', 'vite.config.ts'],
    build: ['tsconfig.json', 'next.config.mjs', 'next.config.js'],
};

function configHash(root: string, checkType, targetAbs) {
    const names = CONFIG_FILES[checkType] || [];
    const parts = [];
    // Корневые конфиги.
    for (const n of names) {
        const target = resolveProjectPath(root, n, { missing: true });
        if (target.exists) parts.push(n + ':' + readOrdinaryFile(target.abs, target));
    }
    // Для tsc — ближайший tsconfig вверх от файла (монорепо: apps/web, packages/*).
    if (checkType === 'tsc' || checkType === 'build') {
        const near = nearestTarget(targetAbs, root, 'tsconfig.json');
        if (near) parts.push('near:' + readOrdinaryFile(near.abs, near));
    }
    return hashContent(parts.join(''));
}

export function nearestUp(fileAbs, root: string, name) {
    return nearestTarget(fileAbs, root, name)?.abs ?? null;
}

function nearestTarget(fileAbs, root: string, name) {
    const rootNorm = canonicalProjectRoot(root).rootPath;
    const logical = resolveProjectPath(root, fileAbs, { missing: true }).rel;
    let dir = dirname(join(rootNorm, logical));
    for (;;) {
        const target = resolveProjectPath(root, join(dir, name), { missing: true });
        if (target.exists) return target;
        if (dir === rootNorm) return null;
        const parent = dirname(dir);
        if (parent === dir) return null;
        dir = parent;
    }
}

// Транзитивное замыкание deps цели по file_deps → отсортированный список sha256.
function closureHash(db, targetFileId) {
    const adj = new Map();
    for (const e of db.prepare('SELECT src_file_id, dst_file_id FROM file_deps').all()) {
        if (!adj.has(e.src_file_id)) adj.set(e.src_file_id, []);
        adj.get(e.src_file_id).push(e.dst_file_id);
    }
    const visited = new Set();
    const queue = [targetFileId];
    while (queue.length) {
        const id = queue.shift();
        for (const dst of adj.get(id) || []) if (!visited.has(dst)) (visited.add(dst), queue.push(dst));
    }
    const shas = [...visited]
        .map((id) => db.prepare('SELECT sha256 FROM files WHERE file_id=?').get(id)?.sha256)
        .filter(Boolean)
        .sort();
    return hashContent(shas.join(','));
}

// Полный составной ключ для (target, checkType).
export function computeCacheKey(db, root: string, target, checkType, toolVersion) {
    const row = db.prepare('SELECT file_id, sha256 FROM files WHERE path=?').get(target);
    const contentHash = row?.sha256 || 'absent';
    const closure = row ? closureHash(db, row.file_id) : 'none';
    // Aggregated node:test results use logical keys; only nearestUp needs a physical file.
    const cfgHash = configHash(root, checkType, target);
    const targetIdentity = process.platform === 'win32' ? String(target).replace(/\\/g, '/').toLowerCase() : String(target);
    // Content-identical files are still distinct check targets. Without target identity the PK
    // collides and ON CONFLICT leaves diagnostics attached to whichever path was inserted first.
    return hashParts([targetIdentity, checkType, contentHash, closure, cfgHash, toolVersion]);
}
