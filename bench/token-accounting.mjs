// Пересчёт токенов §18.4 (вход+выход) по сохранённым транскриптам канонического прогона — БЕЗ повторного прогона.
// budget.spent() давал только output; здесь считаем полный вход (input+cache_creation+cache_read) + output по плечам.
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [DIR, output] = process.argv.slice(2);
if (!DIR) throw new Error('Usage: node bench/token-accounting.mjs <transcripts-dir> [output.json]');
const files = readdirSync(DIR).filter((f) => /^agent-.*\.jsonl$/.test(f));

function armOf(firstUserContent) {
    const c = (firstUserContent || '').trimStart();
    const m = c.match(/^Плечо ([ABC])\b/);
    if (m) return m[1];
    if (/адъюдикатор/.test(c)) return 'ADJ';
    return 'OTHER';
}

const agg = {};
for (const f of files) {
    const lines = readFileSync(join(DIR, f), 'utf8').split('\n').filter(Boolean);
    let arm = 'OTHER';
    let inNew = 0, inCacheRead = 0, out = 0;
    let foundArm = false;
    for (const l of lines) {
        let j;
        try {
            j = JSON.parse(l);
        } catch {
            continue;
        }
        if (!foundArm && j.type === 'user' && j.message?.content) {
            const content = typeof j.message.content === 'string' ? j.message.content : (j.message.content?.[0]?.text || '');
            arm = armOf(content);
            foundArm = true;
        }
        const u = j.message?.usage || j.usage;
        if (u) {
            inNew += (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0);
            inCacheRead += u.cache_read_input_tokens || 0;
            out += u.output_tokens || 0;
        }
    }
    if (!agg[arm]) agg[arm] = { inNew: 0, inCacheRead: 0, out: 0, agents: 0 };
    agg[arm].inNew += inNew;
    agg[arm].inCacheRead += inCacheRead;
    agg[arm].out += out;
    agg[arm].agents++;
}

// Метрики на «свежий» вход (input+cache_creation; без дешёвых cache-read) + полный вход.
function pack(a) {
    return {
        agents: a.agents,
        input_new: a.inNew,
        cache_read: a.inCacheRead,
        output: a.out,
        total_new_plus_out: a.inNew + a.out, // ключевая §18.4-метрика: реально обработанный новый контекст + выход
        total_all: a.inNew + a.inCacheRead + a.out,
    };
}
const out = {};
for (const k of Object.keys(agg)) out[k] = pack(agg[k]);

const A = out.A, B = out.B, C = out.C;
const pct = (c, a) => +((1 - c / a) * 100).toFixed(1);
const verdict = {
    'C vs A: total(new+out)': { C: C.total_new_plus_out, A: A.total_new_plus_out, savings_pct: pct(C.total_new_plus_out, A.total_new_plus_out), threshold_minus40: C.total_new_plus_out <= A.total_new_plus_out * 0.6 },
    'C vs A: input_new only': { C: C.input_new, A: A.input_new, savings_pct: pct(C.input_new, A.input_new), threshold_minus40: C.input_new <= A.input_new * 0.6 },
    'C vs A: output only': { C: C.output, A: A.output, savings_pct: pct(C.output, A.output) },
    'C vs B: total(new+out)': { C: C.total_new_plus_out, B: B.total_new_plus_out, ratio: +(C.total_new_plus_out / B.total_new_plus_out).toFixed(3), threshold_le_1_05: C.total_new_plus_out <= B.total_new_plus_out * 1.05 },
};
const result = { dir: DIR, per_arm: out, token_verdict_18_7: verdict };
writeFileSync(output || join(DIR, 'token-accounting.json'), JSON.stringify(result, null, 2));
console.log(JSON.stringify(result, null, 2));
