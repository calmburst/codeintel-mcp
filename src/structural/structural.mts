import type { CodeIntelConfig } from '../core/config.mjs';
// Фасад структурного слоя (§11.2): маршрутизация «точечная операция над символом → serena,
// широкая структура → CRG». Локальный индекс символов — быстрый definition-lookup без serena (§8.2).
import { relative } from 'node:path';
import { openIndexDb, openDb } from '../core/db.mjs';
import { crgDbPath } from '../core/paths.mjs';
import * as crg from './crg.mjs';

function posix(path = '') {
    return String(path).replace(/\\/g, '/').replace(/^\.\//, '');
}

// Стабильная идентичность определения внутри снимка индекса. Имя само по себе не уникально:
// одноимённые парсеры/методы встречаются десятками, поэтому все точные операции несут file+kind+line.
export function qualifiedSymbol(input, defaults: Record<string, any> = {}) {
    const src = typeof input === 'string' ? { name: input } : input || {};
    const name = src.name || src.symbol || defaults.name || defaults.symbol || null;
    const file = posix(src.file || defaults.file || '') || null;
    const kind = src.kind || defaults.kind || null;
    const lineValue = src.line ?? src.start_line ?? defaults.line ?? defaults.start_line;
    const line = Number.isInteger(Number(lineValue)) && Number(lineValue) > 0 ? Number(lineValue) : null;
    const id = `${file || '*'}::${kind || '*'}::${name || '*'}@${line || '*'}`;
    return { id, name, file, kind, line };
}

// Определения символа из собственного индекса (symbols), без CRG/serena. Старый вызов
// localSymbolDefs(root,cfg,name) сохраняется; opts добавляет точный file/kind/line и внешний db.
export function localSymbolDefs(root: string, cfg: CodeIntelConfig, name, opts: Record<string, any> = {}) {
    const ref = qualifiedSymbol(typeof name === 'object' ? name : { ...opts, name });
    const db = opts.db || openIndexDb(root, { embedDim: cfg.embedDim });
    try {
        const where = ['s.name=?'];
        const params = [ref.name];
        if (ref.file) {
            where.push('f.path=?');
            params.push(ref.file);
        }
        if (ref.kind) {
            where.push('lower(s.kind)=lower(?)');
            params.push(ref.kind);
        }
        if (ref.line) {
            where.push('s.start_line=?');
            params.push(ref.line);
        }
        return db
            .prepare(`SELECT s.name, s.kind, s.start_line AS line, f.path AS file
                      FROM symbols s JOIN files f ON f.file_id=s.file_id
                      WHERE ${where.join(' AND ')} ORDER BY f.path,s.start_line`)
            .all(...params)
            .map((row) => ({ ...row, identity: qualifiedSymbol(row) }));
    } finally {
        if (!opts.db) db.close();
    }
}

function graphPath(root: string, path: string) {
    const normalized = posix(path);
    const rootNorm = posix(root).replace(/\/$/, '').toLowerCase();
    if (normalized.toLowerCase().startsWith(rootNorm + '/')) return normalized.slice(rootNorm.length + 1);
    // path.relative корректно обрабатывает Windows absolute path, когда код выполняется на Windows.
    const rel = posix(relative(root, path));
    return rel && !rel.startsWith('../') ? rel : normalized;
}

function sameGraphFile(root: string, actual, expected) {
    const a = graphPath(root, actual).toLowerCase();
    const e = posix(expected).toLowerCase();
    return a === e || a.endsWith('/' + e);
}

// Точный read-only обход CRG для одного определения. crg.callers(name) намеренно остаётся
// совместимым широким API, а context_pack передаёт qualified ref и не смешивает одноимённые seeds.
function scopedEdges(root: string, refInput, direction) {
    const ref = qualifiedSymbol(refInput);
    const key = direction === 'callers' ? 'callers' : 'callees';
    const p = crgDbPath(root);
    if (!p) return { symbol: ref.name, identity: ref, resolved: false, count: 0, [key]: [], note: 'граф CRG отсутствует' };
    const db = openDb(p, { readonly: true, vec: false });
    try {
        let seeds = db
            .prepare('SELECT qualified_name,file_path,kind,name,line_start FROM nodes WHERE name=?')
            .all(ref.name)
            .filter((node) => (!ref.file || sameGraphFile(root, node.file_path, ref.file)) && (!ref.kind || String(node.kind || '').toLowerCase() === ref.kind.toLowerCase()));
        if (ref.line && seeds.length > 1) {
            const bestDistance = Math.min(...seeds.map((node) => Math.abs(Number(node.line_start || 0) - ref.line)));
            seeds = seeds.filter((node) => Math.abs(Number(node.line_start || 0) - ref.line) === bestDistance);
        }
        if (!seeds.length) {
            return { symbol: ref.name, identity: ref, resolved: false, count: 0, [key]: [], note: 'qualified symbol отсутствует в текущем CRG snapshot' };
        }
        const seedQn = new Set(seeds.map((node) => node.qualified_name));
        const placeholders = seeds.map(() => '?').join(',');
        const edgeColumn = direction === 'callers' ? 'target_qualified' : 'source_qualified';
        const edgeRows = db
            .prepare(`SELECT source_qualified,target_qualified FROM edges WHERE kind='CALLS' AND ${edgeColumn} IN (${placeholders})`)
            .all(...seedQn);
        const connected = new Set<string>();
        for (const edge of edgeRows) {
            if (direction === 'callers' && seedQn.has(edge.target_qualified)) connected.add(String(edge.source_qualified));
            if (direction === 'callees' && seedQn.has(edge.source_qualified)) connected.add(String(edge.target_qualified));
        }
        const connectedList = [...connected];
        const nodes = connectedList.length
            ? new Map(
                  db
                      .prepare(`SELECT qualified_name,file_path,kind,name,line_start FROM nodes WHERE qualified_name IN (${connectedList.map(() => '?').join(',')})`)
                      .all(...connectedList)
                      .map((node) => [node.qualified_name, node]),
              )
            : new Map();
        const items = [...connected]
            .map((qualified) => {
                const node = nodes.get(qualified);
                const name = node?.name || qualified.split('::').pop();
                const file = node?.file_path ? graphPath(root, node.file_path) : null;
                return {
                    symbol: name,
                    qualified,
                    file,
                    line: Number(node?.line_start) || null,
                    kind: node?.kind || null,
                    identity: qualifiedSymbol({ name, file, kind: node?.kind, line: node?.line_start }),
                };
            })
            .sort((a, b) => (a.file || '').localeCompare(b.file || '') || (a.line || 0) - (b.line || 0));
        return { symbol: ref.name, identity: ref, resolved: true, graphSeeds: [...seedQn], count: items.length, [key]: items };
    } finally {
        db.close();
    }
}

// impact — what-may-break. При наличии CRG-клиента (шлюз M8) делегируем в нативный get_impact_radius_tool
// (совпадает с живым графом, Commissions→132); иначе — лёгкий read-only обход graph.db (direct-dependents).
// Обе ветки несут обязательную пометку purpose/not_for (R7).
export async function impact(root: string, target, { crg: crgClient, maxDepth }: { crg?: any; maxDepth?: number } = {}) {
    if (crgClient) {
        try {
            await crgClient.start();
            return await crgClient.impactRadius([target], { maxDepth });
        } catch {
            /* деградация на прямой обход графа */
        }
    }
    return crg.impact(root, { target, ...(maxDepth ? { maxDepth } : {}) });
}

// symbols — точные references из serena, если клиент доступен; иначе CRG (definitions) + локальный индекс.
// serena — опциональный инъектируемый клиент (его держит шлюз M8); ядро/CLI работают и без него.
export async function symbols(root: string, cfg: CodeIntelConfig, name, { serena, relativePath }: { serena?: any; relativePath?: string } = {}) {
    if (serena) {
        try {
            return await serena.withProject(root, async (connection) => {
                const defs = await serena.findSymbol(name, { relativePath, connection });
                const refs = await serena.findReferences(name, { relativePath, connection });
                return { name, source: 'serena', definitions: defs.text, references: refs.text };
            });
        } catch (e) {
            // деградация на CRG/локальный индекс при сбое serena
            return { name, source: 'crg+local', degraded: e.message, ...crgLocal(root, cfg, name) };
        }
    }
    return { name, source: 'crg+local', ...crgLocal(root, cfg, name) };
}

function crgLocal(root: string, cfg: CodeIntelConfig, name) {
    const local = localSymbolDefs(root, cfg, name);
    let graph = { definitions: [] };
    try {
        if (crg.crgAvailable(root)) graph = crg.symbolGraph(root, name);
    } catch {
        /* graph недоступен */
    }
    return { definitions: local.length ? local : graph.definitions, graphDefinitions: graph.definitions };
}

export function callers(root: string, symbol, opts: Record<string, any> = {}) {
    const ref = qualifiedSymbol(typeof symbol === 'object' ? symbol : { ...opts, name: symbol });
    return ref.file ? scopedEdges(root, ref, 'callers') : crg.callers(root, ref.name);
}
export function callees(root: string, symbol, opts: Record<string, any> = {}) {
    const ref = qualifiedSymbol(typeof symbol === 'object' ? symbol : { ...opts, name: symbol });
    return ref.file ? scopedEdges(root, ref, 'callees') : crg.callees(root, ref.name);
}
export function communities(root: string) {
    return crg.communities(root);
}
export function flows(root: string, opts) {
    return crg.flows(root, opts);
}
