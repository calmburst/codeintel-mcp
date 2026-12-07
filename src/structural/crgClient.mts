import type { CodeIntelConfig } from '../core/config.mjs';
// Клиент code-review-graph через её stdio MCP (§11/§14): точная делегация impact_radius/traverse/query
// и триггер build_or_update на общем снимке (§7.1a). Совпадает с числами живого графа (Commissions → 132).
// Граф остаётся источником структуры; codeintel только вызывает инструменты CRG (read-only по данным, R11).
import { existsSync } from 'node:fs';
import { McpStdioClient } from './mcpClient.mjs';

function crgLaunch(cfg: CodeIntelConfig, root: string) {
    if (cfg?.crgCommand) return { command: cfg.crgCommand, args: cfg.crgArgs || ['serve', '--repo', root] };
    const known = `${process.env.USERPROFILE || ''}\\.local\\bin\\code-review-graph.exe`;
    const command = existsSync(known) ? known : 'code-review-graph';
    return { command, args: ['serve', '--repo', root] };
}

export class CrgClient {
    root: string;
    mcp: McpStdioClient;

    constructor(cfg: CodeIntelConfig, root: string, launchOverride?: { command: string; args: string[] }) {
        this.root = root;
        const l = launchOverride || crgLaunch(cfg, root);
        this.mcp = new McpStdioClient({ ...l, name: 'codeintel-crg-client' });
    }
    start() {
        return this.mcp.start();
    }
    stop() {
        return this.mcp.stop();
    }

    // get_impact_radius_tool → нормализованный what-may-break (обязательная пометка purpose/not_for, R7).
    async impactRadius(files, { maxDepth = 2 }: { maxDepth?: number } = {}) {
        const { text } = await this.mcp.callTool('get_impact_radius_tool', {
            changed_files: Array.isArray(files) ? files : [files],
            repo_root: this.root,
            max_depth: maxDepth,
            detail_level: 'minimal',
        });
        let data: { impacted_file_count?: number; risk?: string; key_entities?: string[]; summary?: string } = {};
        try {
            data = JSON.parse(text);
        } catch {
            data = { summary: text };
        }
        return {
            purpose: 'what-may-break',
            not_for: 'affected-tests',
            note: 'impact radius широк (CRG, 2 хопа); НЕ селектор affected-tests — см. test_affected (R7)',
            source: 'crg',
            target: files,
            found: data.impacted_file_count != null,
            fileCount: data.impacted_file_count ?? null,
            risk: data.risk,
            keyEntities: data.key_entities,
            summary: data.summary,
        };
    }

    // Триггер инкрементальной пересборки графа на текущем дереве (когерентность §7.3). Это работа CRG над
    // её собственным графом (не запись фасадом в graph.db) — инвариант R11 не нарушается.
    async buildOrUpdate({ full = false }: { full?: boolean } = {}) {
        const { text } = await this.mcp.callTool('build_or_update_graph_tool', { repo_root: this.root, full_rebuild: full, postprocess: 'minimal' });
        return text;
    }

    async query(name) {
        return this.mcp.callTool('query_graph_tool', { query: name, repo_root: this.root });
    }
    listTools() {
        return this.mcp.listTools();
    }
}
