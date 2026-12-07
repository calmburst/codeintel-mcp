#!/usr/bin/env node
// Артефакт 2: MCP-сервер утилиты (stdio). Реализация — веха M7.
import { CodeIntelError, ErrorCode, log } from '../src/core/log.mjs';

try {
    const { startMcpServer } = await import('../src/mcp/server.mjs');
    await startMcpServer();
} catch (e) {
    if (e?.code === 'ERR_MODULE_NOT_FOUND') {
        log.error('MCP-сервер ещё не реализован (веха M7)');
        process.exit(3);
    }
    log.error(e);
    process.exit(1);
}
