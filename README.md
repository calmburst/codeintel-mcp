# codeintel

CodeIntel помогает ИИ-агентам находить код по смыслу, имени символа и связям между файлами. Инструмент хранит индекс и каталог проектов локально, запускает проверки и предоставляет CLI и HTTP-шлюз MCP. Для анализа связей в коде шлюз использует [code-review-graph](https://github.com/tirth8205/code-review-graph), а для навигации по символам — [Serena](https://github.com/oraios/serena).

## TL;DR

CodeIntel индексирует проект на вашей машине. ИИ-агент может найти функцию по смыслу, показать похожие реализации и вернуть файл и строку через MCP. Для новых проектов используется **EmbeddingGemma 2** с векторами размерности 768.

Скажите агенту: **«Настрой CodeIntel для текущего проекта по [инструкции](https://github.com/calmburst/codeintel-mcp/blob/main/docs/setup-agent.md) и проверь семантический поиск»**.

Если CLI уже установлен, из каталога нового проекта выполните:

```sh
codeintel embed_setup --root .
codeintel init --root .
codeintel reindex --root . --no-checks
```

Первая команда скачивает GGUF (310 МБ) и CPU-сборку llama.cpp в пользовательский кеш, проверяет SHA-256 и запускает сервис. Поддерживаются Windows x64/ARM64, Ubuntu x64/ARM64 и macOS на Apple Silicon и Intel. Нужны Node.js 24+, Python 3.10+, `curl` и `tar` (в Windows системный `tar.exe` поддерживает ZIP). После перезагрузки повторите `embed_setup`. Для установки и поиска без модели см. ниже.

## Три артефакта (§7.1a)

1. **Ядро + CLI** — `codeintel` (индексатор, вектор, проверки, каталог).
2. **MCP-сервер утилиты** — `codeintel-mcp` (stdio): «родные» инструменты §14.
3. **Федерирующий шлюз-демон** — `codeintel-gateway` (HTTP, один на машину): объединяет инструменты CodeIntel, Serena и code-review-graph и переиспользует подключения между запросами агентов.

## Установка

Понадобятся Git и Node.js 24 или новее. Выполните команды в каталоге клонированного репозитория. Добавьте каталог глобальных команд npm в `PATH`, чтобы использовать `codeintel` после `npm link`.

```sh
npm ci
npm link
```

Ядро, CLI и MCP написаны на TypeScript 7.0.2. При `npm ci` команда `prepare` собирает исходники `.mts` в ESM-модули и декларации рядом с ними. После изменения исходников выполните `npm run build`, для проверки без генерации файлов — `npm run typecheck`. Для анализа кода индексатор использует совместимый JavaScript API TypeScript 5.9.3 через зависимость `typescript-parser`.

Проверьте установку на исходниках CodeIntel. Команда `init` возвращает фактический путь к базе в поле `indexDb`.

```sh
codeintel init --root . --json
codeintel reindex --root . --no-embed --no-checks --json
codeintel search "hashParts" --root . --explain --json
```

В выдаче должен быть символ `hashParts` из `src/core/hash.mts`. Флаг `--no-embed` позволяет проверить установку без сервера моделей. Для другого проекта замените `.` на путь к его корню. Автономный текстовый корпус можно создать с `init --no-catalog`.

Глобальный каталог — `~/.codeintel/catalog.db`; durable-очередь — `~/.codeintel/coordinator.db`.
Состояние нового проекта находится в `~/.codeintel/projects/<имя-папки>-<хеш-полного-пути>/`: `index.db`, `config.json`, `profile.jsonl`, данные индекса и проектный кеш. `CODEINTEL_HOME` меняет глобальный каталог. Одинаковые имена папок разных проектов не смешивают данные; Windows-варианты регистра и разделителей одного пути используют одно хранилище. Root исходников и cwd команд не меняются.

CodeIntel использует существующий `<project>/.codeintel`, если внешнего индекса ещё нет. При наличии внешнего индекса каталог только с локальными настройками его не перекрывает. Если индексы есть в обоих каталогах, команда сообщает о конфликте. Автоматического переноса и слияния двух хранилищ нет. Старые проекты мигрируют отдельно: остановить всех writers, сохранить и проверить весь каталог (включая SQLite WAL при наличии), перенести в рассчитанный внешний каталог, обновить существующую регистрацию и проверить CLI/MCP после перезапуска старых процессов. Не оставлять inline junction и не маскировать перенос Git ignore-правилами. Для автономных `--no-catalog` roots регистрация не требуется; инициализированный внешний root находится и из вложенных папок.

Init возвращает фактический абсолютный `indexDb`. Журналы L2 и coverage хранятся вне проекта в `$CODEINTEL_HOME/job-logs/`. Поле `logPath` содержит абсолютный путь к журналу. Старые сохранённые результаты могут содержать относительный путь; их содержимое не переписывается.

При первом открытии старого индекса схема v10 переносит существующие векторы в таблицу с косинусным расстоянием. Перенос выполняется в транзакции и требует временного места под копию векторов. Старые версии CodeIntel откажутся открывать обновлённый индекс.

## Команды (основное)

| Команда | Назначение |
|---|---|
| `codeintel init [--no-catalog]` | создать индекс; `--no-catalog` оставляет служебный corpus-root вне общего каталога |
| `codeintel search "<запрос>"` | гибридный поиск vector+BM25 (RRF); деградация на BM25 без эмбеддингов |
| `codeintel find_existing --intent "<задача>"` | pre-write анти-дубль; при неполном vector index не делает ложный отрицательный вывод |
| `codeintel context_pack --symbol X --file f` | qualified definition, callers/callees, tests, neighbors и churn; поддерживает batch/sections/budget |
| `codeintel change_pack --scope uncommitted` | единый read-only пакет изменений: contracts, impact, affected tests, clone hints и health |
| `codeintel doctor [--file f] [--symbol X] [--query q]` | объясняет exclusions, parse/chunk/FTS/vector/version/CRG misses |
| `codeintel affected_plan [--changed a,b]` | план тестов с причинами без запуска L2 |
| `codeintel clone_family --symbol X` | bounded KNN drift-guard после правки copy-family |
| `codeintel duplicates --behavior` | кандидаты в дубли по поведению среди всех функций и методов в индексе |
| `codeintel inconsistencies` | отличающийся участник семейства похожих функций |
| `codeintel churn_hotspots` | batched per-symbol churn с HEAD-keyed cache |
| `codeintel profile [--tool search]` | p50/p95, фазы, объём ответа, cache/degradation |
| `codeintel impact --file <путь>` | what-may-break (CRG); помечено «не для affected-tests» |
| `codeintel symbols <имя>` | определения/references (serena через шлюз; иначе CRG+локальный индекс) |
| `codeintel catalog_scan` / `catalog_search "<q>" [--project X] [--scope all]` | кросс-проектный каталог |
| `codeintel check_status [--target f] [--limit 100]` | L0: bounded сводка кеша с точными total/omitted (<100мс) |
| `codeintel index_status [--no-refresh]` | статус индекса; по умолчанию перед выдачей делает content-hash reconcile |
| `codeintel test_affected` / `test_full` / `build` / `e2e` / `check_run` | L2: тяжёлые, возвращают `jobId` |
| `codeintel job_status [--jobid <id>]` / `job_cancel --jobid <id>` | компактный список или полный статус выбранной задачи с phase/progress и `logPath` на полный L2 stdout/stderr; отмена queued L2-задачи |
| `codeintel coordinator_status` | общая очередь и running jobs по всем проектам |
| `codeintel hook [--quick]` | строки статуса для SessionStart + авто-старт шлюза; `--quick` читает только cached meta без reconcile/vector inventory |

В результате `test_affected` поле `complete` показывает полноту прогона. Серверные тесты запускаются через Node. Если план включает Vitest, результат указывает `web.status: "not-run"` и возвращает список для отдельного запуска.

Для регистрации нескольких проектов передайте каталог с ними командой `codeintel catalog_scan --root /path/to/workspace`. Если в конфигурации задан список `roots`, сканируются его каталоги.

## Поиск семантических дублей

Выполните команду из корня проекта с готовым векторным индексом. Поиск включает короткие функции, методы и тестовый код. Добавьте `--scope production`, чтобы проверить только рабочий код.

```sh
codeintel duplicates --root . --behavior --json
```

В MCP передайте инструменту `duplicates` параметры `{"behavior": true}`. В выдаче есть пары и семейства с путями и строками, оценка сходства и покрытие индекса. Сверьте входы, результаты и побочные эффекты перед объединением реализаций. [Как читать выдачу и менять порог](docs/dry-tools.md#1-duplicates--семантические-дубли-постфактум).

## Эмбеддер (§10.3)

**Рекомендуемый локальный профиль — EmbeddingGemma 2, текстовый GGUF Q8_0, 768 измерений.** Запросы к коду и индексируемые фрагменты получают инструкции своей роли. Одна модель обслуживает обычный поиск и поиск реализации по черновику кода. Команда `embed_setup` скачивает `embeddinggemma-2-Q8_0.gguf` из закреплённой ревизии. Для ручной установки доступны те же веса. Сервис сверяет SHA256 до загрузки весов. [Карточка модели](https://huggingface.co/google/embeddinggemma-2) · [Веса GGUF](https://huggingface.co/ggml-org/embeddinggemma-2-GGUF/tree/6ea3e3a309d12a4779cfda98b8c19800d2d5da71).

### Настройка CPU

Понадобятся Python 3.10+ и `llama-server` с поддержкой архитектуры `gemma-embedding2`. Проверенная версия llama.cpp — b12977. Достаточно стандартной библиотеки Python. Если исполняемые файлы находятся вне `PATH`, задайте их пути в `localEmbedding.python` и `localEmbedding.llamaServer`. [Релиз llama.cpp](https://github.com/ggml-org/llama.cpp/releases/tag/b12977).

Общие настройки хранятся в `$CODEINTEL_HOME/config.json`, по умолчанию `~/.codeintel/config.json`. Проект может выбрать модель, путь к весам и параметры GPU. Пути к `python`, `llamaServer`, `worker` и `backendDir` задаются в пользовательском файле. Перечисляйте корни, которым разрешено выбирать свои исполняемые файлы, в пользовательском массиве `trustedProjects`. Для подключения к удалённой Ollama задайте точный URL в пользовательском `ollamaUrl`. Состояние конкретного проекта находится рядом с `indexDb` из вывода `codeintel init --root <project-root> --json`.

```json
{
  "embedder": "local",
  "localEmbedding": {
    "model": "embeddinggemma-2",
    "modelPath": "/path/to/embeddinggemma-2-Q8_0.gguf",
    "device": "cpu"
  }
}
```

Запустите `codeintel embed_serve --root <project-root>` в отдельном терминале. Сервис слушает loopback. Его могут использовать несколько проектов с одинаковым профилем. Для запроса к `/health` используйте `CODEINTEL_EMBEDDING_TOKEN` либо токен из `embedding.token` в пользовательском каталоге состояния. Клиент CodeIntel подставляет его для доверенного адреса. В другом терминале проверьте готовность и наполните **новый** индекс.

```sh
curl -H "Authorization: Bearer $CODEINTEL_EMBEDDING_TOKEN" http://127.0.0.1:11436/health
codeintel reindex --root <project-root> --no-checks --json
codeintel search "find the configuration loader" --root <project-root> --explain --json
```

### Настройка NVIDIA GPU

Для CUDA потребуется дополнительный `codeintel-embedding-worker`. Вариант ниже выделяет вычислениям не более половины SM видеокарты и регулирует время выдачи работы по показаниям NVML. Укажите в `backendDir` каталог библиотек CUDA-сборки llama.cpp. [Сборка и зависимости GPU-воркера](tools/local-embedding/README.md).

```json
{
  "embedder": "local",
  "localEmbedding": {
    "model": "embeddinggemma-2",
    "modelPath": "/path/to/embeddinggemma-2-Q8_0.gguf",
    "device": "cuda",
    "gpuPercent": 50,
    "maxGpuTemperatureC": 77,
    "worker": "/path/to/codeintel-embedding-worker",
    "backendDir": "/path/to/llama-cuda"
  }
}
```

После правки перезапустите `embed_serve`. В `/health` поля `assignedSM` и `totalSM` показывают фактическое выделение, `verifiedLaunches` — проверенные запуски CUDA, `gpuUtilizationPercent` и `temperatureC` — состояние всей карты. На RTX 4060 Laptop значение 50 даёт 12 из 24 SM. На других моделях размер раздела округляется вниз с учётом разрешённого драйвером шага. Слишком маленький раздел приводит к ошибке запуска.

NVML измеряет долю времени, когда на карте исполнялось хотя бы одно ядро. Поток коротких запросов и температурные паузы снижают среднюю загрузку. Из-за окна измерения и сторонних программ общий счётчик может кратко превысить цель при соблюдении аппаратной квоты SM. Сервис начинает ограничивать работу заранее и останавливает свой воркер за 8 °C до `maxGpuTemperatureC`. Потеря телеметрии или неподтверждённое выделение SM также останавливают CUDA-вычисления. После остановки по температуре дайте карте остыть и перезапустите сервис. [CUDA Green Contexts](https://docs.nvidia.com/cuda/cuda-programming-guide/04-special-topics/green-contexts.html) · [Счётчик NVIDIA](https://docs.nvidia.com/deploy/nvidia-smi/index.html#utilization).

| Параметр `localEmbedding` | Значение по умолчанию | Назначение |
|---|---|---|
| `model` | `embeddinggemma-2` | Закреплённый профиль весов, токенизатора, pooling и инструкций. Второй профиль — `qwen3-embedding-0.6b`, GGUF Q8_0 из одноимённой модели Ollama |
| `modelPath` | кеш `embed_setup` для EmbeddingGemma 2 | GGUF выбранного профиля. Относительные пути отсчитываются от `--root` |
| `device` | `cpu` | `cpu` через llama-server или `cuda` через GPU-воркер |
| `gpuPercent` | `50` | От 1 до 100. Верхняя доля SM для воркера и цель обратной связи по общей загрузке |
| `maxGpuTemperatureC` | `77` | Верхняя температурная граница пользователя, от 45 до 90 °C. Применяется в режиме CUDA |
| `url` | `http://127.0.0.1:11436` | HTTP-адрес этого сервиса в loopback с явным портом |
| `threads` | до 6 | Число вычислительных потоков CPU |
| `contextTokens` | `4096` | Максимум токенов на один вход, включая инструкцию модели |

### Существующие индексы

Новые проекты используют `embedder: "local"` и EmbeddingGemma 2 (768 измерений). Старые индексы с профилем Ollama продолжают использовать `embedder: "nomic"` и свою модель, в том числе `qwen3-embedding:0.6b` (1024 измерения). Для поиска без модели доступен FTS5/BM25, для автономных тестов — `embedder: "hash"`.

CPU и CUDA одного локального профиля используют общее пространство векторов. Смена устройства, процента GPU или температуры требует перезапуска сервиса. При смене модели или контекстного окна нужна пересборка векторов. Сохраните копию старого индекса при остановленных процессах записи, проверьте `ready: true` у нового сервиса и выполните `codeintel embed_rebuild --root <project-root> --json`. Команда заменяет векторную таблицу. Затем проверьте `currentEmbeddings`, `pendingEmbeddings` и `mode` командой `codeintel index_status --root <project-root> --json`.

Версия 0.2 индексирует все поддерживаемые исходники независимо от размера и длины строк: TS/JS/Python структурно, а распространённые текстовые исходники, стили, шаблоны, документы, конфиги и данные — generic-чанками. Поддерживаются `.mts/.cts`, CSS/Eta/Markdown/JSON/YAML/shell/TSV и важные extensionless-файлы (`Dockerfile`, `Makefile`, `.gitignore`, env-шаблоны); бинарные форматы не допускаются. Исключения определяются только путями (корневые и вложенные `.gitignore`, case-insensitive blacklist, `exclude`/`include`). Крупные declarations получают перекрывающиеся vector-only окна, которые связаны с parent и в выдаче схлопываются обратно в целую функцию. Generic one-line/minified content режется bounded character-окнами, а full reconcile и embedding materialize только один файл/батч за раз. Все semantic consumers фильтруют только активную `embedder_version`; при lazy rebuild возвращают `hybrid-partial`/`semantic-partial`, coverage и консервативный verdict.

## Инварианты

- Трёхуровневая модель L0/L1/L2: агент **никогда** не запускает L2 автоматически (L2 → `jobId`, фон).
- Единый SQLite per-project + глобальный `catalog.db`; кросс-проект через чтение per-project БД без зеркала.
- Нормализация CRLF→LF перед SHA-256 (Windows-checkout не даёт ложных дельт).
- Собственный вектор независим; вектор CRG не трогаем (остаётся дремлющим).
- serena/CRG/гейты-хуки не ломаются — фасад их оборачивает (read-only артефакты + вызов инструментов).
- Все L2-задачи проходят через глобальный SQLite coordinator: максимум два worker-а, один writer на root,
  один общий test-slot; одинаковые запросы coalesce-ятся, выполнение защищено lease/fencing token.
- Background-эмбеддинг сериализован глобальным `ollama-background` lease. Прямые `reindex`/watch
  используют тот же per-root writer lane, поэтому несколько агентов не пишут один `index.db` одновременно.
- FTS/vector virtual tables очищаются в той же reconcile-транзакции; full reindex восстанавливает missing FTS,
  а `embedPending` — missing vectors. `index_status` отдельно показывает current/pending/orphan/missing coverage
  и проверяет, что каждая значимая function/method/class/type/interface имеет собственный semantic chunk.
- Версия chunker-а хранится вместе с индексом. При несовпадении формата первая попытка reconcile автоматически
  становится полной; при частичном сбое следующие проходы берут только durable dirty-ledger. Версия обновляется
  после чистого завершения ledger, поэтому старый layout не выдаётся как свежий и один unreadable-файл не
  запускает полный проход при каждом старте.

## Почему без Redis/NATS

CodeIntel работает на одной Windows-машине, а SQLite уже является локальной durable-зависимостью. Поэтому
`coordinator.db` выполняет роль очереди: атомарный enqueue, приоритеты, дедупликация, leases, recovery и
короткоживущий singleton drain-worker. Внешний broker нужен только при переходе к нескольким хостам;
для обмена сообщениями между агентами эта очередь не предназначена.

## Один MCP gateway для всех проектов

Сервер и шлюз используют MCP TypeScript SDK v2. HTTP-шлюз поддерживает [ревизию протокола 2026-07-28](https://modelcontextprotocol.io/specification/2026-07-28) и клиентов версии 2025-11-25.

При нестандартной установке pnpm на Windows оператор может указать абсолютный путь к JS-точке входа через `CODEINTEL_PNPM_JS`. Файл должен находиться вне проверяемого проекта. Для стартовой переиндексации supervisor использует PowerShell 7.

Модель Ollama для обычных проектов задаётся пользовательским `ollamaModel`. Проекту с собственным именем модели нужен явный допуск через `trustedProjects`. Встроенные локальные профили CPU/CUDA выбираются проектом как прежде.

Запустите `codeintel-gateway` из каталога проекта и проверьте `GET http://127.0.0.1:7077/live`. Шлюз слушает loopback. Укажите свободный порт через `CODEINTEL_GATEWAY_PORT`, если порт 7077 занят.

Для нескольких экземпляров указывайте порт явно, например `codeintel-gateway status --port 7077` и `codeintel-gateway stop --port 7077`. Данные каждого экземпляра хранятся в `$CODEINTEL_HOME/gateway-<порт>.json`. Команды управления проверяют подлинность экземпляра перед действием. Статус `legacy-unverified` означает, что на порте может работать прежний шлюз с файлом `gateway.json`. Остановите его через запустивший его процесс или службу, затем запустите новую версию.

Для `/mcp` и `/health` требуется Bearer-токен. Шлюз читает `CODEINTEL_GATEWAY_TOKEN` или создаёт `gateway.token` в пользовательском каталоге состояния. Для общего шлюза перечислите дополнительные разрешённые корни в массиве `gatewayRoots` пользовательского `config.json`. Корень запуска разрешён по умолчанию. Операции по всему рабочему пространству требуют пользовательской настройки `gatewayAllowGlobal: true`.

Для ограниченного клиента в пользовательском `config.json` можно задать `gatewayClients`, например `[{"id":"reader","roots":["D:/dev/example"],"tools":["search","symbols"]}]`. Все эти каталоги должны быть разрешены оператором. Первый каталог служит корнем по умолчанию. Задайте отдельный случайный токен в `CODEINTEL_CLIENT_READER_TOKEN` или файле `client_reader.token` рядом с `gateway.token`. Клиент передаёт его в Bearer. Разрешение действует на физический каталог и перечисленные инструменты; операторский `/health` и поиск по всему каталогу требуют операторских полномочий. При замене самого каталога перезапустите шлюз для новой регистрации.

Шлюз запускает федерацию проекта при первом авторизованном MCP-запросе. До этого `/health` может показывать ноль активных федераций. Для запуска только CodeIntel задайте `CODEINTEL_NO_SERENA=1` и `CODEINTEL_NO_CRG=1`.

Для новых заданий MCP и watcher координатор записывает физическую идентичность каталога в отдельную таблицу SQLite. Воркер сверяет её перед загрузкой настроек. Старая ожидающая заявка этих типов без привязки завершается с ошибкой при исполнении; её можно отправить заново. История и результаты остаются доступны по исходным `jobId`. При коллизии retry используется внутренний ключ задания, поэтому индекс дедупликации существующей базы сохраняется.

Для Codex добавьте запись ниже в локальный `.codex/config.toml`. Для Claude Code скопируйте [пример JSON](hooks/mcp-gateway.sample.json) в локальный `.mcp.json`. Подставьте токен и абсолютный путь к проекту. Git игнорирует оба локальных файла.

```toml
[mcp_servers.codeintel]
url = "http://127.0.0.1:7077/mcp"
startup_timeout_sec = 180
tool_timeout_sec = 180
http_headers = { "Authorization" = "Bearer <local-token>", "X-Codeintel-Root" = "/path/to/project" }
```

Supervisor проверяет `GET /live`. Для расширенной диагностики федераций используйте `GET /health` с тем же токеном. Явный `root` в аргументах инструмента имеет приоритет над заголовком и проходит ту же проверку разрешённых корней.

## Хуки SessionStart

`hooks/codeintel-session.ps1` — самостоятельный хук (Claude+Codex), эмитит `additionalContext`. Для startup hot path используйте `codeintel hook --quick --no-gateway`: он не сканирует дерево и не считает vector inventory. Supervisor может выполнять фоновый cross-project reconcile при старте. После значимых правок агент при необходимости явно запускает scoped `codeintel reindex --root <project-root> --no-checks --json`; Git hooks переиндексацию не запускают. Авто-старт шлюза — opt-in через `CODEINTEL_GATEWAY_AUTOSTART=1`. Единое MCP-подключение к шлюзу — образец `hooks/mcp-gateway.sample.json`.

`scripts/install-codeintel-task.ps1` ставит Windows Scheduled Task на logon: supervisor поднимает gateway/Ollama и запускает cross-project reindex. Для удаления obsolete managed-блоков со старых установок один раз выполните `scripts/remove-codeintel-post-commit.ps1`; скрипт сохраняет стороннее содержимое hooks и очищает Git template, runner и failure-маркеры CodeIntel.

## Тесты

Для полного набора тестов нужны Git, Node.js 24+ и PowerShell 7 (`pwsh` в `PATH`).

```sh
npm test
npm run bench:golden -- . bench/golden-codeintel.json
```

После индексации пример золотой выборки проверяет ранги ожидаемых символов и задержку запросов. Для другого проекта передайте его корень и свой JSON с запросами.

Подробный агентский контракт и рекомендуемый цикл работы: [docs/agent-tools-v2.md](docs/agent-tools-v2.md).

## Лицензия

[MIT](LICENSE)
