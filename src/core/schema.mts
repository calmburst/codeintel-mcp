// DDL хранилищ. index.db — §8.2; catalog.db — §8.3. Версия схемы — в meta.
export const SCHEMA_VERSION = 10;

export function checkedDimension(value: number): number {
    if (!Number.isSafeInteger(value) || value < 1 || value > 8192) throw new Error('embedDim must be an integer from 1 to 8192');
    return value;
}

export function vectorSchemaSql(dim: number) {
    return `CREATE VIRTUAL TABLE IF NOT EXISTS vec_chunks USING vec0(chunk_id INTEGER PRIMARY KEY, embedding FLOAT[${checkedDimension(dim)}] distance_metric=cosine)`;
}

// Схема per-project index.db (§8.2). vec_chunks параметризована размерностью эмбеддера.
export function indexSchemaSql(embedDim = 768) {
    return `
-- Файлы: единица инкремента, source of truth по дельте
CREATE TABLE IF NOT EXISTS files (
  file_id     INTEGER PRIMARY KEY,
  path        TEXT NOT NULL UNIQUE,
  sha256      TEXT NOT NULL,
  lang        TEXT,
  size_bytes  INTEGER,
  mtime_ms    INTEGER,
  indexed_at  INTEGER
);
CREATE INDEX IF NOT EXISTS idx_files_sha ON files(sha256);
CREATE INDEX IF NOT EXISTS idx_files_path_nocase ON files(path COLLATE NOCASE);

-- AST-чанки: единица эмбеддинга
CREATE TABLE IF NOT EXISTS chunks (
  chunk_id        INTEGER PRIMARY KEY,
  file_id         INTEGER NOT NULL REFERENCES files(file_id) ON DELETE CASCADE,
  kind            TEXT NOT NULL,
  symbol_name     TEXT,
  breadcrumb      TEXT,
  start_line      INTEGER,
  end_line        INTEGER,
  content         TEXT NOT NULL,
  chunk_hash      TEXT NOT NULL,
  embedder_version TEXT,
  parent_chunk_id INTEGER REFERENCES chunks(chunk_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_chunks_file ON chunks(file_id);
CREATE INDEX IF NOT EXISTS idx_chunks_hash ON chunks(chunk_hash);
CREATE INDEX IF NOT EXISTS idx_chunks_embver ON chunks(embedder_version);
CREATE INDEX IF NOT EXISTS idx_chunks_symbol_nocase ON chunks(symbol_name COLLATE NOCASE);

-- Векторы: sqlite-vec virtual table, rowid = chunk_id
${vectorSchemaSql(embedDim)};

-- FTS5: BM25-сторона гибрида. rowid = chunk_id (синхронизируется вручную при upsert/delete чанка).
-- Самостоятельная FTS5 (не external-content) — ради надёжной ручной синхронизации; функциональный
-- контракт §8.2 (BM25 по symbol_name/breadcrumb/content, ключ chunk_id) сохранён.
CREATE VIRTUAL TABLE IF NOT EXISTS fts_chunks USING fts5(
  symbol_name, breadcrumb, content,
  tokenize='unicode61'
);

-- Символы: лёгкий локальный индекс имён
CREATE TABLE IF NOT EXISTS symbols (
  symbol_id   INTEGER PRIMARY KEY,
  file_id     INTEGER NOT NULL REFERENCES files(file_id) ON DELETE CASCADE,
  name        TEXT NOT NULL,
  kind        TEXT,
  start_line  INTEGER,
  end_line    INTEGER
);
CREATE INDEX IF NOT EXISTS idx_symbols_name ON symbols(name);

-- Транзитивное импортное замыкание (affected-резолвер и инвалидация check_cache)
CREATE TABLE IF NOT EXISTS file_deps (
  src_file_id INTEGER NOT NULL REFERENCES files(file_id) ON DELETE CASCADE,
  dst_file_id INTEGER NOT NULL REFERENCES files(file_id) ON DELETE CASCADE,
  PRIMARY KEY (src_file_id, dst_file_id)
);

-- Кеш результатов проверок: основа L0-статуса и инвалидации
CREATE TABLE IF NOT EXISTS check_cache (
  cache_key    TEXT PRIMARY KEY,
  check_type   TEXT NOT NULL,
  target       TEXT NOT NULL,
  status       TEXT NOT NULL,
  diagnostics  TEXT,
  computed_at  INTEGER NOT NULL,
  ttl_ms       INTEGER,
  tool_version TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_check_target ON check_cache(target, check_type);

-- Dynamic coverage: write-path builds it explicitly; read-only agent tools never run DDL.
CREATE TABLE IF NOT EXISTS coverage_matrix (
  test_file    TEXT NOT NULL,
  covered_path TEXT NOT NULL,
  covered_fn   TEXT NOT NULL,
  updated_at   INTEGER,
  PRIMARY KEY (test_file, covered_path, covered_fn)
);
CREATE INDEX IF NOT EXISTS idx_coverage_fn ON coverage_matrix(covered_fn, covered_path);
CREATE INDEX IF NOT EXISTS idx_coverage_path ON coverage_matrix(covered_path, test_file);

-- Метаданные индекса
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
`;
}

// Схема глобального catalog.db (§8.3): только реестр + сводки, без зеркала векторов/чанков.
export const catalogSchemaSql = `
CREATE TABLE IF NOT EXISTS projects (
  project_id    INTEGER PRIMARY KEY,
  name          TEXT NOT NULL UNIQUE,
  root_path     TEXT NOT NULL UNIQUE,
  index_db      TEXT NOT NULL,
  is_git        INTEGER NOT NULL,
  registered_at INTEGER,
  last_seen_at  INTEGER
);

CREATE TABLE IF NOT EXISTS project_summaries (
  project_id  INTEGER PRIMARY KEY REFERENCES projects(project_id) ON DELETE CASCADE,
  summary     TEXT,
  file_count  INTEGER,
  chunk_count INTEGER,
  updated_at  INTEGER
);
`;
