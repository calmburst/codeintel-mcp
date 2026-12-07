// MCP-сервер утилиты (артефакт 2, §7.1a/§14). Экспонирует «родные» инструменты codeintel по stdio.
// Лёгкие — синхронно <100мс; тяжёлые — возвращают jobId и НЕ блокируют (работа в detached-воркере).
import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { z } from 'zod';
import { canonicalProjectRoot, findProjectRoot, withProjectState } from '../core/paths.mjs';
import { loadConfig } from '../core/config.mjs';
import { indexStatus } from '../core/index.mjs';
import { search } from '../search/hybrid.mjs';
import { findExisting } from '../search/findExisting.mjs';
import { findDuplicates } from '../search/duplicates.mjs';
import { cloneFamily } from '../search/cloneFamily.mjs';
import { findInconsistencies } from '../search/inconsistencies.mjs';
import { contextPack } from '../structural/contextPack.mjs';
import { churnHotspots } from '../structural/churn.mjs';
import * as structural from '../structural/structural.mjs';
import { catalogSearch } from '../catalog/catalog.mjs';
import { checkStatusL0 } from '../checks/policy.mjs';
import { statusSummary, invalidate } from '../checks/cache.mjs';
import { startJob, getJob, listJobSummaries, cancelJob, coordinatorStatus } from '../checks/jobManager.mjs';
import { CodeIntelError, ErrorCode, log } from '../core/log.mjs';
import { createProfileSpan } from '../core/profile.mjs';
import { profileSummary } from '../core/profile.mjs';
import { doctor } from '../agent/doctor.mjs';
import { changePack } from '../agent/changePack.mjs';
import { affectedPlan } from '../agent/affectedPlan.mjs';
import { knowledge } from '../agent/knowledge.mjs';
import { changedFiles as resolveChangedFiles } from '../commands/agentCmd.mjs';

const ok = (obj) => ({ content: [{ type: 'text' as const, text: JSON.stringify(obj) }] });
const fail = (e) => ({ content: [{ type: 'text' as const, text: JSON.stringify({ error: e.message, code: e.code }) }], isError: true });

function managedProject(root: string) {
    const ref = canonicalProjectRoot(root, { directory: true });
    const managedRoot = process.env.CODEINTEL_MANAGED_MCP_ROOT;
    if (managedRoot && ref.rootKey !== canonicalProjectRoot(managedRoot).rootKey) throw new Error('utility root is pinned by the gateway');
    const identity = process.env.CODEINTEL_MANAGED_MCP_IDENTITY;
    if (identity && identity !== ref.identity) throw new Error('gateway project registration changed');
    return ref;
}

function createMcpServer(root: string) {
    const server = new McpServer({ name: 'codeintel', version: '0.2.0' });
    const symbolRef = z.object({
        name: z.string(),
        file: z.string().optional(),
        kind: z.string().optional(),
        line: z.number().optional(),
    });
    const withRoot = (shape) => ({ root: z.string().optional(), ...shape });
    const scoped = (args: Record<string, any> = {}) => {
        const { rootPath: targetRoot, identity } = managedProject(args.root ?? root);
        return { root: targetRoot, identity, cfg: loadConfig(targetRoot) };
    };

    const light = (name, shape, fn) =>
        server.registerTool(name, { inputSchema: z.object(withRoot(shape)) }, (args) => withProjectState(async () => {
            let span;
            try {
                const scope = scoped(args);
                span = createProfileSpan(scope.root, name, { source: 'mcp' });
                const result = await fn(args, scope);
                const degradation = [];
                if (['bm25-only', 'bm25-fallback', 'hybrid-partial', 'semantic-partial'].includes(result?.mode)) degradation.push(result.mode);
                if (result?.degraded) degradation.push('degraded');
                span.finish(result, { degradation, cache: result?.cache });
                return ok(result);
            } catch (e) {
                span?.fail(e);
                return fail(e);
            }
        }));
    const heavy = (name, shape, type, mkPayload?: (args: any) => any) =>
        server.registerTool(name, { inputSchema: z.object(withRoot(shape)) }, (args: Record<string, any> = {}) => withProjectState(async () => {
            let span;
            try {
                const scope = scoped(args);
                span = createProfileSpan(scope.root, name, { source: 'mcp', heavy: true });
                const { root: _root, ...payloadArgs } = args;
                const result = startJob(scope.root, type, mkPayload ? mkPayload(args) : payloadArgs, { source: 'mcp', rootIdentity: scope.identity });
                span.finish(result);
                return ok(result);
            } catch (e) {
                span?.fail(e);
                return fail(e);
            }
        }));

    // — Лёгкие (синхронно, в контекст) —
    light('search', {
        query: z.string(),
        k: z.number().optional(),
        lang: z.string().optional(),
        dir: z.string().optional(),
        kind: z.string().optional(),
        kinds: z.array(z.string()).optional(),
        files: z.array(z.string()).optional(),
        explain: z.boolean().optional(),
    }, (a, s) =>
        search(s.root, s.cfg, { query: a.query, k: a.k ?? 10, lang: a.lang, dir: a.dir, kind: a.kind, kinds: a.kinds, files: a.files, explain: a.explain ?? false }),
    );
    // Pre-write анти-дубль: вызывать ПЕРЕД написанием новой функции — покажет, есть ли уже семантический аналог.
    light(
        'find_existing',
        { intent: z.string().optional(), code: z.string().optional(), k: z.number().optional(), dir: z.string().optional(), lang: z.string().optional() },
        (a, s) => findExisting(s.root, s.cfg, { intent: a.intent, code: a.code, k: a.k ?? 8, dir: a.dir, lang: a.lang }),
    );
    light('duplicates', {
        behavior: z.boolean().optional().describe('Scan all indexed functions and methods for implementations of the same task. Defaults to all files and includes short functions.'),
        threshold: z.number().optional(),
        min_len: z.number().optional(),
        dir: z.string().optional(),
        files: z.array(z.string()).optional(),
        max: z.number().optional(),
        scope: z.enum(['production', 'test', 'all']).optional(),
        fragments: z.boolean().optional(),
    }, (a, s) => findDuplicates(s.root, s.cfg, {
        behavior: a.behavior,
        threshold: a.threshold,
        minLen: a.min_len,
        kinds: a.fragments ? ['function', 'method', 'window'] : ['function', 'method'],
        dir: a.dir,
        files: a.files,
        maxClusters: a.max ?? 50,
        scope: a.scope ?? (a.behavior ? 'all' : 'production'),
    }));
    light('symbols', { name: z.string(), file: z.string().optional() }, (a, s) => structural.symbols(s.root, s.cfg, a.name, { relativePath: a.file }));
    // F1: после правки одного из копипастов — показать дубль-сиблингов и расхождения (drift-guard).
    light('clone_family', { symbol: z.string(), file: z.string().optional(), threshold: z.number().optional(), k: z.number().optional(), scope: z.enum(['production', 'test', 'all']).optional() }, (a, s) =>
        cloneFamily(s.root, s.cfg, { symbol: a.symbol, file: a.file, threshold: a.threshold ?? 0.9, k: a.k ?? 8, scope: a.scope ?? 'production' }),
    );
    // F5: среди похожих функций — подозрительно отличающаяся (без guard/проверки близнецов).
    light('inconsistencies', {
        threshold: z.number().optional(),
        min_group: z.number().optional(),
        dir: z.string().optional(),
        max: z.number().optional(),
        candidate_k: z.number().optional(),
        scope: z.enum(['production', 'test', 'all']).optional(),
    }, (a, s) =>
        findInconsistencies(s.root, s.cfg, { threshold: a.threshold ?? 0.86, minGroup: a.min_group ?? 3, dir: a.dir, maxClusters: a.max ?? 50, candidateK: a.candidate_k ?? 32, scope: a.scope ?? 'production' }),
    );
    // F9: всё для правки символа одним вызовом (definition/callers/тесты/соседи/churn/записи notepad).
    light('context_pack', {
        symbol: z.union([z.string(), symbolRef]).optional(),
        symbols: z.array(z.union([z.string(), symbolRef])).optional(),
        file: z.string().optional(),
        kind: z.string().optional(),
        line: z.number().optional(),
        k: z.number().optional(),
        mode: z.enum(['compact', 'full']).optional(),
        sections: z.array(z.string()).optional(),
        budget_chars: z.number().optional(),
    }, (a, s) =>
        contextPack(s.root, s.cfg, { symbol: a.symbol, symbols: a.symbols, file: a.file, kind: a.kind, line: a.line, k: a.k ?? 6, mode: a.mode, sections: a.sections, budget_chars: a.budget_chars }),
    );
    // Код и записи notepad (инварианты, швы, постановки, заметки) одним вызовом; ровно один из query|symbol|file.
    light('knowledge', { query: z.string().optional(), symbol: z.string().optional(), file: z.string().optional(), k: z.number().optional() }, (a, s) =>
        knowledge(s.root, s.cfg, { query: a.query, symbol: a.symbol, file: a.file, k: a.k }),
    );
    // Горячие точки правок: function/method по per-symbol churn (риск-карта тоньше per-file churn god-файлов).
    light('churn_hotspots', { top: z.number().optional(), dir: z.string().optional(), files: z.string().optional() }, (a, s) =>
        churnHotspots(s.root, s.cfg, { top: a.top ?? 20, dir: a.dir, files: a.files }),
    );
    light('impact', { file: z.string(), depth: z.number().optional() }, (a, s) => structural.impact(s.root, a.file, { maxDepth: a.depth }));
    light('callers', { symbol: z.string(), file: z.string().optional(), kind: z.string().optional(), line: z.number().optional() }, (a, s) =>
        structural.callers(s.root, a.symbol, { file: a.file, kind: a.kind, line: a.line }),
    );
    light('callees', { symbol: z.string(), file: z.string().optional(), kind: z.string().optional(), line: z.number().optional() }, (a, s) =>
        structural.callees(s.root, a.symbol, { file: a.file, kind: a.kind, line: a.line }),
    );
    light('communities', {}, (_a, s) => structural.communities(s.root));
    light('flows', { limit: z.number().optional() }, (a, s) => structural.flows(s.root, { limit: a.limit ?? 20 }));
    light('catalog_search', { query: z.string(), project: z.string().optional(), scope: z.string().optional(), k: z.number().optional() }, (a, s) =>
        catalogSearch(s.root, { query: a.query, project: a.project, scope: a.scope || (a.project ? 'project' : 'project'), topN: a.k ?? 10 }),
    );
    light('check_status', { target: z.string().optional(), limit: z.number().int().min(0).max(1000).optional() }, (a, s) =>
        a.target ? checkStatusL0(s.root, s.cfg, a.target) : statusSummary(s.root, s.cfg, { limit: a.limit ?? 100 }),
    );
    light('index_status', { refresh: z.boolean().optional() }, (a, s) => indexStatus(s.root, { refresh: a.refresh ?? true }));
    light('cache_invalidate', { target: z.string().optional() }, (a, s) => invalidate(s.root, s.cfg, { target: a.target }));
    light('job_status', { jobId: z.string().optional() }, (a, s) => {
        if (a.jobId === undefined) return { jobs: listJobSummaries(s.root) };
        const job = getJob(s.root, a.jobId);
        if (!job) throw new CodeIntelError(ErrorCode.JOB_NOT_FOUND, 'нет задачи');
        return job;
    });
    light('job_cancel', { jobId: z.string() }, (a, s) => ({ cancelled: cancelJob(s.root, a.jobId) }));
    light('coordinator_status', {}, () => coordinatorStatus());
    light('doctor', { file: z.string().optional(), symbol: z.union([z.string(), symbolRef]).optional(), query: z.string().optional(), k: z.number().optional() }, (a, s) =>
        doctor(s.root, s.cfg, { file: a.file, symbol: a.symbol, query: a.query, k: a.k ?? 5 }),
    );
    light('change_pack', {
        scope: z.enum(['uncommitted', 'staged', 'range']).optional(),
        range: z.string().optional(),
        max_files: z.number().optional(),
        max_symbols: z.number().optional(),
        impact_items: z.number().optional(),
        clone_threshold: z.number().optional(),
        clone_k: z.number().optional(),
        budget_chars: z.number().optional(),
    }, (a, s) => changePack(s.root, s.cfg, {
        scope: a.scope ?? 'uncommitted',
        range: a.range,
        maxFiles: a.max_files ?? 20,
        maxSymbols: a.max_symbols ?? 30,
        impactItems: a.impact_items ?? 5,
        cloneThreshold: a.clone_threshold ?? 0.9,
        cloneK: a.clone_k ?? 3,
        budgetChars: a.budget_chars,
    }));
    light('affected_plan', {
        changed_files: z.array(z.string()).optional(),
        scope: z.enum(['uncommitted', 'staged', 'range']).optional(),
        range: z.string().optional(),
        symbols: z.array(z.union([z.string(), symbolRef])).optional(),
    }, (a, s) =>
        affectedPlan(s.root, s.cfg, {
            changedFiles: a.changed_files ?? resolveChangedFiles(s.root, { scope: a.scope, range: a.range }),
            changedSymbols: a.symbols ?? [],
        }),
    );
    light('profile', { tool: z.string().optional(), hours: z.number().optional(), limit: z.number().optional() }, (a, s) =>
        profileSummary(s.root, { tool: a.tool, sinceMs: (a.hours ?? 24) * 60 * 60 * 1000, limit: a.limit }),
    );

    // — Тяжёлые (jobId, фон) —
    heavy('check_run', { target: z.string().optional() }, 'check_run', (a) => ({ targets: a.target ? [a.target] : [] }));
    heavy('test_affected', { changed_files: z.array(z.string()).optional(), symbols: z.array(z.string()).optional() }, 'test_affected', (a) => ({
        changedFiles: a.changed_files || [],
        changedSymbols: a.symbols || [],
    }));
    heavy('test_full', {}, 'test_full');
    heavy('build', { package: z.string().optional() }, 'build', (a) => ({ package: a.package }));
    heavy('e2e', { suite: z.string().optional() }, 'e2e', (a) => ({ script: a.suite }));
    heavy('reindex', {
        full: z.boolean().optional(),
        no_embed: z.boolean().optional(),
        no_checks: z.boolean().optional(),
        limit: z.number().optional(),
        // Deprecated since 0.2: accepted and intentionally ignored so older agents keep working.
        scope: z.string().optional(),
    }, 'reindex', (a) => ({
        full: !!a.full,
        noEmbed: !!a.no_embed,
        noChecks: !!a.no_checks,
        limit: a.limit,
    }));
    heavy('embed_rebuild', {}, 'embed_rebuild');
    heavy('catalog_scan', {}, 'catalog_scan');
    heavy('coverage', { tests: z.array(z.string()).optional() }, 'coverage', (a) => ({ testFiles: a.tests }));

    return server;
}

export async function startMcpServer({ root: rootOverride }: { root?: string } = {}) {
    const { rootPath: root, identity: rootIdentity } = managedProject(rootOverride || process.env.CODEINTEL_PROJECT || findProjectRoot(process.cwd()));
    const cfg = loadConfig(root);

    // Тёплое состояние под управлением шлюза: при CODEINTEL_WATCH сервер держит watcher+idle+L1 (§7.1a).
    if (process.env.CODEINTEL_WATCH && process.env.CODEINTEL_WATCH !== '0') {
        try {
            const { startWatch } = await import('../index/watcher.mjs');
            startWatch(root, cfg, {
                enqueue: async (paths) => { startJob(root, 'reindex', { paths }, { source: 'watcher', rootIdentity }); },
            });
            log.info('watcher запущен; reindex/L1 идут через durable coordinator');
        } catch (e) {
            log.warn('не удалось запустить watcher:', e.message);
        }
    }

    const serving = serveStdio(() => createMcpServer(root));
    log.info('codeintel MCP-сервер запущен (stdio), проект:', root);
    return serving;
}
