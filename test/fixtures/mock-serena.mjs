// Мок stdio-MCP сервера serena для тестов клиента (без тяжёлого холодного старта реальной serena).
import { McpServer } from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { z } from 'zod';

const server = new McpServer({ name: 'mock-serena', version: '0.0.1' });

server.registerTool('activate_project', { inputSchema: z.object({ project: z.string() }) }, async ({ project }) => ({
    content: [{ type: 'text', text: `activated ${project}` }],
}));

server.registerTool(
    'find_symbol',
    { inputSchema: z.object({ name_path: z.string(), relative_path: z.string().optional(), include_body: z.boolean().optional(), depth: z.number().optional() }) },
    async ({ name_path }) => ({ content: [{ type: 'text', text: `DEFINITION ${name_path} at mock.mjs:1` }] }),
);

server.registerTool('find_referencing_symbols', { inputSchema: z.object({ name_path: z.string(), relative_path: z.string().optional() }) }, async ({ name_path }) => ({
    content: [{ type: 'text', text: `REF ${name_path} <- callerA mock.mjs:10\nREF ${name_path} <- callerB other.mjs:20` }],
}));

await server.connect(new StdioServerTransport());
