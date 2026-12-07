#!/usr/bin/env node
// Артефакт 3: федерирующий шлюз-демон (единая точка подключения агентов). Реализация — веха M8.
import { log } from '../src/core/log.mjs';

try {
    const { startGateway } = await import('../src/gateway/daemon.mjs');
    await startGateway(process.argv.slice(2));
} catch (e) {
    log.error(e);
    process.exit(1);
}
