import type { CodeIntelConfig } from '../core/config.mjs';
// Перечисление индексируемых файлов (§9.3): уважение корневых и вложенных .gitignore,
// явные include/exclude и чёрный список каталогов.
import { readdirSync, readFileSync, statSync, existsSync } from 'node:fs';
import { basename, isAbsolute, join, relative, sep } from 'node:path';
import ignoreModule from 'ignore';
const ignore = ignoreModule.default;

// Один matcher относится к каталогу, в котором лежит .gitignore; пути для него
// вычисляются относительно этого каталога, как требует gitignore semantics.
function buildGitIgnore(dir, { readFile = readFileSync, onReadError }: { readFile?: typeof import('node:fs').readFileSync; onReadError?: (...args: any[]) => any } = {}) {
    const gi = join(dir, '.gitignore');
    if (!existsSync(gi)) return null;
    const matcher = ignore();
    try {
        matcher.add(readFile(gi, 'utf8'));
    } catch (error) {
        onReadError?.(gi, error);
    }
    return matcher;
}

function toPosixRel(root: string, abs: string) {
    return relative(root, abs).split(sep).join('/');
}

// Определить язык по расширению; null — файл не индексируется.
export function langOf(cfg: CodeIntelConfig, path: string) {
    const dot = path.lastIndexOf('.');
    const byExtension = dot >= 0 ? cfg.languages[path.slice(dot).toLowerCase()] : null;
    return byExtension || cfg.filenames?.[basename(path).toLowerCase()] || null;
}

function blacklistSet(cfg: CodeIntelConfig) {
    return new Set((cfg.blacklist || []).map((name) => String(name).toLowerCase()));
}

function ignores(matcher, rel: string, isDirectory = false) {
    if (!matcher) return false;
    return matcher.ignores(isDirectory ? `${rel}/` : rel);
}

function ignoredByGitStack(stack, rel: string, isDirectory = false) {
    let ignored = false;
    for (const { base, matcher } of stack) {
        if (!matcher) continue;
        const local = base ? (rel.startsWith(`${base}/`) ? rel.slice(base.length + 1) : null) : rel;
        if (!local) continue;
        const result = matcher.test(isDirectory ? `${local}/` : local);
        if (result.ignored) ignored = true;
        else if (result.unignored) ignored = false;
    }
    return ignored;
}

function hasBlacklistedSegment(rel: string, blackset) {
    return rel.split('/').some((segment) => blackset.has(segment.toLowerCase()));
}

// `ignore` can tell whether a complete path matches, but not whether a glob may
// match a descendant. This conservative prefix check prevents premature pruning
// of a gitignored parent for an explicitly included nested source. Ambiguous
// basename/wildcard patterns intentionally keep the subtree traversable.
function includeMayMatchDescendant(patterns, rel: string) {
    const dir = rel.replace(/\/+$/, '');
    return (patterns || []).some((rawPattern) => {
        let pattern = String(rawPattern).trim().replace(/\\/g, '/');
        if (!pattern || pattern.startsWith('#') || pattern.startsWith('!')) return false;
        pattern = pattern.replace(/^\/+/, '');
        if (!pattern.includes('/')) return true;

        const wildcardAt = pattern.search(/[?*[{]/);
        const literal = wildcardAt < 0 ? pattern : pattern.slice(0, pattern.lastIndexOf('/', wildcardAt) + 1);
        const staticPrefix = literal.replace(/\/+$/, '');
        if (!staticPrefix) return true;
        return staticPrefix === dir
            || staticPrefix.startsWith(`${dir}/`)
            || dir.startsWith(`${staticPrefix}/`);
    });
}

// Предикат для chokidar `ignored`: true = игнорировать путь. Каталоги пропускаем (false),
// кроме чёрного списка/gitignored, чтобы watcher мог рекурсировать; файлы фильтруем по ext/gitignore.
export function makeIgnoredPredicate(root: string, cfg: CodeIntelConfig) {
    const matcherCache = new Map();
    const readErrorBases = new Set();
    const observations = new Map<string, {text?: string; error?: string}>();
    const observe = (path: string) => {
        try { return { text: readFileSync(path, 'utf8') }; }
        catch (error) { return { error: String(error.code || error.message) }; }
    };
    const matcherAt = (base) => {
        if (matcherCache.has(base)) return matcherCache.get(base);
        const dir = base ? join(root, ...base.split('/')) : root;
        const path = join(dir, '.gitignore');
        const observation = observe(path);
        observations.set(path, observation);
        if (observation.error && observation.error !== 'ENOENT') readErrorBases.add(base);
        const matcher = observation.text === undefined ? null : ignore().add(observation.text);
        matcherCache.set(base, matcher);
        return matcher;
    };
    matcherAt('');
    const includeIg = cfg.include?.length ? ignore().add(cfg.include) : null;
    const excludeIg = cfg.exclude?.length ? ignore().add(cfg.exclude) : null;
    const blackset = blacklistSet(cfg);
    const predicate = (abs, stats) => {
        if (abs === root) return false;
        const rel = toPosixRel(root, abs);
        if (!rel) return false;
        if (rel === '..' || rel.startsWith('../') || isAbsolute(rel)) return true;
        const isDir = stats ? stats.isDirectory() : !langOf(cfg, abs); // без stats считаем «не файл с расширением» каталогом-кандидатом
        const parts = rel.split('/');
        const containingParts = parts.slice(0, -1);
        if (hasBlacklistedSegment(isDir ? rel : containingParts.join('/'), blackset)) return true;
        if (parts.at(-1) === '.gitignore') return false;
        const gitStack = [{ base: '', matcher: matcherAt('') }];
        for (let i = 1; i <= containingParts.length; i++) {
            const base = containingParts.slice(0, i).join('/');
            gitStack.push({ base, matcher: matcherAt(base) });
        }
        if ([...readErrorBases].some((base) => !base || rel === base || rel.startsWith(`${base}/`))) return true;
        // The predicate is also called directly by doctor for a file, without first
        // visiting its parents, so every path segment must enforce the blacklist.
        if (isDir) {
            if (ignores(excludeIg, rel, true)) return true;
            return ignoredByGitStack(gitStack, rel, true) && !includeMayMatchDescendant(cfg.include, rel);
        }
        if (!langOf(cfg, abs)) return true;
        if (ignores(excludeIg, rel)) return true;
        if (ignoredByGitStack(gitStack, rel) && !ignores(includeIg, rel)) return true;
        return false;
    };
    // After Chokidar is ready all subscriptions are live. Verify the rule snapshots used
    // during its crawl, including previously absent or unreadable files.
    predicate.rulesCurrent = () => {
        for (const [path, before] of observations) {
            const after = observe(path);
            if (before.text !== after.text || before.error !== after.error) return false;
        }
        return true;
    };
    return predicate;
}

// Перечислить файлы под фильтром. Возвращает совместимый Array<{abs,rel,lang,size,mtimeMs}>
// с non-enumerable `failures`: [{stage,path,kind,error}]. Ошибка обхода не равна удалению —
// indexer использует failed prefix/path, чтобы сохранить последний известный хороший subtree.
export function walk(root: string, cfg: CodeIntelConfig, { readdir = readdirSync, stat = statSync, readFile = readFileSync }: {
    readdir?: typeof import('node:fs').readdirSync;
    stat?: typeof import('node:fs').statSync;
    readFile?: typeof import('node:fs').readFileSync;
} = {}) {
    const failures: { stage: string; path: string; kind: string; error: string }[] = [];
    const out = [] as { abs: string; rel: string; lang: string; size: number; mtimeMs: number }[] & { failures?: typeof failures };
    Object.defineProperty(out, 'failures', { value: failures, enumerable: false });

    const recordFailure = (stage, abs, kind, error) => {
        const rel = toPosixRel(root, abs);
        failures.push({
            stage,
            path: rel && rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel) ? rel : '',
            kind,
            error: error?.message || String(error),
        });
    };
    const rootGitIg = buildGitIgnore(root, {
        readFile,
        onReadError(_gitignore, error) {
            // Without the ignore contract, scanning can ingest generated/vendor source. Abort the
            // snapshot as an unreadable root instead of treating .gitignore as silently empty.
            recordFailure('gitignore', root, 'prefix', error);
        },
    });
    const includeIg = cfg.include?.length ? ignore().add(cfg.include) : null;
    const excludeIg = cfg.exclude?.length ? ignore().add(cfg.exclude) : null;
    const blackset = blacklistSet(cfg);
    if (failures.length) return out;

    const recur = (dir, base, parentGitStack) => {
        let gitStack = parentGitStack;
        if (base) {
            let nestedReadFailed = false;
            const nested = buildGitIgnore(dir, {
                readFile,
                onReadError(_gitignore, error) {
                    nestedReadFailed = true;
                    recordFailure('gitignore', dir, 'prefix', error);
                },
            });
            if (nestedReadFailed) return;
            gitStack = [...parentGitStack, { base, matcher: nested }];
        }
        let entries;
        try {
            entries = readdir(dir, { withFileTypes: true });
        } catch (error) {
            recordFailure('readdir', dir, 'prefix', error);
            return;
        }
        for (const e of entries) {
            const abs = join(dir, e.name);
            const rel = toPosixRel(root, abs);
            if (e.isDirectory()) {
                if (blackset.has(e.name.toLowerCase())) continue;
                if (ignores(excludeIg, rel, true)) continue;
                // Explicit include may target a file several levels below a gitignored parent.
                if (ignoredByGitStack(gitStack, rel, true) && !includeMayMatchDescendant(cfg.include, rel)) continue;
                recur(abs, rel, gitStack);
            } else if (e.isFile()) {
                const lang = langOf(cfg, abs);
                if (!lang) continue;
                if (ignores(excludeIg, rel)) continue;
                if (ignoredByGitStack(gitStack, rel) && !ignores(includeIg, rel)) continue;
                let st;
                try {
                    st = stat(abs);
                } catch (error) {
                    recordFailure('stat', abs, 'file', error);
                    continue;
                }
                out.push({ abs, rel, lang, size: st.size, mtimeMs: st.mtimeMs });
            }
        }
    };
    recur(root, '', [{ base: '', matcher: rootGitIg }]);
    return out;
}
