import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { delimiter, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { CodeIntelError, ErrorCode } from './log.mjs';

export function getTrustedSearchPath(path: string, excludedRoot) {
    const root = excludedRoot ? realpathSync.native(excludedRoot) : null;
    const directories = new Set();
    for (const dir of path.split(delimiter).map(value => value.replace(/^"|"$/g, '')).filter(isAbsolute)) {
        try {
            const lexical = excludedRoot ? relative(resolve(excludedRoot), resolve(dir)) : null;
            if (lexical !== null && !isAbsolute(lexical) && lexical !== '..' && !lexical.startsWith('..' + sep)) continue;
            const physical = realpathSync.native(dir);
            if (!statSync(physical).isDirectory()) continue;
            const rel = root ? relative(root, physical) : null;
            if (rel !== null && !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)) continue;
            directories.add(physical);
        } catch { /* ignore unavailable PATH locations */ }
    }
    if (!directories.size) throw new CodeIntelError(ErrorCode.BAD_ARGS, 'доверенный PATH пуст');
    return [...directories].join(delimiter);
}

export function trustedExecutable(command, { base, excludedRoot, path = process.env.PATH ?? '' }: { base?: string; excludedRoot?: string; path?: string } = {}) {
    const explicit = isAbsolute(command) || /[/\\]/.test(command);
    const names = process.platform === 'win32' && !extname(command) ? [command + '.exe', command + '.com'] : [command];
    const folders = explicit ? [base] : getTrustedSearchPath(path, excludedRoot).split(delimiter);
    for (const folder of folders) {
        for (const name of names) {
            if (process.platform === 'win32' && !/\.(exe|com)$/i.test(name)) continue;
            const candidate = isAbsolute(name) ? name : explicit ? (folder && resolve(folder, name)) : join(folder, name);
            if (!candidate) continue;
            try {
                if (excludedRoot) {
                    const logical = relative(resolve(excludedRoot), candidate);
                    if (!isAbsolute(logical) && logical !== '..' && !logical.startsWith('..' + sep)) continue;
                }
                const physical = realpathSync.native(candidate);
                if (excludedRoot) {
                    const rel = relative(realpathSync.native(excludedRoot), physical);
                    if (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)) continue;
                }
                if (!statSync(physical).isFile()) continue;
                accessSync(physical, process.platform === 'win32' ? constants.R_OK : constants.X_OK);
                return physical;
            } catch { /* try next trusted PATH entry */ }
        }
    }
    throw new CodeIntelError(ErrorCode.BAD_ARGS, `доверенный исполняемый файл недоступен: ${command}`);
}
