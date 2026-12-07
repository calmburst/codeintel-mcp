// Read-only федерация (DESIGN-инвариант «фасад оборачивает serena/CRG read-only, не замещает»).
// Шлюз НЕ должен экспонировать агенту мутирующие инструменты serena/CRG; read-инструменты остаются.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readOnlyFilter } from '../src/gateway/daemon.mjs';

const serenaTools = [
    { name: 'find_symbol' }, { name: 'find_referencing_symbols' }, { name: 'get_symbols_overview' },
    { name: 'read_memory' }, { name: 'list_memories' },
    { name: 'rename_symbol' }, { name: 'replace_symbol_body' }, { name: 'insert_after_symbol' },
    { name: 'safe_delete_symbol' }, { name: 'write_memory' }, { name: 'execute_shell_command' },
    { name: 'activate_project' },
];
const crgTools = [
    { name: 'get_impact_radius_tool' }, { name: 'semantic_search_nodes_tool' },
    { name: 'build_or_update_graph_tool' }, { name: 'apply_refactor_tool' }, { name: 'embed_graph_tool' },
];

test('serena: мутирующие и activate_project скрыты, read-инструменты остаются', () => {
    const names = readOnlyFilter('serena', serenaTools).map((t) => t.name);
    for (const keep of ['find_symbol', 'find_referencing_symbols', 'get_symbols_overview', 'read_memory', 'list_memories'])
        assert.ok(names.includes(keep), `read-инструмент ${keep} должен остаться`);
    for (const drop of ['rename_symbol', 'replace_symbol_body', 'insert_after_symbol', 'safe_delete_symbol', 'write_memory', 'execute_shell_command', 'activate_project'])
        assert.ok(!names.includes(drop), `мутирующий ${drop} должен быть скрыт`);
});

test('crg: ребилд/рефактор скрыты, read-инструменты остаются', () => {
    const names = readOnlyFilter('crg', crgTools).map((t) => t.name);
    assert.ok(names.includes('get_impact_radius_tool') && names.includes('semantic_search_nodes_tool'), 'read CRG остаются');
    for (const drop of ['build_or_update_graph_tool', 'apply_refactor_tool', 'embed_graph_tool'])
        assert.ok(!names.includes(drop), `мутирующий CRG ${drop} должен быть скрыт`);
});

test('эскейп CODEINTEL_FEDERATION_ALLOW_WRITE=1 → ничего не фильтруется', () => {
    assert.equal(readOnlyFilter('serena', serenaTools, true).length, serenaTools.length);
    assert.equal(readOnlyFilter('crg', crgTools, true).length, crgTools.length);
});

test('utility и неизвестный источник не фильтруются', () => {
    const util = [{ name: 'search' }, { name: 'test_affected' }, { name: 'build' }];
    assert.equal(readOnlyFilter('utility', util).length, util.length);
    assert.equal(readOnlyFilter('whatever', util).length, util.length);
});
