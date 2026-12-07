// Мок stdio-MCP сервера code-review-graph для детерминированного теста CrgClient.
import { McpServer } from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { z } from 'zod';

const server = new McpServer({ name: 'mock-crg', version: '0.0.1' });

server.registerTool(
    'get_impact_radius_tool',
    { inputSchema: z.object({ changed_files: z.array(z.string()).optional(), repo_root: z.string().optional(), max_depth: z.number().optional(), detail_level: z.string().optional() }) },
    async ({ changed_files }) => ({
        content: [
            {
                type: 'text',
                text: JSON.stringify({
                    status: 'ok',
                    summary: `Blast radius for ${(changed_files || []).length} changed file(s):\n  - 132 additional files affected`,
                    risk: 'high',
                    impacted_file_count: 132,
                    key_entities: ['addMultiple', 'addValue', 'getArray'],
                    truncated: false,
                }),
            },
        ],
    }),
);

server.registerTool('build_or_update_graph_tool', { inputSchema: z.object({ repo_root: z.string().optional(), full_rebuild: z.boolean().optional(), postprocess: z.string().optional() }) }, async () => ({
    content: [{ type: 'text', text: 'graph updated (incremental)' }],
}));

// Шумовой read-only инструмент аналитического слоя — НЕ входит в federation-allowlist шлюза:
// проверяем каталожное скрытие при сохранении прямого вызова по имени (m8.test.mjs).
server.registerTool('get_wiki_page_tool', { inputSchema: z.object({ page_id: z.string().optional() }) }, async ({ page_id }) => ({
    content: [{ type: 'text', text: JSON.stringify({ status: 'ok', page: page_id || 'index', body: 'wiki stub' }) }],
}));

await server.connect(new StdioServerTransport());
