import { randomUUID } from 'node:crypto';
import { closeSync, fstatSync, lstatSync, mkdirSync, openSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { canonicalProjectRoot, globalDir } from '../core/paths.mjs';
import { sha256 } from '../core/hash.mjs';

// Keep the same descriptor for headers, child output, byte counts and summaries.
export function createJobLog(root: string, type, jobId: string) {
    if (!/^[a-z0-9][a-z0-9_-]{0,95}$/i.test(type)) throw new Error('invalid CodeIntel log type');
    // The operator-owned home is the trust anchor, even for projects with legacy inline state.
    mkdirSync(resolve(globalDir()), { recursive: true, mode: 0o700 });
    const home = realpathSync.native(resolve(globalDir()));
    const project = canonicalProjectRoot(root, { directory: true });
    const location = relative(project.rootPath, home);
    if (!isAbsolute(location) && location !== '..' && !location.startsWith('..' + sep)) {
        throw new Error('CODEINTEL_HOME for job logs must be outside the project');
    }
    const parent = join(home, 'job-logs');
    const dir = join(parent, sha256(project.rootKey));
    for (const path of [home, parent, dir]) {
        if (path !== home) {
            try { mkdirSync(path, { mode: 0o700 }); }
            catch (error) { if (error.code !== 'EEXIST') throw error; }
        }
        const info = lstatSync(path);
        if (!info.isDirectory() || (process.platform !== 'win32' && (info.uid !== process.getuid() || (info.mode & 0o022)))) {
            throw new Error('invalid CodeIntel log directory');
        }
    }
    const before = lstatSync(dir, { bigint: true });
    const valid = () => realpathSync.native(dir) === dir;
    if (!before.isDirectory() || !valid()) throw new Error('invalid CodeIntel log directory');
    const label = String(jobId || 'direct').replace(/[^a-zA-Z0-9._-]+/g, '-').slice(0, 96);
    const abs = join(dir, `${type}-${label}-${randomUUID()}.log`);
    const fd = openSync(abs, 'ax+', 0o600);
    try {
        const after = lstatSync(dir, { bigint: true });
        const file = fstatSync(fd, { bigint: true }), entry = lstatSync(abs, { bigint: true });
        if (after.dev !== before.dev || after.ino !== before.ino || !valid() ||
            !file.isFile() || file.nlink !== 1n || file.ino !== entry.ino || file.dev !== entry.dev) {
            throw new Error('CodeIntel log changed during creation');
        }
        return { abs, fd };
    } catch (error) { closeSync(fd); throw error; }
}
