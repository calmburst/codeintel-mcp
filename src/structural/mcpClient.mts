// Генерик stdio-MCP клиент (общая основа для проксирования serena и CRG, §7.1a/§11).
// Тонкая обёртка SDK; держится тёплым в шлюзе-демоне (M8).
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { log } from '../core/log.mjs';

export class McpStdioClient {
    command: string;
    args: string[];
    name: string;
    env: NodeJS.ProcessEnv;
    timeoutMs: number;
    client: Client | null;
    connecting: Promise<Client> | null;
    initializing: Client | null;

    constructor({ command, args = [], name = 'codeintel-mcp-client', env, timeoutMs }: { command: string; args?: string[]; name?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number }) {
        this.command = command;
        this.args = args;
        this.name = name;
        this.env = env;
        this.timeoutMs = Number(timeoutMs || process.env.CODEINTEL_DOWNSTREAM_TIMEOUT_MS || 120_000);
        this.client = null;
        this.connecting = null;
    }

    async start() {
        if (this.client) return this.client;
        const pending = this.connecting ??= this.connect();
        try { return await pending; }
        finally { if (this.connecting === pending) this.connecting = null; }
    }

    async connect() {
        // windowsHide — чтобы spawn serena/CRG не открывал консольных окон на Windows (если SDK прокидывает в spawn).
        const transportOptions = { command: this.command, args: this.args, windowsHide: true, ...(this.env ? { env: this.env } : {}) };
        const transport = new StdioClientTransport(transportOptions);
        const client = new Client({ name: this.name, version: '0.2.0' }, { capabilities: {} });
        this.initializing = client;
        let closed = false;
        client.onclose = () => {
            closed = true;
            if (this.client === client) this.client = null;
        };
        try {
            await client.connect(transport, { timeout: this.timeoutMs });
            if (closed || this.initializing !== client) throw new Error('MCP connection closed during initialization');
        } catch (error) {
            await client.close().catch(() => {});
            throw error;
        } finally {
            if (this.initializing === client) this.initializing = null;
        }
        this.client = client;
        log.debug(`MCP подключён: ${this.name}`);
        return client;
    }

    async callTool(name, args, options?: { connection?: Client }) {
        const r = await this.callToolRaw(name, args, options);
        if (r.isError) throw new Error(`MCP tool ${name} returned an error`);
        const text = (r.content || []).map((c) => (c.type === 'text' ? c.text : '')).join('\n');
        return { text, raw: r };
    }

    async listTools() {
        return (await this.listToolDefs()).map((t) => t.name);
    }

    // Полные определения инструментов (name/description/inputSchema) — для прозрачной федерации шлюзом.
    async listToolDefs() {
        const client = await this.start();
        return (await client.listTools(undefined, { timeout: this.timeoutMs })).tools;
    }

    // Сырой вызов инструмента (полный результат MCP) — для проксирования без переупаковки.
    async callToolRaw(name, args, { connection }: { connection?: import('@modelcontextprotocol/client').Client } = {}) {
        const client = connection || await this.start();
        if (client !== this.client) throw new Error('the MCP connection is no longer active');
        const result = await client.callTool({ name, arguments: args || {} }, { timeout: this.timeoutMs });
        if (client !== this.client) throw new Error('the MCP connection is no longer active');
        return result;
    }

    async stop() {
        const client = this.client || this.initializing;
        this.initializing = null;
        this.connecting = null;
        this.client = null;
        await client?.close().catch(() => {});
    }
}
