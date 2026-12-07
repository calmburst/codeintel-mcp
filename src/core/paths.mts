// Состояние новых проектов хранится вне исходников; существующие inline-каталоги сохраняются.
import { AsyncLocalStorage } from 'node:async_hooks';
import { DatabaseSync } from 'node:sqlite';
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { sha256 } from './hash.mjs';
import { CodeIntelError, ErrorCode } from './log.mjs';

const operationStates = new AsyncLocalStorage<Map<string, ReturnType<typeof selectedState>>>();
const projectStateFiles = ['index.db', 'config.json'];
const sqliteSidecars = ['index.db-wal', 'index.db-shm', 'index.db-journal'];

function existing(path: string) {
    try { return lstatSync(path, { bigint: true }); }
    catch (error) {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
        throw error;
    }
}

function physicalIfAvailable(path: string) {
    try { return realpathSync.native(path); }
    catch (error) {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
        throw error;
    }
}

export function canonicalProjectRoot(root: string, { directory = false }: { directory?: boolean } = {}) {
    const absolute = resolve(String(root));
    const present = existing(absolute);
    const rootPath = (present && physicalIfAvailable(absolute)) || absolute;
    let rootKey = rootPath;
    if (process.platform === 'win32') {
        // Keep existing Windows storage keys when the lowercase spelling names this same directory.
        const folded = rootPath.toLowerCase();
        if (!present) rootKey = folded;
        else if (physicalIfAvailable(folded) === rootPath) rootKey = folded;
    }
    if (!directory) return { rootPath, rootKey };
    const stat = statSync(rootPath, { bigint: true });
    if (!stat.isDirectory()) throw new CodeIntelError(ErrorCode.BAD_ARGS, 'требуется каталог проекта');
    return { rootPath, rootKey, identity: `${stat.dev}:${stat.ino}` };
}

function contained(root: string, path: string) {
    const rel = relative(root, path);
    return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep);
}

export function readOrdinaryFile(path: string, { identity, privateFile = false, singleLink = false, encoding = 'utf8' }: { identity?: string; privateFile?: boolean; singleLink?: boolean; encoding?: BufferEncoding } = {}) {
    const invalid = () => new CodeIntelError(ErrorCode.IO, 'файл подменён или имеет небезопасный тип');
    const before = lstatSync(path, { bigint: true });
    if (!before.isFile() || (identity && identity !== `${before.dev}:${before.ino}`)) throw invalid();
    const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
        const info = fstatSync(fd, { bigint: true });
        if (!info.isFile() || info.dev !== before.dev || info.ino !== before.ino
            || ((privateFile || singleLink) && info.nlink !== 1n)
            || (privateFile && process.platform !== 'win32' && (info.mode & 0o077n) !== 0n)) throw invalid();
        return readFileSync(fd, encoding);
    } finally { closeSync(fd); }
}

// Resolve existing targets and the deepest existing ancestor of a missing target.
export function resolveProjectPath(root: string, path: string, { missing = false, directory = false }: { missing?: boolean; directory?: boolean } = {}) {
    const { rootPath, identity: owner } = canonicalProjectRoot(root, { directory: true });
    if (typeof path !== 'string' || !path || path.includes('\0')) {
        throw new CodeIntelError(ErrorCode.BAD_ARGS, 'требуется путь внутри проекта');
    }
    const lexicalRoot = resolve(root);
    const abs = resolve(isAbsolute(path) ? lexicalRoot : rootPath, path);
    const denied = () => new CodeIntelError(ErrorCode.BAD_ARGS, 'путь вне разрешённого дерева проекта');
    if (process.platform === 'win32' && (path.replace(/^[a-z]:[\\/]/i, '').includes(':') || /^[\\/]{2}[?.][\\/]/.test(path))) throw denied();
    if (!contained(rootPath, abs) && !contained(lexicalRoot, abs)) throw denied();
    let ancestor = abs;
    let info = existing(abs);
    const present = !!info;
    while (!info && ancestor !== rootPath) {
        ancestor = dirname(ancestor);
        info = existing(ancestor);
    }
    if (!info) throw denied();
    let physical;
    try { physical = realpathSync.native(ancestor); }
    catch { throw denied(); }
    // Both paths are physical. A lexical Windows comparison would conflate case-sensitive siblings.
    if (physical !== rootPath && !physical.startsWith(rootPath.endsWith(sep) ? rootPath : rootPath + sep)) throw denied();
    const physicalInfo = statSync(physical, { bigint: true });
    if ((!info.isSymbolicLink() && (info.dev !== physicalInfo.dev || info.ino !== physicalInfo.ino))
        || realpathSync.native(ancestor) !== physical || canonicalProjectRoot(rootPath, { directory: true }).identity !== owner) throw denied();
    if (!present && !physicalInfo.isDirectory()) throw denied();
    if (!present && !missing) throw new CodeIntelError(ErrorCode.IO, 'файл проекта не найден');
    if (present && !(directory ? physicalInfo.isDirectory() : physicalInfo.isFile())) {
        throw new CodeIntelError(ErrorCode.BAD_ARGS, 'неподходящий тип пути проекта');
    }
    const effective = present ? physical : resolve(physical, relative(ancestor, abs));
    const relRoot = contained(rootPath, abs) ? rootPath : lexicalRoot;
    return { abs: effective, rel: relative(relRoot, abs).split(sep).join('/'), exists: present,
        identity: present ? `${physicalInfo.dev}:${physicalInfo.ino}` : null };
}

export function readProjectFile(root: string, path: string, { missing = false }: { missing?: boolean } = {}) {
    const target = resolveProjectPath(root, path, { missing });
    return target.exists ? readOrdinaryFile(target.abs, target) : null;
}

// Глобальный каталог инструмента — вне любого репозитория (§12.1).
export function globalDir() {
    return process.env.CODEINTEL_HOME || join(homedir(), '.codeintel');
}

export function catalogDbPath() {
    return join(globalDir(), 'catalog.db');
}

// Глобальная durable-очередь тяжёлых задач. Она намеренно живёт вне project root:
// несколько агентов и несколько репозиториев должны видеть одну и ту же квоту воркеров.
export function coordinatorDbPath() {
    return join(globalDir(), 'coordinator.db');
}

export function globalConfigPath() {
    return join(globalDir(), 'config.json');
}

function stateDirectoryForKey(key) {
    const name = basename(key).replace(/[<>:"/\\|?*\x00-\x1f]/g, '-').slice(0, 80).replace(/[. ]+$/g, '') || 'project';
    return join(resolve(globalDir()), 'projects', `${name}-${sha256(key).slice(0, 20)}`);
}

function externalProjectDir(root: string) {
    return stateDirectoryForKey(canonicalProjectRoot(root).rootKey);
}

function registeredLegacyState(root: string, current) {
    const catalog = catalogDbPath();
    const file = existing(catalog);
    if (!file?.isFile() || file.nlink !== 1n) return current;
    const db = new DatabaseSync(catalog, { readOnly: true });
    const possible = new Set();
    try {
        if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='projects' AND type='table'").get()) return current;
        const key = canonicalProjectRoot(root).rootKey;
        for (const row of db.prepare('SELECT root_path,index_db FROM projects').iterate()) {
            if (typeof row.root_path !== 'string' || typeof row.index_db !== 'string') throw new CodeIntelError(ErrorCode.DB, 'invalid catalog paths');
            let ownerKey;
            try { ownerKey = canonicalProjectRoot(row.root_path).rootKey; }
            catch (error) {
                if (error.code === 'EACCES' || error.code === 'EPERM') continue;
                throw error;
            }
            if (ownerKey !== key) continue;
            const lexical = resolve(row.root_path);
            const legacy = stateDirectoryForKey(process.platform === 'win32' ? lexical.toLowerCase() : lexical);
            if (legacy === current || resolve(row.index_db) !== join(legacy, 'index.db') || !existing(legacy)) continue;
            if (!normalStateDirectory(legacy)) throw new CodeIntelError(ErrorCode.IO, 'небезопасный путь прежнего хранилища по алиасу');
            validateStateFiles(legacy);
            if (!existing(row.index_db)) throw new CodeIntelError(ErrorCode.IO, 'в прежнем хранилище по алиасу отсутствует индекс');
            const index = new DatabaseSync(row.index_db, { readOnly: true });
            try {
                const meta = index.prepare("SELECT 1 FROM sqlite_schema WHERE name='meta' AND type='table'").get();
                const owner = meta && index.prepare("SELECT value FROM meta WHERE key='source_root'").get()?.value;
                if (owner !== key) throw new CodeIntelError(ErrorCode.IO, 'владелец прежнего хранилища по алиасу не подтверждён');
                possible.add(legacy);
            } finally { index.close(); }
        }
    } finally { db.close(); }
    if (possible.size > 1 || (possible.size && existing(join(current, 'index.db')))) {
        throw new CodeIntelError(ErrorCode.IO, 'зарегистрировано несколько хранилищ одного проекта');
    }
    return possible.values().next().value ?? current;
}

function normalStateDirectory(path: string) {
    const info = existing(path);
    return info && !info.isSymbolicLink() && info.isDirectory() ? info : null;
}

function validateStateFiles(path: string) {
    const unsafe = () => new CodeIntelError(ErrorCode.IO, 'небезопасный путь хранилища CodeIntel');
    const parent = dirname(path);
    if (existing(parent) && !normalStateDirectory(parent)) throw unsafe();
    const records = {};
    for (const name of [...projectStateFiles, ...sqliteSidecars]) {
        const file = existing(join(path, name));
        if (file && (file.isSymbolicLink() || !file.isFile() || file.nlink !== 1n)) throw unsafe();
        records[name] = file ? `${file.dev}:${file.ino}` : null;
    }
    return records;
}

function selectedState(root: string, prior?: { path: string }) {
    const { rootPath, rootKey } = canonicalProjectRoot(root);
    const legacy = join(rootPath, '.codeintel');
    const inline = normalStateDirectory(legacy);
    const current = externalProjectDir(rootPath);
    const unsafe = () => new CodeIntelError(ErrorCode.IO, 'небезопасный путь хранилища CodeIntel');
    if (existing(legacy) && !inline) throw unsafe();
    const external = prior && prior.path !== legacy ? prior.path : registeredLegacyState(rootPath, current);
    if (external !== current && existing(join(current, 'index.db'))) {
        throw new CodeIntelError(ErrorCode.IO, 'зарегистрировано несколько хранилищ одного проекта');
    }
    const managed = normalStateDirectory(external);
    if (existing(external) && !managed) throw unsafe();
    const externalIndex = managed && existing(join(external, 'index.db'));
    if (inline && externalIndex && existing(join(legacy, 'index.db'))) {
        throw new CodeIntelError(ErrorCode.IO, 'найдены локальное и внешнее хранилища одного проекта');
    }
    const useInline = inline && !externalIndex;
    const path = useInline ? legacy : external;
    const info = useInline ? inline : managed;
    const parent = existing(dirname(path));
    if (parent && (parent.isSymbolicLink() || !parent.isDirectory())) throw unsafe();
    const rootInfo = existing(rootPath);
    const files = validateStateFiles(path);
    return { path, rootKey, rootStamp: rootInfo ? `${rootInfo.dev}:${rootInfo.ino}` : null,
        parentStamp: parent ? `${parent.dev}:${parent.ino}` : null,
        stamp: info ? `${info.dev}:${info.ino}` : null, files };
}

// Поднимаемся до ближайшего Git, legacy или инициализированного внешнего root.
// Если маркеров нет — сам стартовый каталог считается корнем (drop-in на не-git папку, §12.3).
export function findProjectRoot(start = process.cwd()) {
    let dir = resolve(start);
    for (;;) {
        const external = externalProjectDir(dir);
        if (existsSync(join(dir, '.git')) || normalStateDirectory(join(dir, '.codeintel'))
            || existsSync(join(external, 'index.db')) || existsSync(join(external, 'config.json'))) return dir;
        if (registeredLegacyState(dir, external) !== external) return dir;
        const parent = dirname(dir);
        if (parent === dir) return resolve(start);
        dir = parent;
    }
}

function projectState(root: string) {
    const states = operationStates.getStore();
    if (!states) return selectedState(root);
    const keys = [resolve(root), canonicalProjectRoot(root).rootKey];
    const pinned = keys.map(key => states.get(key)).find(Boolean);
    if (pinned && pinned.rootKey !== keys[1]) throw new CodeIntelError(ErrorCode.IO, 'корень CodeIntel изменился во время операции');
    const selected = selectedState(root, pinned);
    for (const key of keys) {
        const prior = states.get(key);
        if (!prior) continue;
        const directoryChanged = ['rootStamp', 'parentStamp', 'stamp'].some(field => prior[field] !== null && prior[field] !== selected[field]);
        const fileChanged = projectStateFiles.some(name => prior.files[name] !== null && prior.files[name] !== selected.files[name]);
        if (prior.path !== selected.path || directoryChanged || fileChanged) {
            throw new CodeIntelError(ErrorCode.IO, 'состояние CodeIntel изменилось во время операции');
        }
    }
    for (const key of keys) states.set(key, selected);
    return selected;
}

export function projectDir(root: string): string {
    return projectState(root).path;
}

export function withProjectState<T>(run: () => T): T {
    return operationStates.getStore() ? run() : operationStates.run(new Map(), run);
}

export function indexDbPath(root: string) {
    return join(projectDir(root), 'index.db');
}

export function indexLocation(root: string) {
    const { path, rootKey, files } = projectState(root);
    return { path: join(path, 'index.db'), rootKey, sidecars: sqliteSidecars.map(name => files[name]) };
}

export function projectConfigPath(root: string) {
    return join(projectDir(root), 'config.json');
}

// Путь к графу CRG (read-only), если присутствует.
export function crgDbPath(root: string) {
    const p = resolveProjectPath(root, '.code-review-graph/graph.db', { missing: true });
    return p.exists ? p.abs : null;
}

export function isDir(p: string): boolean {
    try {
        return statSync(p).isDirectory();
    } catch {
        return false;
    }
}
