#!/usr/bin/env node
// Артефакт 2: MCP-сервер утилиты (stdio). Реализация — веха M7.
import { log } from '../src/core/log.mjs';

try {
    const { startMcpServer } = await import('../src/mcp/server.mjs');
    await startMcpServer();
} catch (e) {
    log.error(e);
    process.exit(1);
}
