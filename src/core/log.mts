// Единое логирование и кодировщик ошибок.
// Лёгкие/часто-вызываемые пути не должны сыпать в stdout (он занят протоколом MCP/JSON).
// Поэтому логи идут в stderr; уровень управляется CODEINTEL_LOG (error|warn|info|debug).

const LEVELS = { error: 0, warn: 1, info: 2, debug: 3 };
const current = LEVELS[process.env.CODEINTEL_LOG] ?? LEVELS.info;

function emit(level, args) {
    if (LEVELS[level] > current) return;
    const ts = new Date().toISOString();
    process.stderr.write(`[codeintel ${level} ${ts}] ${args.map(fmt).join(' ')}\n`);
}

function fmt(a) {
    if (a instanceof Error) return a.stack || a.message;
    if (typeof a === 'object') {
        try {
            return JSON.stringify(a);
        } catch {
            return String(a);
        }
    }
    return String(a);
}

export const log = {
    error: (...a) => emit('error', a),
    warn: (...a) => emit('warn', a),
    info: (...a) => emit('info', a),
    debug: (...a) => emit('debug', a),
};

// Коды ошибок инструмента — стабильны для скриптов/хуков.
export const ErrorCode = {
    NO_PROJECT: 'NO_PROJECT',
    NO_INDEX: 'NO_INDEX',
    JOB_NOT_FOUND: 'JOB_NOT_FOUND',
    DB: 'DB',
    VEC_UNAVAILABLE: 'VEC_UNAVAILABLE',
    EMBEDDER_UNAVAILABLE: 'EMBEDDER_UNAVAILABLE',
    EMBED_INPUT: 'EMBED_INPUT',
    BAD_ARGS: 'BAD_ARGS',
    NOT_IMPLEMENTED: 'NOT_IMPLEMENTED',
    IO: 'IO',
};

export class CodeIntelError extends Error {
    code: string;
    name: any;

    constructor(code, message) {
        super(message);
        this.code = code;
        this.name = 'CodeIntelError';
    }
}
