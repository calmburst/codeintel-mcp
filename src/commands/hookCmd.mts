// Команда SessionStart-интеграции (M9, §15): печатает строки статуса [codeintel] для additionalContext
// и авто-стартует шлюз-демон при отсутствии живого (идемпотентно — singleton по порту).
// Обычный режим сверяет свежесть по content-hash (видит НЕ-git файлы); --quick для
// SessionStart читает только cached meta и оставляет reconcile supervisor/precommit-процессам.
import { spawn } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getMeta, openDb, projectInitialized } from '../core/db.mjs';
import { indexDbPath } from '../core/paths.mjs';
import { indexStatus } from '../core/index.mjs';
import { statusSummary } from '../checks/cache.mjs';
import { readGatewayLock } from '../gateway/daemon.mjs';

const BIN_DIR = join(dirname(dirname(dirname(fileURLToPath(import.meta.url)))), 'bin');

async function gatewayAlive(lock, timeoutMs = 1200) {
    if (!lock?.port) return false;
    try {
        const r = await fetch(`http://127.0.0.1:${lock.port}/live`, { signal: AbortSignal.timeout(timeoutMs) });
        return r.ok;
    } catch {
        return false;
    }
}

function autoStartGateway(root: string) {
    const child = spawn(process.execPath, [join(BIN_DIR, 'codeintel-gateway.mjs')], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
        env: { ...process.env, CODEINTEL_PROJECT: root },
    });
    child.unref();
}

function parseMetaJson(db, key, fallback) {
    try {
        const raw = getMeta(db, key);
        return raw ? JSON.parse(raw) : fallback;
    } catch {
        return fallback;
    }
}

// SessionStart must not turn into an implicit repository scan. This snapshot intentionally
// reads only keyed `meta` rows: no files/chunks aggregates and, crucially, no vec0 inventory.
function readCachedHookStatus(root: string) {
    // Read-only/no-vec avoids schema migrations and loading sqlite-vec on the startup hot path.
    const db = openDb(indexDbPath(root), { readonly: true, vec: false });
    try {
        const lastReconcileMs = Number(getMeta(db, 'last_reconcile_at') || 0) || null;
        const lastStats = parseMetaJson(db, 'last_reindex_stats', null);
        const errors = parseMetaJson(db, 'last_parse_errors', []);
        const dirtyFiles = parseMetaJson(db, 'reconcile_dirty_files', []);
        return {
            lastReconcileMs,
            ageMin: lastReconcileMs ? Math.max(0, Math.round((Date.now() - lastReconcileMs) / 60000)) : null,
            lastStats,
            errors: Array.isArray(errors) ? errors : [],
            dirtyFiles: Array.isArray(dirtyFiles) ? dirtyFiles : [],
            indexedChunkerVersion: Number(getMeta(db, 'chunker_version') || 0) || null,
            pendingChunkerVersion: Number(getMeta(db, 'chunker_upgrade_target') || 0) || null,
        };
    } finally {
        db.close();
    }
}

export function registerHookCommands(define) {
    define('hook', {
        describe: 'SessionStart: статус [codeintel] + авто-старт шлюза; --quick = cached meta без scan/vector inventory',
        run: async ({ root, cfg, opts }) => {
            const lines = [];
            if (!projectInitialized(root)) {
                lines.push('[codeintel] не инициализирован в этом проекте — выполните `codeintel init` (семантический/символьный/структурный поиск + проверки).');
            } else if (opts.quick) {
                const cached = readCachedHookStatus(root);
                const scanned = cached.lastStats?.scanned ?? '?';
                const changed = (cached.lastStats?.added || 0) + (cached.lastStats?.updated || 0) + (cached.lastStats?.removed || 0);
                const chunker = cached.pendingChunkerVersion
                    ? `, upgrade chunker→v${cached.pendingChunkerVersion} pending`
                    : cached.indexedChunkerVersion
                      ? `, chunker=v${cached.indexedChunkerVersion}`
                      : ', chunker=unknown';
                lines.push(`[codeintel] индекс (cached metadata, без scan/vector inventory): последний reconcile ${cached.ageMin ?? '?'}мин назад, scanned=${scanned}, changed=${changed}${chunker}.`);
                if (cached.dirtyFiles.length || cached.errors.length) {
                    lines.push(`[codeintel] отложенный retry: files=${cached.dirtyFiles.length}, index errors=${cached.errors.length}; подробности покажет \`codeintel doctor\`.`);
                }
            } else {
                const st = await indexStatus(root, { refresh: !opts['no-refresh'] });
                const scanned = st.refresh ? `, scanned=${st.refresh.scanned}` : '';
                const pending = st.pendingEmbeddings ? `, pending=${st.pendingEmbeddings}` : '';
                lines.push(`[codeintel] индекс: ${st.files} файлов, ${st.chunks} чанков, embeddings=${st.currentEmbeddings}/${st.chunks}${pending} (${st.mode}), FTS=${st.fts}/${st.searchableChunks}, свежесть ${st.ageMin ?? '?'}мин (content-hash скан — видит не-git файлы${scanned}).`);
                if (st.embeddings === 0) lines.push('[codeintel] семантика фактически в режиме FTS5/BM25; pending embeddings догоняются reindex/embed job, полный `codeintel embed_rebuild` нужен только при смене модели/размерности.');
                else if (st.mode === 'hybrid-partial') lines.push(`[codeintel] векторное покрытие частичное (${st.embeddingCoverage}%): ${st.pendingEmbeddings} чанков ожидают embedding; точные причины покажет \`codeintel doctor\`.`);
                if (st.zeroChunkFiles || st.orphanEmbeddings || st.orphanFts || st.missingFts || st.parseErrors?.length) {
                    lines.push(`[codeintel] индекс требует внимания: zero-chunk files=${st.zeroChunkFiles}, orphan embeddings=${st.orphanEmbeddings}, orphan FTS=${st.orphanFts}, missing FTS=${st.missingFts}, index errors=${st.parseErrors?.length || 0}; запусти \`codeintel doctor\`.`);
                }
                try {
                    const cs = statusSummary(root, cfg, {});
                    if (cs.errors || cs.warnings) lines.push(`[codeintel] проверки L0 из кеша: ${cs.errors} ошибок, ${cs.warnings} предупреждений.`);
                } catch {
                    /* кеш проверок пуст */
                }
                lines.push('[codeintel] инструменты: change_pack, doctor, affected_plan, search, find_existing, context_pack, clone_family, inconsistencies, duplicates, churn_hotspots, symbols/callers/callees/impact, catalog_search, check_status, profile; L2 test/build/e2e/coverage возвращают jobId.');
                lines.push(
                    '[codeintel] ДИРЕКТИВА — вызывай сам: (0) при начале правки/review → change_pack по uncommitted/staged/range; (1) перед новой функцией → find_existing + search; (2) перед правкой существующего qualified symbol → context_pack; (3) после copy-family правки → clone_family; (4) промах/неполный индекс → doctor; (5) план тестов без запуска → affected_plan; (6) рефакторинг → duplicates/inconsistencies/churn_hotspots. Churn применим только к существующему символу и не доказывает безопасность новой функции.',
                );
            }
            // Шлюз-демон: проверка живости + авто-старт (§7.1a/§15).
            if (!opts['no-gateway']) {
                const lock = readGatewayLock();
                const alive = await gatewayAlive(lock);
                if (alive) lines.push(`[codeintel] шлюз-демон жив на :${lock.port} (единая точка федерации утилита+serena+CRG).`);
                else {
                    autoStartGateway(root);
                    lines.push('[codeintel] шлюз-демон не обнаружен — запущен автоматически (federation, тёплое состояние singleton).');
                }
            }
            process.stdout.write(lines.join('\n') + '\n');
            return undefined;
        },
    });
}
