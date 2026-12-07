// Компактные read-only команды для агентского рабочего цикла.
import { spawnSync } from 'node:child_process';
import { doctor } from '../agent/doctor.mjs';
import { changePack } from '../agent/changePack.mjs';
import { affectedPlan } from '../agent/affectedPlan.mjs';
import { knowledge } from '../agent/knowledge.mjs';
import { profileSummary } from '../core/profile.mjs';
import { CodeIntelError, ErrorCode } from '../core/log.mjs';

function csv(value) {
    return typeof value === 'string' ? value.split(',').map((item) => item.trim()).filter(Boolean) : [];
}

export function changedFiles(root: string, { scope = 'uncommitted', range, changed }: { scope?: string; range?: string; changed?: any } = {}) {
    if (changed) return csv(changed);
    const effectiveScope = range && scope === 'uncommitted' ? 'range' : scope;
    if (!['uncommitted', 'staged', 'range'].includes(effectiveScope)) {
        throw new CodeIntelError(ErrorCode.BAD_ARGS, `неизвестный git scope: ${scope}`);
    }
    if (effectiveScope === 'range' && !range) throw new CodeIntelError(ErrorCode.BAD_ARGS, 'scope=range требует --range <base..head>');

    const gitError = (args, result) => {
        const detail = result.error?.message || String(result.stderr || '').trim() || `exit ${result.status}`;
        return new CodeIntelError(ErrorCode.IO, `git ${args.join(' ')}: ${detail}`);
    };
    const runGit = (args, { allowFailure = false }: { allowFailure?: boolean } = {}) => {
        const result = spawnSync('git', ['-C', root, ...args], {
            encoding: 'utf8',
            timeout: 10000,
            maxBuffer: 32 * 1024 * 1024,
            windowsHide: true,
        });
        if (!allowFailure && (result.error || result.status !== 0)) {
            throw gitError(args, result);
        }
        return result;
    };
    const parseNameStatus = (output) => {
        const tokens = String(output || '').split('\0');
        const files = [];
        for (let i = 0; i < tokens.length;) {
            const status = tokens[i++];
            if (!status) continue;
            const first = tokens[i++];
            if (first) files.push(first.replace(/\\/g, '/'));
            if (/^[RC]/.test(status)) {
                const second = tokens[i++];
                if (second) files.push(second.replace(/\\/g, '/'));
            }
        }
        return files;
    };
    const diffArgs = ['diff', '--name-status', '-z', '--find-renames'];
    if (effectiveScope === 'staged') diffArgs.push('--cached');
    else if (effectiveScope === 'range') diffArgs.push(range);
    else diffArgs.push('HEAD');
    diffArgs.push('--');

    let result = runGit(diffArgs, { allowFailure: effectiveScope === 'uncommitted' });
    let files;
    if (effectiveScope === 'uncommitted' && (result.error || result.status !== 0)) {
        // Only an unborn branch may legitimately lack HEAD. If HEAD exists, preserve the
        // original diff failure instead of silently returning a different scope.
        const head = runGit(['rev-parse', '--verify', '--quiet', 'HEAD'], { allowFailure: true });
        if (!head.error && head.status === 0) throw gitError(diffArgs, result);
        const worktree = runGit(['rev-parse', '--is-inside-work-tree']);
        const symbolicHead = runGit(['symbolic-ref', '-q', 'HEAD'], { allowFailure: true });
        if (String(worktree.stdout || '').trim() !== 'true' || symbolicHead.error || symbolicHead.status !== 0) throw gitError(diffArgs, result);
        // Unborn repository: staged/unstaged state is still knowable.
        const unstaged = runGit(['diff', '--name-status', '-z', '--find-renames', '--']);
        const staged = runGit(['diff', '--cached', '--name-status', '-z', '--find-renames', '--']);
        files = [...parseNameStatus(unstaged.stdout), ...parseNameStatus(staged.stdout)];
    } else {
        files = parseNameStatus(result.stdout);
    }
    if (effectiveScope === 'uncommitted') {
        const untracked = runGit(['ls-files', '--others', '--exclude-standard', '-z']);
        files.push(...String(untracked.stdout || '').split('\0').filter(Boolean).map((item) => item.replace(/\\/g, '/')));
    }
    return [...new Set<string>(files)];
}

export function registerAgentCommands(define) {
    define('doctor', {
        aliases: ['explain-miss', 'explain_miss'],
        describe: 'read-only диагностика: почему file/symbol/query отсутствует в индексе; exclusions/parser/chunks/embeddings/CRG',
        run: ({ root, cfg, opts, positional }) => doctor(root, cfg, {
            file: opts.file,
            symbol: opts.symbol ? {
                name: opts.symbol,
                file: opts.file,
                kind: opts.kind,
                line: opts.line ? Number(opts.line) : undefined,
            } : undefined,
            query: opts.query || positional.join(' ') || undefined,
            k: opts.k ? Number(opts.k) : 5,
        }),
    });

    define('change-pack', {
        aliases: ['change_pack'],
        describe: 'один компактный read-only пакет по uncommitted/staged/git range: symbols, impact, affected, clones, health',
        run: ({ root, cfg, opts }) => changePack(root, cfg, {
            scope: opts.scope || 'uncommitted',
            range: opts.range,
            maxFiles: opts['max-files'] ? Number(opts['max-files']) : 20,
            maxSymbols: opts['max-symbols'] ? Number(opts['max-symbols']) : 30,
            impactItems: opts['impact-items'] ? Number(opts['impact-items']) : 5,
            cloneThreshold: opts['clone-threshold'] ? Number(opts['clone-threshold']) : 0.9,
            cloneK: opts['clone-k'] ? Number(opts['clone-k']) : 3,
            budgetChars: opts['budget-chars'] ? Number(opts['budget-chars']) : undefined,
        }),
    });

    define('affected-plan', {
        aliases: ['affected_plan'],
        describe: 'read-only план affected-тестов с причинами; ничего не запускает',
        run: ({ root, cfg, opts }) => affectedPlan(root, cfg, {
            changedFiles: changedFiles(root, { scope: opts.scope, range: opts.range, changed: opts.changed }),
            changedSymbols: csv(opts.symbols),
        }),
    });

    define('knowledge', {
        describe: 'код и записи notepad одним ответом: ровно один из --query "<текст>" | --symbol X | --file <путь>; --k 5',
        run: ({ root, cfg, opts }) => knowledge(root, cfg, { query: opts.query, symbol: opts.symbol, file: opts.file, k: opts.k ? Number(opts.k) : undefined }),
    });

    define('profile', {
        describe: 'read-only p50/p95/output/cache/degradation по tool-вызовам; --tool search --hours 24 --limit 2000',
        run: ({ root, opts }) => profileSummary(root, {
            tool: opts.tool,
            sinceMs: opts.hours ? Number(opts.hours) * 60 * 60 * 1000 : 24 * 60 * 60 * 1000,
            limit: opts.limit ? Number(opts.limit) : undefined,
        }),
    });
}
