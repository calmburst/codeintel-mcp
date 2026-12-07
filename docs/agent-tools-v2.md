# Agent tools v2

CodeIntel 0.2 рассчитан на частые вызовы несколькими агентами. Команды с `-` и `_` взаимозаменяемы в CLI; MCP использует underscore-имена.

## Рекомендуемый цикл

1. `change_pack(scope=uncommitted|staged|range)` — получить changed qualified symbols, public contract changes, impact, affected tests, clone hints и health одним bounded-ответом.
2. Перед новым helper — `find_existing(intent, code?)` плюс обычный `search` для точных строк/терминов.
3. Перед правкой — `context_pack(symbol={name,file,kind,line}, mode=compact, sections=[...], budget_chars=N)`.
4. После copy-family правки — `clone_family`; перед merge — `affected_plan`, затем отдельный L2 job только по решению агента/пользователя.
5. При промахе или partial mode — `doctor`; для ретроспективы производительности — `profile`.

`change_pack` читает before/after прямо из выбранного git snapshot (`working tree`, index или refs), а не подменяет staged/range содержимым с диска. `snapshotConsistency` отдельно показывает, можно ли безопасно использовать index-backed clone hints; при mismatch они фильтруются. Если changed files больше `maxFiles`, `analysis.complete=false`, а `snapshotConsistency`, contracts и affected явно помечаются partial/inconclusive — необработанный хвост нельзя принять за проверенный. Ответ всегда остаётся внутри `budget_chars`, вплоть до компактной summary-формы.

`budget_chars` — жёсткий лимит сериализованного JSON для `change_pack` и `context_pack`; минимальное допустимое значение — 128, меньший лимит возвращает `BAD_ARGS`. Qualified-запрос с `kind`/`line` разрешается строго: несовпадение не откатывается к соседнему одноимённому определению, его body или embedding.

## Retrieval

- BM25 индексирует parent declarations; vector index содержит parents и перекрывающиеся окна больших тел.
- Для длинных однострочных/minified declarations используются character-windows, поэтому embed cap не обрезает семантическое покрытие хвоста файла.
- Window hit поднимает parent, поэтому агент получает целую definition и `matched_window_ids` в `explain`, а не фрагмент без контекста.
- `lang`, `dir`, `files`, `kind/kinds` применяются до top-K в SQL/KNN.
- Exact-symbol branch работает только для identifier-like query и использует NOCASE index. Exact-path сравнение literal: `_` и `%` не являются wildcard.
- Query embeddings имеют LRU, single-flight и короткий availability TTL, поэтому параллельные агенты не штампуют одинаковые Ollama probes.
- Старая модель никогда не смешивается с активной. `hybrid-partial` и `semantic-partial` содержат coverage; отрицательные semantic verdicts при pending embeddings считаются inconclusive.

## Индекс и диагностика

`index_status` показывает `currentEmbeddings`, `pendingEmbeddings`, `embeddingCoverage`, `semanticSymbols/chunkedSemanticSymbols`, `symbolChunkCoverage`, `fts/searchableChunks`, `orphanEmbeddings`, `orphanFts`, `missingFts`, `zeroChunkFiles`, parent coverage окон, версию chunker-а и последние read/parse errors. `coverageOk=true` означает, что все эти инварианты закрыты. Несовпадение chunker format автоматически форсирует full reconcile; новая версия записывается только после чистого прохода.

Schema v9 мигрируется идемпотентно. Legacy windows связываются с parent только при уникальном breadcrumb/containment evidence; неоднозначность остаётся видимой до full reconcile. v5 удаляет window-строки из FTS, v6 сохраняет точный `symbols.end_line`, v7 исправляет неоднозначный legacy backfill одноимённых nested symbols, v8 пересобирает FTS без удвоения исходного документа, v9 валидирует parent links и добавляет coverage schema для действительно read-only запросов. Покрытие считает кратность symbol/chunk-групп, поэтому один чанк не маскирует несколько символов. Wildcard-сопоставление не используется.

Размер/минифицированность сами по себе не исключают файл. TS/JS/Python индексируются структурно; распространённые текстовые типы и важные extensionless-файлы — generic-чанками, бинарные форматы не допускаются. Однострочный generic content режется bounded character-окнами. Forced reconcile не держит raw всех изменённых файлов одновременно, generic chunks записываются лениво, а embedding загружает content только текущего batch. Шум исключается по пути: case-insensitive dependency/build/cache/log/temp blacklist, `.gitignore`, `exclude`; `include` может явно вернуть non-git source, но не может победить blacklist или `exclude`.

Coverage read paths не создают и не мигрируют таблицы. Failed/timeout coverage-run сохраняет last-known-good строки и возвращает bounded stdout/stderr diagnostic вместо частичной подмены матрицы.

## Аналитика

- `duplicates` с `behavior: true` ищет разные реализации одной задачи по всей области индекса. Возвращает пары и непересекающиеся семейства. До 1000 функций сравнивает все пары, затем использует LSH для отбора соседей.
- `inconsistencies`: тот же sparse pool плюс signature/role/structure corroboration; отсутствие guard считается odd-one-out только при уникальном дефиците.
- `clone_family`: свежий disk anchor и bounded sqlite KNN pool.
- `churn_hotspots`: один batched git process, line-range projection и HEAD-keyed cache; rename lineage намеренно не обещается и отражена в output.

`scope=production|test|all` применяется до materialization. Явные пустые `ids/files` означают пустой scope, а не полный индекс.

## Observability и quality gate

`profile` читает bounded `profile.jsonl` выбранного состояния проекта (не более 2 MiB/2000 событий): end-to-end p50/p95, фазы, output bytes, cache hits/misses и degradation. Telemetry best-effort и никогда не ломает рабочую команду. Новые проекты хранят состояние в `CODEINTEL_HOME/projects/<имя>-<хеш-пути>/`, при существующем внешнем индексе каталог только с локальными настройками его не перекрывает. Если индексы есть в обоих каталогах, CodeIntel сообщает о конфликте. Путь к индексу указан в поле `indexDb` команды `init`; порядок выбора и переноса хранилища описан в [README](../README.md#установка).

Durable L2 jobs публикуют fenced `progress` (`reconcile`, `embedding`, `checks`, `done`) в `job_status`; старый worker с протухшим lease не может перезаписать состояние нового. Полный stdout/stderr каждого test/build/e2e/coverage subprocess сохраняется в `$CODEINTEL_HOME/job-logs/<хеш-корня>/` под правами оператора, включая проекты с inline-состоянием. Новый result возвращает bounded diagnostic и абсолютный `logPath`; старые сохранённые relative paths остаются прежними. TAP summary сканируется с фиксированной памятью без загрузки transcript целиком. List-вызов возвращает компактные summaries без многомегабайтных payload/results; полный result доступен только по явному `jobId`.

`check_status` без target также bounded: severity/count считаются по текущей cache-generation, а `items` возвращает приоритетные error/stale/warning строки до `limit` (100 по умолчанию) с точными `returned/omitted/truncated`. `index_status.checks` считает эффективные пары target/check текущей generation; физические текущие и устаревшие строки раскрыты отдельно как `checkCacheEntries` и `obsoleteCheckCacheEntries`.

Golden gate:

```powershell
npm run bench:golden -- . bench/golden-codeintel.json
```

Пример `bench/golden-codeintel.json` проверяет поиск символов в собственном индексе CodeIntel. Для другого репозитория передайте его корень и свою разметку с ожидаемыми символами и файлами. Прогон сохраняет JSON-отчёт и возвращает ошибку, если MRR, Recall, NDCG или p95 выходят за настроенные пороги.
