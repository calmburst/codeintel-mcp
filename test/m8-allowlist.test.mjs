// Federation-allowlist (DESIGN-инвариант «единая точка с МАЛЫМ рабочим ядром»): шлюз рекламирует из
// federated downstream'ов только разрешённые инструменты; native-инструменты утилиты не фильтруются.
// Скрытие — каталожное (tools/list); сохранение вызова по имени проверяется интеграционно в m8.test.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const HOME = mkdtempSync(join(tmpdir(), 'ci-home-m8al-'));
process.env.CODEINTEL_HOME = HOME; // изолируем глобальный ~/.codeintel/config.json
const { allowlistFilter, resolveFederationAllow } = await import('../src/gateway/daemon.mjs');

const serenaTools = [
    { name: 'find_symbol' }, { name: 'find_referencing_symbols' }, { name: 'get_symbols_overview' },
    { name: 'read_memory' }, { name: 'list_memories' }, { name: 'check_onboarding_performed' },
    { name: 'get_current_config' }, { name: 'initial_instructions' },
];
const crgTools = [
    { name: 'get_impact_radius_tool' }, { name: 'semantic_search_nodes_tool' }, { name: 'get_review_context_tool' },
    { name: 'get_wiki_page_tool' }, { name: 'list_flows_tool' }, { name: 'get_community_tool' },
    { name: 'list_graph_stats_tool' }, { name: 'traverse_graph_tool' },
];
const utilTools = [{ name: 'search' }, { name: 'find_existing' }, { name: 'context_pack' }];

// Временный root с заданным .codeintel/config.json (для конфиг-ветки резолвера).
function mkRootWithConfig(cfg) {
    const root = mkdtempSync(join(tmpdir(), 'ci-m8al-'));
    mkdirSync(join(root, '.codeintel'), { recursive: true });
    writeFileSync(join(root, '.codeintel', 'config.json'), JSON.stringify(cfg));
    return root;
}
const cleanups = [];

test('builtin-дефолт: serena — только рабочее ядро символики, служебные скрыты', () => {
    const allow = resolveFederationAllow(HOME, ''); // env пуст, конфига нет → builtin-дефолт
    const names = allowlistFilter('serena', serenaTools, allow).map((t) => t.name).sort();
    assert.deepEqual(names, ['find_referencing_symbols', 'find_symbol', 'get_symbols_overview']);
});

test('builtin-дефолт: CRG — impact/семантика/ревью-контекст, wiki/flow/community-аналитика скрыта', () => {
    const allow = resolveFederationAllow(HOME, '');
    const names = allowlistFilter('crg', crgTools, allow).map((t) => t.name).sort();
    assert.deepEqual(names, ['get_impact_radius_tool', 'get_review_context_tool', 'semantic_search_nodes_tool']);
});

test('utility (native) не фильтруется независимо от allowlist', () => {
    const allow = resolveFederationAllow(HOME, '');
    assert.equal(allowlistFilter('utility', utilTools, allow).length, utilTools.length);
});

test('env CODEINTEL_FEDERATION_ALLOW: comma-separated имена заменяют дефолт (с трим-нормализацией)', () => {
    const allow = resolveFederationAllow(HOME, ' find_symbol , get_wiki_page_tool ,');
    assert.deepEqual(allowlistFilter('serena', serenaTools, allow).map((t) => t.name), ['find_symbol']);
    assert.deepEqual(allowlistFilter('crg', crgTools, allow).map((t) => t.name), ['get_wiki_page_tool']);
});

test("env 'all' (любой регистр) → фильтр снят целиком", () => {
    for (const v of ['all', 'ALL', ' All ']) {
        const allow = resolveFederationAllow(HOME, v);
        assert.equal(allow, null);
        assert.equal(allowlistFilter('serena', serenaTools, allow).length, serenaTools.length);
        assert.equal(allowlistFilter('crg', crgTools, allow).length, crgTools.length);
    }
});

test('конфиг federationAllow: массив имён из .codeintel/config.json', () => {
    const root = mkRootWithConfig({ federationAllow: ['find_symbol', 'semantic_search_nodes_tool'] });
    cleanups.push(root);
    const allow = resolveFederationAllow(root, '');
    assert.deepEqual(allowlistFilter('serena', serenaTools, allow).map((t) => t.name), ['find_symbol']);
    assert.deepEqual(allowlistFilter('crg', crgTools, allow).map((t) => t.name), ['semantic_search_nodes_tool']);
});

test("конфиг federationAllow: 'all' → фильтр снят; env имеет приоритет над конфигом", () => {
    const root = mkRootWithConfig({ federationAllow: 'all' });
    cleanups.push(root);
    assert.equal(resolveFederationAllow(root, ''), null, "конфиг 'all' снимает фильтр");
    const allow = resolveFederationAllow(root, 'get_symbols_overview'); // env поверх конфига
    assert.deepEqual(allowlistFilter('serena', serenaTools, allow).map((t) => t.name), ['get_symbols_overview']);
});

test.after(() => {
    rmSync(HOME, { recursive: true, force: true });
    for (const r of cleanups) rmSync(r, { recursive: true, force: true });
});
