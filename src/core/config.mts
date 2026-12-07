import { checkedDimension } from './schema.mjs';
// Слой конфигурации: дефолты ← глобальный config.json ← config.json состояния проекта.
import { existsSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { isAbsolute } from 'node:path';
import { canonicalProjectRoot, findProjectRoot, globalConfigPath, indexDbPath, projectConfigPath, readOrdinaryFile } from './paths.mjs';
import { managedAssets } from '../embed/assets.mjs';
import { log } from './log.mjs';
import { localDefaults, localProfile } from '../embed/local.mjs';

// Зафиксированные дефолты §4.2/§16.2 M0.
export const DEFAULTS = {
    roots: null, // без явного списка catalog_scan использует переданный root
    embedder: 'local',
    embedderVersion: localProfile(localDefaults).space,
    embedDim: 768,
    ollamaUrl: 'http://127.0.0.1:11434',
    ollamaModel: 'qwen3-embedding:0.6b',
    localEmbedding: localDefaults,
    // Суб-чанковое окно: для тел > minChars эмбеддим доп. перекрывающиеся окна (kind='window', только в vec,
    // НЕ в fts/symbols) — ловит дубли-фрагменты ВНУТРИ крупных функций и поднимает recall на больших телах.
    subChunk: {
        minChars: 1200,
        windowLines: 24,
        strideLines: 14,
        windowChars: 4800,
        strideChars: 3000,
        // Pathological nesting otherwise produces windows for every ancestor body (O(depth^2)).
        // The cap is deliberately high for normal projects and bounds both index size and reconcile work.
        maxWindowsPerFile: 2048,
    },
    idleWatermarkMs: 3000, // idle-watermark §9.2
    checkTtlMs: 24 * 60 * 60 * 1000, // TTL проверок ~24ч (§8.4, Q5); индекс без TTL
    affectedDegradeThreshold: 20, // blast radius >20 файлов → полный сьют (§13.4)
    // Размер и форма содержимого не являются причинами исключения: крупные и однострочные
    // исходники индексируются. Generated/cache/log/temp-шум отсекается только по путям.
    // Каталоги, не индексируемые никогда (помимо .gitignore). Включает Python-кэши/venv —
    // защита для проектов с неполным .gitignore (иначе .venv/site-packages раздувают индекс).
    blacklist: [
        'node_modules',
        '.next',
        '.nx',
        '.turbopack',
        '.turbo',
        '.vite',
        '.parcel-cache',
        '.nuxt',
        '.svelte-kit',
        '.angular',
        '.vercel',
        '.cache',
        '.pnpm-store',
        '.yarn',
        '.npm',
        '.gradle',
        '.expo',
        '.serverless',
        '.webpack',
        '.rollup.cache',
        'dist',
        'build',
        'out',
        'coverage',
        'logs',
        'debug_logs',
        '.logs',
        'tmp',
        'temp',
        'target',
        '.git',
        '.code-review-graph',
        '.serena',
        '.codeintel',
        '__pycache__',
        '.venv',
        '.venv-wsl',
        'venv',
        'venv-wsl',
        'site-packages',
        '__pypackages__',
        '.pytest_cache',
        '.mypy_cache',
        '.tox',
        '.eggs',
    ],
    // DRY-слой: правила игнора намеренных дублей (regex-строки; пара подавляется, если оба конца матчат
    // одно правило). Также читается из dup-ignore.json состояния проекта.
    dupIgnore: [],
    // Явные включения не-git файлов (поверх .gitignore) и исключения (поверх включений), §9.3.
    include: [],
    exclude: [],
    // Расширение → язык. TS/Python получают структурный разбор, остальные текстовые
    // исходники, шаблоны, конфиги и данные — generic-чанки (BM25 + embeddings). Бинарные
    // форматы намеренно не перечислены. Проект может расширить карту без замены defaults.
    languages: {
        '.ts': 'ts',
        '.tsx': 'tsx',
        '.mts': 'mts',
        '.cts': 'cts',
        '.js': 'js',
        '.jsx': 'jsx',
        '.mjs': 'mjs',
        '.cjs': 'cjs',
        '.py': 'py',
        '.pyi': 'py',
        '.css': 'css',
        '.scss': 'scss',
        '.sass': 'sass',
        '.less': 'less',
        '.html': 'html',
        '.htm': 'html',
        '.eta': 'eta',
        '.ejs': 'ejs',
        '.hbs': 'hbs',
        '.mustache': 'mustache',
        '.md': 'markdown',
        '.mdx': 'mdx',
        '.json': 'json',
        '.jsonc': 'jsonc',
        '.yaml': 'yaml',
        '.yml': 'yaml',
        '.toml': 'toml',
        '.ini': 'ini',
        '.cfg': 'config',
        '.conf': 'config',
        '.xml': 'xml',
        '.svg': 'svg',
        '.sql': 'sql',
        '.graphql': 'graphql',
        '.gql': 'graphql',
        '.sh': 'shell',
        '.bash': 'shell',
        '.zsh': 'shell',
        '.ps1': 'powershell',
        '.psm1': 'powershell',
        '.bat': 'batch',
        '.cmd': 'batch',
        '.go': 'go',
        '.rs': 'rust',
        '.java': 'java',
        '.kt': 'kotlin',
        '.kts': 'kotlin',
        '.c': 'c',
        '.h': 'c',
        '.cc': 'cpp',
        '.cpp': 'cpp',
        '.cxx': 'cpp',
        '.hpp': 'cpp',
        '.cs': 'csharp',
        '.php': 'php',
        '.rb': 'ruby',
        '.swift': 'swift',
        '.dart': 'dart',
        '.vue': 'vue',
        '.svelte': 'svelte',
        '.astro': 'astro',
        '.txt': 'text',
        '.csv': 'csv',
        '.tsv': 'tsv',
    },
    // Важные текстовые файлы без обычного расширения. Секретные runtime-файлы
    // (`.env`, credentials) намеренно не включены; индексируются только шаблоны env.
    filenames: {
        dockerfile: 'dockerfile',
        makefile: 'makefile',
        procfile: 'procfile',
        justfile: 'justfile',
        jenkinsfile: 'jenkinsfile',
        gemfile: 'ruby',
        rakefile: 'ruby',
        '.gitignore': 'gitignore',
        '.gitattributes': 'gitattributes',
        '.dockerignore': 'dockerignore',
        '.editorconfig': 'editorconfig',
        '.env.example': 'dotenv',
        '.env.sample': 'dotenv',
        '.env.template': 'dotenv',
    },
};

function readJsonIfExists(path: string, projectFile = false) {
    if (!existsSync(path)) return null;
    const text = projectFile ? readOrdinaryFile(path) : readFileSync(path, 'utf8');
    try {
        return JSON.parse(text);
    } catch (e) {
        log.warn('config: не удалось прочитать', path, e.message);
        return null;
    }
}

// Глубокое слияние плоских/одноуровневых объектов конфигурации.
function merge(base, over) {
    if (!over) return base;
    const out = { ...base };
    for (const [k, v] of Object.entries(over)) {
        if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
        if (v && typeof v === 'object' && !Array.isArray(v) && typeof out[k] === 'object' && !Array.isArray(out[k])) {
            out[k] = { ...out[k], ...v };
        } else {
            out[k] = v;
        }
    }
    return out;
}

export function loadUserConfig() {
    return readJsonIfExists(globalConfigPath()) || {};
}

const EXECUTABLE_FIELDS = ['python', 'llamaServer', 'worker', 'backendDir'];

function safeOllamaEndpoint(url) {
    try {
        const parsed = new URL(url);
        return ['http:', 'https:'].includes(parsed.protocol) && !parsed.username && !parsed.password
            && !/[?#]/.test(parsed.href) ? parsed.href.replace(/\/+$/, '') : null;
    } catch { return null; }
}

export type CodeIntelConfig = Omit<typeof DEFAULTS, 'roots' | 'languages' | 'filenames' | 'exclude' | 'include' | 'dupIgnore'> & {
    root: string;
    roots: string[];
    languages: Record<string, string>;
    filenames: Record<string, string>;
    exclude: string[];
    include: string[];
    dupIgnore: string[];
    runtimeTrust: { trustedProject: boolean; localUrl: string };
    embedCharCap?: number;
    embeddingBudgetMs?: number;
    serenaCommand?: string;
    serenaArgs?: string[];
    crgCommand?: string;
    crgArgs?: string[];
    federationAllow?: 'all' | string[];
};

export function loadConfig(root = findProjectRoot()): CodeIntelConfig {
    const global = loadUserConfig();
    const project = readJsonIfExists(projectConfigPath(root), true) || {};
    const explicit = project.embedder ?? global.embedder;
    let stored, storedDim;
    if (!explicit || (explicit === 'hash' && !global.embedDim && !project.embedDim)) {
        const path = indexDbPath(root);
        if (existsSync(path)) {
            const db = new DatabaseSync(path, { readOnly: true });
            try {
                stored = 'nomic'; // Pre-Gemma indexes with no recorded provider.
                if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name='meta' AND type='table'").get()) {
                    const meta = db.prepare('SELECT value FROM meta WHERE key=?');
                    const name = meta.get('initial_embedder')?.value;
                    if (typeof name === 'string' && ['local', 'hash', 'nomic'].includes(name)) stored = name;
                    storedDim = Number(meta.get('embed_dim')?.value);
                }
            } finally { db.close(); }
        }
    }
    const legacyOptions = [global, project].some(settings => settings.ollamaModel || settings.ollamaUrl || settings.embedderVersion || settings.embedDim);
    const provider = explicit ?? stored ?? (legacyOptions ? 'nomic' : 'local');
    const defaults = provider !== 'local'
        ? { ...DEFAULTS, embedder: 'nomic', embedDim: 1024, embedderVersion: 'qwen3-embedding-0.6b:1024' } : DEFAULTS;
    const trusted = merge(defaults, global);
    if (!explicit) trusted.embedder = provider;
    if ((!explicit || provider === 'hash') && storedDim > 0 && !global.embedDim && !project.embedDim) trusted.embedDim = storedDim;
    const key = canonicalProjectRoot(root).rootKey;
    const trustedProject = Array.isArray(global.trustedProjects)
        && global.trustedProjects.some(path => typeof path === 'string' && isAbsolute(path) && canonicalProjectRoot(path).rootKey === key);
    const projectSettings = trustedProject ? project : Object.fromEntries(Object.entries(project).filter(([field]) =>
        Object.hasOwn(DEFAULTS, field) || ['embedCharCap', 'embeddingBudgetMs', 'federationAllow'].includes(field)));
    if (!trustedProject && (projectSettings.embedder ?? trusted.embedder) === 'nomic'
        && projectSettings.ollamaModel !== undefined && projectSettings.ollamaModel !== trusted.ollamaModel) {
        throw new Error('Для другой модели Ollama задайте ollamaModel или trustedProjects в пользовательском config.json.');
    }
    const cfg = { ...merge(trusted, projectSettings), root };
    if (!trustedProject) {
        for (const field of ['serenaCommand', 'serenaArgs', 'crgCommand', 'crgArgs']) cfg[field] = trusted[field];
        if (cfg.localEmbedding && typeof cfg.localEmbedding === 'object' && !Array.isArray(cfg.localEmbedding)) {
            cfg.localEmbedding = { ...cfg.localEmbedding };
            for (const field of EXECUTABLE_FIELDS) cfg.localEmbedding[field] = trusted.localEmbedding?.[field] ?? localDefaults[field];
            cfg.localEmbedding.url = trusted.localEmbedding?.url ?? localDefaults.url;
        }
    }
    const userEndpoint = safeOllamaEndpoint(trusted.ollamaUrl);
    const endpoint = safeOllamaEndpoint(cfg.ollamaUrl);
    const localOllama = endpoint && ['127.0.0.1', '[::1]', 'localhost'].includes(new URL(endpoint).hostname);
    cfg.ollamaUrl = (trustedProject && localOllama) || (endpoint && endpoint === userEndpoint) ? endpoint : userEndpoint ?? DEFAULTS.ollamaUrl;
    cfg.runtimeTrust = { trustedProject, localUrl: trusted.localEmbedding?.url ?? localDefaults.url };
    cfg.roots = trusted.roots ?? [root];
    if (cfg.embedder === 'local') {
        const assets = managedAssets();
        cfg.localEmbedding = { ...cfg.localEmbedding };
        if (cfg.localEmbedding.model === 'embeddinggemma-2' && !cfg.localEmbedding.modelPath) cfg.localEmbedding.modelPath = assets.model;
        const profile = localProfile(cfg.localEmbedding);
        cfg.embedDim = profile.dim;
        cfg.embedderVersion = profile.space;
    }
    checkedDimension(cfg.embedDim);
    return cfg;
}
