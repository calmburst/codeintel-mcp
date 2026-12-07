// Резолвинг спецификаторов импорта в файлы проекта (для file_deps).
// Внешние/bare-импорты (npm-пакеты, stdlib/3rd-party Python) пропускаются — нас интересует
// внутреннее замыкание. Диспетч по расширению импортёра: TS-стиль vs Python-стиль (dotted-модули).
import { dirname, resolve, join } from 'node:path';

const EXTS = ['.ts', '.tsx', '.mjs', '.cjs', '.js', '.jsx'];
const PY_EXTS = ['.py', '.pyi'];

function isPython(path: string) {
    const dot = path.lastIndexOf('.');
    return dot >= 0 && PY_EXTS.includes(path.slice(dot).toLowerCase());
}

// Кандидат присутствует в наборе known (с учётом Windows-разделителей в наборе).
function pick(known, c) {
    if (known.has(c)) return c;
    const norm = c.split('/').join('\\');
    if (known.has(norm)) return norm;
    return null;
}

// TS-резолвинг: относительные/абсолютные пути с перебором расширений и index.*.
function resolveTsImport(importerAbs, spec, known) {
    if (!spec.startsWith('.') && !spec.startsWith('/')) return null; // bare/внешний
    const base = resolve(dirname(importerAbs), spec);
    const candidates = [base];
    for (const e of EXTS) candidates.push(base + e); // base + ext
    const dot = base.lastIndexOf('.'); // './x.js' → './x.ts|.mjs...'
    if (dot > base.lastIndexOf('/') && dot > base.lastIndexOf('\\')) {
        const stem = base.slice(0, dot);
        for (const e of EXTS) candidates.push(stem + e);
    }
    for (const e of EXTS) candidates.push(base + '/index' + e); // base/index.*
    for (const c of candidates) {
        const hit = pick(known, c);
        if (hit) return hit;
    }
    return null;
}

// Кандидаты файла для dotted-остатка модуля относительно baseDir: pkg/sub/mod.py | pkg/sub/mod/__init__.py.
function pyCandidates(baseDir, dotted) {
    const segs = dotted ? dotted.split('.').filter(Boolean) : [];
    const out = [];
    if (segs.length) {
        const p = join(baseDir, ...segs);
        for (const e of PY_EXTS) out.push(p + e);
        for (const e of PY_EXTS) out.push(join(p, '__init__' + e));
    } else {
        for (const e of PY_EXTS) out.push(join(baseDir, '__init__' + e));
    }
    return out;
}

// Python-резолвинг. Относительные (from .mod / from ..pkg import) — от каталога импортёра вверх по точкам.
// Абсолютные (import a.b.c / from a.b import) — перебор предков импортёра как кандидатов в source-root.
function resolvePythonImport(importerAbs, spec, known) {
    const dir = dirname(importerAbs);
    if (spec.startsWith('.')) {
        let dots = 0;
        while (spec[dots] === '.') dots++;
        const remainder = spec.slice(dots);
        let baseDir = dir; // 1 точка → пакет импортёра (его каталог); каждая лишняя — на уровень вверх
        for (let d = 1; d < dots; d++) baseDir = dirname(baseDir);
        for (const c of pyCandidates(baseDir, remainder)) {
            const hit = pick(known, c);
            if (hit) return hit;
        }
        return null;
    }
    const segs = spec.split('.').filter(Boolean);
    if (!segs.length) return null;
    // Известные ограничения (низкий риск, отложено — best-effort граф file_deps):
    //  • dotless `import helpers` (1 сегмент) может ложно связаться с сиблингом (py3 это absolute,
    //    не implicit-relative) — но «скрипты с root на sys.path» делают это полезным чаще, чем вредным.
    //  • при вендоренных/вложенных копиях верхнего пакета walk может уйти выше границы пакета и дать
    //    кросс-рутовую связь. Точное решение требует конфигурации src-root / детекта __init__-цепочки.
    let base = dir;
    for (let up = 0; up < 12; up++) {
        for (const c of pyCandidates(base, segs.join('.'))) {
            const hit = pick(known, c);
            if (hit) return hit;
        }
        const parent = dirname(base);
        if (parent === base) break;
        base = parent;
    }
    return null;
}

// Вернуть абсолютный путь файла-цели, если он в наборе known (Set абсолютных путей); иначе null.
export function resolveImport(importerAbs, spec, known) {
    if (isPython(importerAbs)) return resolvePythonImport(importerAbs, spec, known);
    return resolveTsImport(importerAbs, spec, known);
}
