// Golden-eval реальных агентских запросов: качество retrieval + latency одним воспроизводимым прогоном.
// Usage: node bench/agent-golden.mjs <root> [fixture.json] [output.json]
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { loadConfig } from '../src/core/config.mjs';
import { indexStatus } from '../src/core/index.mjs';
import { search } from '../src/search/hybrid.mjs';

const root = resolve(process.argv[2] || process.cwd());
const fixturePath = process.argv[3] ? resolve(process.argv[3]) : resolve(import.meta.dirname, 'golden-codeintel.json');
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const outputPath = resolve(process.argv[4] || `debug_logs/codeintel-bench/agent-golden-${stamp}.json`);
const fixture = JSON.parse(readFileSync(fixturePath, 'utf8'));
const cfg = loadConfig(root);
const k = Number(fixture.k || 10);

function matches(result, expected) {
    return (!expected.symbol || result.symbol === expected.symbol)
        && (!expected.file || result.file === expected.file)
        && (!expected.kind || result.kind === expected.kind);
}

function percentile(values, p) {
    if (!values.length) return 0;
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1)];
}

function ndcg(relevance) {
    let dcg = 0;
    for (let i = 0; i < relevance.length; i++) if (relevance[i]) dcg += 1 / Math.log2(i + 2);
    const idealCount = relevance.filter(Boolean).length;
    let idcg = 0;
    for (let i = 0; i < idealCount; i++) idcg += 1 / Math.log2(i + 2);
    return idcg ? dcg / idcg : 0;
}

const cases = [];
for (const item of fixture.queries || []) {
    const started = performance.now();
    const response = await search(root, cfg, { query: item.query, k, explain: true });
    const latencyMs = performance.now() - started;
    const relevance = response.results.map((result) => item.relevant.some((expected) => matches(result, expected)));
    const first = relevance.indexOf(true);
    const matchedExpected = item.relevant.filter((expected) => response.results.some((result) => matches(result, expected))).length;
    cases.push({
        id: item.id,
        category: item.category || 'general',
        query: item.query,
        latencyMs: Number(latencyMs.toFixed(2)),
        mode: response.mode,
        firstRelevantRank: first < 0 ? null : first + 1,
        reciprocalRank: first < 0 ? 0 : 1 / (first + 1),
        recall: item.relevant.length ? matchedExpected / item.relevant.length : 0,
        ndcg: ndcg(relevance),
        top: response.results.slice(0, 5).map((result) => ({ symbol: result.symbol, file: result.file, kind: result.kind, score: result.score })),
    });
}

const latencies = cases.map((item) => item.latencyMs);
const mean = (field) => cases.length ? cases.reduce((sum, item) => sum + item[field], 0) / cases.length : 0;
const metrics = {
    queries: cases.length,
    mrrAtK: Number(mean('reciprocalRank').toFixed(4)),
    recallAtK: Number(mean('recall').toFixed(4)),
    ndcgAtK: Number(mean('ndcg').toFixed(4)),
    p50Ms: Number(percentile(latencies, 0.5).toFixed(2)),
    p95Ms: Number(percentile(latencies, 0.95).toFixed(2)),
};
const gates = fixture.gates || {};
const checks = {
    mrrAtK: gates.mrrAtK == null || metrics.mrrAtK >= gates.mrrAtK,
    recallAtK: gates.recallAtK == null || metrics.recallAtK >= gates.recallAtK,
    ndcgAtK: gates.ndcgAtK == null || metrics.ndcgAtK >= gates.ndcgAtK,
    p95Ms: gates.p95Ms == null || metrics.p95Ms <= gates.p95Ms,
};
const report = {
    ok: Object.values(checks).every(Boolean),
    generatedAt: new Date().toISOString(),
    root,
    fixture: fixturePath,
    k,
    index: await indexStatus(root, { refresh: false }),
    model: { provider: cfg.embedder, name: cfg.ollamaModel, version: cfg.embedderVersion, dim: cfg.embedDim },
    gates,
    checks,
    metrics,
    cases,
};
mkdirSync(dirname(outputPath), { recursive: true });
writeFileSync(outputPath, JSON.stringify(report, null, 2) + '\n');
process.stdout.write(JSON.stringify({ ...report, cases: undefined, outputPath }, null, 2) + '\n');
process.exitCode = report.ok ? 0 : 1;
