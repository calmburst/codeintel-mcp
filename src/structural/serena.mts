import type { CodeIntelConfig } from '../core/config.mjs';
// Клиент serena (LSP/tsserver) через её stdio MCP (§11). Точные references/definition/rename.
// Переиспользуется шлюзом-демоном (M8), который держит serena тёплой. serena НЕ модифицируется (R11).
import { existsSync } from 'node:fs';
import { McpStdioClient } from './mcpClient.mjs';

function serenaLaunch(cfg: CodeIntelConfig) {
    if (cfg?.serenaCommand) return { command: cfg.serenaCommand, args: cfg.serenaArgs || [] };
    const known = `${process.env.USERPROFILE || ''}\\.local\\bin\\serena.exe`;
    const command = existsSync(known) ? known : 'serena';
    return {
        command,
        args: ['start-mcp-server', '--context', 'claude-code', '--enable-gui-log-window', 'false', '--open-web-dashboard', 'false', '--enable-web-dashboard', 'false'],
    };
}

export class SerenaClient {
    mcp: McpStdioClient;
    activated: { root: string; connection: McpStdioClient["client"] } | null;
    projectRequests: Promise<unknown>;
    generation: number;

    constructor(cfg: CodeIntelConfig, launchOverride?: { command: string; args: string[] }) {
        const l = launchOverride || serenaLaunch(cfg);
        this.mcp = new McpStdioClient({ ...l, name: 'codeintel-serena-client' });
        this.activated = null;
        this.projectRequests = Promise.resolve();
        this.generation = 0;
    }
    start() {
        return this.mcp.start();
    }
    withProject(root: string, run) {
        const generation = this.generation;
        const result = this.projectRequests.then(async () => {
            if (generation !== this.generation) throw new Error('Serena session stopped');
            const connection = await this.mcp.start();
            if (generation !== this.generation) throw new Error('Serena session stopped');
            if (this.activated?.root !== root || this.activated.connection !== connection) {
                this.activated = null;
                try { await this.mcp.callTool('activate_project', { project: root }, { connection }); }
                catch (error) { if (generation === this.generation) await this.mcp.stop(); throw error; }
                if (generation !== this.generation) throw new Error('Serena session stopped');
                this.activated = { root, connection };
            }
            if (generation !== this.generation) throw new Error('Serena session stopped');
            const value = await run(connection);
            if (generation !== this.generation) throw new Error('Serena session stopped');
            return value;
        });
        this.projectRequests = result.catch(() => {});
        return result;
    }
    findSymbol(namePath, { relativePath, includeBody = false, depth = 0, connection }: {
        relativePath?: string;
        includeBody?: boolean;
        depth?: number;
        connection?: import('@modelcontextprotocol/client').Client;
    } = {}) {
        return this.mcp.callTool('find_symbol', { name_path: namePath, relative_path: relativePath, include_body: includeBody, depth }, { connection });
    }
    findReferences(namePath, { relativePath, connection }: { relativePath?: string; connection?: import('@modelcontextprotocol/client').Client } = {}) {
        return this.mcp.callTool('find_referencing_symbols', { name_path: namePath, relative_path: relativePath }, { connection });
    }
    listTools() {
        return this.mcp.listTools();
    }
    stop() {
        this.generation++;
        this.activated = null;
        const stopped = this.mcp.stop();
        this.projectRequests = stopped.catch(() => {});
        return stopped;
    }
}

export function serenaConfigured(cfg: CodeIntelConfig) {
    const l = serenaLaunch(cfg);
    return l.command === 'serena' || existsSync(l.command);
}
