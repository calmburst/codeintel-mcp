import { randomBytes, timingSafeEqual } from 'node:crypto';
import { linkSync, lstatSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { globalDir, readOrdinaryFile } from './paths.mjs';
import { CodeIntelError, ErrorCode } from './log.mjs';

const TOKEN = /^[A-Za-z0-9._~+\/-]{32,256}$/;

export function serviceToken(kind, { create = false }: { create?: boolean } = {}) {
    const invalid = () => new CodeIntelError(ErrorCode.BAD_ARGS, 'некорректный токен локального сервиса CodeIntel');
    const env = process.env[`CODEINTEL_${kind.toUpperCase()}_TOKEN`];
    if (env !== undefined) {
        if (!TOKEN.test(env)) throw invalid();
        return env;
    }
    const path = join(globalDir(), `${kind}.token`);
    if (create && !lstatSync(path, { throwIfNoEntry: false })) {
        mkdirSync(globalDir(), { recursive: true, mode: 0o700 });
        const temporary = `${path}.${randomBytes(16).toString('hex')}.tmp`;
        writeFileSync(temporary, randomBytes(32).toString('base64url') + '\n', { flag: 'wx', mode: 0o600 });
        try {
            linkSync(temporary, path);
        } catch (error) {
            if (error.code !== 'EEXIST') throw error;
        } finally { unlinkSync(temporary); }
    }
    let token;
    for (let attempt = 0; ; attempt++) {
        try { token = readOrdinaryFile(path, { privateFile: true }).trim(); break; }
        catch (error) {
            if (error.code === 'ENOENT' && !create) return null;
            // The winning publisher briefly holds a second link; never accept a linked private file.
            if (attempt >= 20 || error.code !== 'IO') throw error;
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
        }
    }
    if (!TOKEN.test(token)) throw invalid();
    return token;
}

export function authorizedBearer(value, token) {
    if (typeof value !== 'string' || value.length !== token.length + 7 || !value.startsWith('Bearer ')) return false;
    const bytes = Buffer.from(value.slice(7));
    const expected = Buffer.from(token);
    return bytes.length === expected.length && timingSafeEqual(bytes, expected);
}
