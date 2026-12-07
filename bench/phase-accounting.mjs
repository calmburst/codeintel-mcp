// Пофазный учёт §18.4 (раздельно по фазам и плечам) из сохранённых транскриптов — без повторного прогона.
// Цель: проверить cost-пороги §18.7 на ДИФФЕРЕНЦИРУЮЩЕЙ фазе 2.5 (impact-tracer), где работает codeintel,
// а не на агрегате всего ревью (где арм-независимые фазы collector/analyzer/synth разбавляют эффект).
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [DIR, output] = process.argv.slice(2);
if (!DIR) throw new Error('Usage: node bench/phase-accounting.mjs <transcripts-dir> [output.json]');
const files = readdirSync(DIR).filter((f) => /^agent-.*\.jsonl$/.test(f));

// agentId → calls (из journal result-объектов).
const callsById = {};
for (const l of readFileSync(join(DIR, 'journal.jsonl'), 'utf8').split('\n').filter(Boolean)) {
    let j;
    try {
        j = JSON.parse(l);
    } catch {
        continue;
    }
    if (j.type === 'result' && j.agentId && j.result && typeof j.result === 'object' && j.result.calls) {
        callsById[j.agentId] = j.result.calls;
    }
}

function classify(content) {
    const c = (content || '').trimStart();
    const arm = (c.match(/^Плечо ([ABC])\b/) || [])[1] || (/адъюдикатор/.test(c) ? 'ADJ' : '?');
    let role = 'other';
    if (/Ты — analyzer/.test(c)) role = 'analyzer';
    else if (/Ты — impact-tracer/.test(c)) role = 'impact-tracer';
    else if (/Ты — synthesizer/.test(c)) role = 'synthesizer';
    else if (/Подготовка к code review/.test(c)) role = 'collector';
    else if (/адъюдикатор/.test(c)) role = 'adjudicator';
    return { arm, role };
}

// (arm, role) → {tokens(new+out), calls aggregated, agents}
const agg = {};
for (const f of files) {
    const lines = readFileSync(join(DIR, f), 'utf8').split('\n').filter(Boolean);
    let arm = '?', role = 'other', agentId = null, tok = 0, found = false;
    for (const l of lines) {
        let j;
        try {
            j = JSON.parse(l);
        } catch {
            continue;
        }
        if (!agentId && j.agentId) agentId = j.agentId;
        if (!found && j.type === 'user' && j.message?.content) {
            const content = typeof j.message.content === 'string' ? j.message.content : (j.message.content?.[0]?.text || '');
            ({ arm, role } = classify(content));
            found = true;
        }
        const u = j.message?.usage || j.usage;
        if (u) tok += (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.output_tokens || 0);
    }
    const key = `${arm}:${role}`;
    if (!agg[key]) agg[key] = { tokens: 0, grep_read: 0, serena_crg: 0, codeintel: 0, total_calls: 0, agents: 0 };
    agg[key].tokens += tok;
    agg[key].agents++;
    const c = agentId && callsById[agentId];
    if (c) {
        agg[key].grep_read += c.grep_read || 0;
        agg[key].serena_crg += c.serena_crg || 0;
        agg[key].codeintel += c.codeintel || 0;
        agg[key].total_calls += (c.grep_read || 0) + (c.serena_crg || 0) + (c.codeintel || 0);
    }
}

// Срез по фазе impact-tracer (фаза 2.5 — где codeintel реально применяется).
const tracer = { A: agg['A:impact-tracer'], B: agg['B:impact-tracer'], C: agg['C:impact-tracer'] };
const analyzer = { A: agg['A:analyzer'], B: agg['B:analyzer'], C: agg['C:analyzer'] };
const pct = (c, a) => (a ? +((1 - c / a) * 100).toFixed(1) : null);

function phaseVerdict(slice, label) {
    if (!slice.A || !slice.C) return { label, note: 'нет данных' };
    return {
        label,
        tokens: { A: slice.A.tokens, B: slice.B?.tokens, C: slice.C.tokens, 'C_vs_A_%': pct(slice.C.tokens, slice.A.tokens), 'C<=A*0.60': slice.C.tokens <= slice.A.tokens * 0.6 },
        calls: { A: slice.A.total_calls, B: slice.B?.total_calls, C: slice.C.total_calls, 'C_vs_A_%': pct(slice.C.total_calls, slice.A.total_calls), 'C<=A*0.55': slice.C.total_calls <= slice.A.total_calls * 0.55 },
        codeintel_calls_C: slice.C.codeintel,
    };
}

const result = {
    note: 'Пофазный учёт §18.4. Cost-пороги §18.7 проверены на фазе impact-tracer (2.5) — дифференцирующей; агрегат по всему ревью разбавлен арм-независимыми фазами.',
    by_arm_role: Object.fromEntries(Object.entries(agg).sort()),
    phase_2_5_impact_tracer: phaseVerdict(tracer, 'impact-tracer (фаза 2.5)'),
    phase_analyzer: phaseVerdict(analyzer, 'analyzers'),
};
writeFileSync(output || join(DIR, 'phase-accounting.json'), JSON.stringify(result, null, 2));
console.log(JSON.stringify(result.phase_2_5_impact_tracer, null, 2));
console.log('--- analyzer phase ---');
console.log(JSON.stringify(result.phase_analyzer, null, 2));
