// Федерирующий шлюз-демон (артефакт 3, §7.1a). Единая точка подключения для Codex и Claude:
// MCP-сервер поверх Streamable HTTP (многоклиентность → одно тёплое состояние на двоих) + MCP-клиент
// к утилите/serena/CRG (федерация в один тулсет). Singleton по bind порта; жизненный цикл; деградация на CLI.
//
// Один демон обслуживает несколько репозиториев.
// serena/CRG/утилита по своей природе per-repo, поэтому держим ОТДЕЛЬНУЮ федерацию на каждый АКТИВНЫЙ
// root (ленивый спавн при первом обращении, idle-эвикция неиспользуемых). Root запроса берётся из
// аргумента root в tools/call либо HTTP-заголовка X-Codeintel-Root (его проставляет per-project
// .codex/config.toml/.mcp.json); фолбэк — root, с которым стартовал демон.
import { createServer } from 'node:http';
import { createConnection } from 'node:net';
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { writeFileSync, readFileSync, existsSync, rmSync, mkdirSync, renameSync } from 'node:fs';
import { join, dirname, isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Server, createMcpHandler, specTypeSchemas } from '@modelcontextprotocol/server';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { McpStdioClient } from '../structural/mcpClient.mjs';
import { canonicalProjectRoot, findProjectRoot, globalDir, isDir, readOrdinaryFile } from '../core/paths.mjs';
import { loadConfig, loadUserConfig } from '../core/config.mjs';
import { trustedExecutable } from '../core/executables.mjs';
import { authorizedBearer, serviceToken } from '../core/serviceAuth.mjs';
import { existsSync as exists } from 'node:fs';
import { log } from '../core/log.mjs';
import { coordinatorStatus, kickDrainWorker } from '../checks/jobManager.mjs';

const BIN_DIR = join(dirname(dirname(dirname(fileURLToPath(import.meta.url)))), 'bin');
const lockPath = (port: number) => join(globalDir(), `gateway-${port}.json`);

function gatewayPort(explicit?: number) {
    const port = Number(explicit ?? process.env.CODEINTEL_GATEWAY_PORT ?? loadUserConfig().gatewayPort ?? 7077);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('invalid gateway port');
    return port;
}

// Эвикция простаивающих федераций (мс). Дефолтный root не эвиктится. unref-таймер не держит процесс.
const IDLE_TTL_MS = Number(process.env.CODEINTEL_GATEWAY_IDLE_MS || 30 * 60 * 1000);
const DEGRADED_RETRY_MS = Number(process.env.CODEINTEL_GATEWAY_RETRY_MS || 60 * 1000);

function resolveRoot(root: string) { return canonicalProjectRoot(root).rootPath; }
function rootKey(root: string) { return canonicalProjectRoot(root).rootKey; }

// Read-only федерация (DESIGN-инвариант: «фасад ОБОРАЧИВАЕТ serena/CRG read-only, не замещает»).
// Мутирующие/побочно-эффектные инструменты НЕ экспонируем агенту — символьные правки идут через
// обычный Edit-флоу Claude (ревьюабельно), тяжёлый ребилд индекса шлюз триггерит сам. serena
// активируется на root самим шлюзом (activate_project), поэтому из тулсета он тоже скрыт, иначе агент
// мог бы переактивировать serena и сломать роутинг. Снять фильтр целиком: CODEINTEL_FEDERATION_ALLOW_WRITE=1.
const WRITE_TOOLS = {
    serena: new Set([
        'activate_project', 'remove_project', 'onboarding',                                  // проект/состояние — управляется шлюзом
        'rename_symbol', 'replace_symbol_body', 'insert_after_symbol', 'insert_before_symbol',
        'safe_delete_symbol', 'replace_regex', 'create_text_file',                            // мутация кода/файлов
        'write_memory', 'delete_memory', 'edit_memory', 'rename_memory',                      // мутация памяти serena
        'execute_shell_command', 'restart_language_server',                                   // побочные эффекты/состояние
    ]),
    crg: new Set([
        'build_or_update_graph_tool', 'embed_graph_tool', 'run_postprocess_tool',             // перестройка индекса (тяжёлое; шлюз триггерит сам)
        'apply_refactor_tool', 'refactor_tool', 'generate_wiki_tool',                         // мутация
    ]),
};
const ALLOW_WRITE = process.env.CODEINTEL_FEDERATION_ALLOW_WRITE === '1';

// Отсеять мутирующие инструменты downstream (по умолчанию read-only обёртка). utility не фильтруется.
export function readOnlyFilter(name, tools, allowWrite = ALLOW_WRITE) {
    if (allowWrite) return tools;
    const deny = WRITE_TOOLS[name];
    if (!deny) return tools;
    return tools.filter((t) => !deny.has(t.name));
}

// Federation-allowlist ПОВЕРХ read-only фильтра (DESIGN-инвариант «единая точка с МАЛЫМ рабочим ядром»):
// без него шлюз рекламировал ~53 инструмента — wiki/flow/community-аналитика CRG и служебные serena
// шумели в ToolSearch-каталоге каждой сессии. Federated downstream'ы РЕКЛАМИРУЮТ (tools/list) только
// инструменты из allowlist; native-инструменты утилиты не фильтруются. Скрытие — только из каталога:
// маршрут (tools/call) сохраняется для всего read-only набора, прямой вызов скрытого по имени работает.
// Переопределение: env CODEINTEL_FEDERATION_ALLOW (comma-separated имена; 'all' = без фильтра)
// → поле конфига federationAllow (массив имён | 'all') → builtin-дефолт ниже.
const FEDERATION_ALLOW_DEFAULT = new Set([
    'find_symbol', 'find_referencing_symbols', 'get_symbols_overview',                 // serena: рабочее ядро символики
    'get_impact_radius_tool', 'semantic_search_nodes_tool', 'get_review_context_tool', // CRG: impact/семантика/ревью-контекст
]);

// Разрешённый набор для root: env → конфиг root'а → builtin-дефолт. null = фильтр снят ('all').
export function resolveFederationAllow(root: string, envValue = process.env.CODEINTEL_FEDERATION_ALLOW) {
    const raw = (envValue ?? '').trim();
    if (raw) {
        if (raw.toLowerCase() === 'all') return null;
        return new Set(raw.split(',').map((s) => s.trim()).filter(Boolean));
    }
    const cfgAllow = loadConfig(root).federationAllow;
    if (cfgAllow === 'all') return null;
    if (Array.isArray(cfgAllow)) return new Set(cfgAllow);
    return FEDERATION_ALLOW_DEFAULT;
}

// Отсеять federated-инструменты вне allowlist для каталога. utility (native) не фильтруется.
export function allowlistFilter(name, tools, allow) {
    if (name === 'utility' || allow === null) return tools;
    return tools.filter((t) => allow.has(t.name));
}

function serenaLaunch() {
    const known = `${process.env.USERPROFILE || ''}\\.local\\bin\\serena.exe`;
    return { command: exists(known) ? known : 'serena', args: ['start-mcp-server', '--context', 'claude-code', '--enable-gui-log-window', 'false', '--open-web-dashboard', 'false', '--enable-web-dashboard', 'false'] };
}
function crgLaunch(root: string) {
    const known = `${process.env.USERPROFILE || ''}\\.local\\bin\\code-review-graph.exe`;
    return { command: exists(known) ? known : 'code-review-graph', args: ['serve', '--repo', root] };
}

// Источники федерации по умолчанию для конкретного root: утилита + serena + CRG, все привязаны к root.
function defaultDownstreams(root: string, watch, identity) {
    const env: NodeJS.ProcessEnv = { ...process.env, CODEINTEL_PROJECT: root, CODEINTEL_MANAGED_MCP_ROOT: root, CODEINTEL_MANAGED_MCP_IDENTITY: identity, CODEINTEL_WATCH: watch ? '1' : '' };
    delete env.CODEINTEL_GATEWAY_TOKEN;
    for (const name of Object.keys(env)) if (/^CODEINTEL_CLIENT_.*_TOKEN$/i.test(name)) delete env[name];
    const defs: { name: string; command: string; args: string[]; env?: NodeJS.ProcessEnv }[] = [{ name: 'utility', command: process.execPath, args: [join(BIN_DIR, 'codeintel-mcp.mjs')], env }];
    if (process.env.CODEINTEL_NO_SERENA !== '1') defs.push({ name: 'serena', ...serenaLaunch() });
    if (process.env.CODEINTEL_NO_CRG !== '1') defs.push({ name: 'crg', ...crgLaunch(root) });
    return defs;
}

// Собрать федерацию для одного root: поднять downstream-клиентов ПАРАЛЛЕЛЬНО (минимизируем прогрев
// serena/CRG), затем слить тулсет в порядке defs (utility первый → приоритет при коллизии имён).
// serena дополнительно активируется на root (activate_project) — у каждого root свой инстанс serena,
// поэтому конфликта активного проекта между репозиториями нет. Недоступные источники пропускаются.
async function buildFederation(defs, root: string, previous) {
    const fed = { sources: [], root, downstreams: [], tools: [], route: new Map(), builtAt: Date.now(), lastUsed: Date.now() };
    const allow = resolveFederationAllow(root);
    const previousSources = new Map<string, { up: boolean; d: { name: string }; client: McpStdioClient; connection: McpStdioClient["client"]; tools: any[]; filtered: number }>(previous?.sources.filter(source => source.up).map(source => [source.d.name, source]));
    const results = await Promise.all(defs.map(async (d) => {
        const existing = previousSources.get(d.name);
        if (existing && (d.name !== 'serena' || existing.client.client === existing.connection)) return existing;
        const client = new McpStdioClient({ command: d.command, args: d.args, env: d.env, name: `codeintel-gw-${d.name}` });
        try {
            if (d.name === 'serena' || d.name === 'crg') client.command = trustedExecutable(d.command, { excludedRoot: root });
            const connection = await client.start();
            if (d.name === 'serena') {
                await client.callTool('activate_project', { project: root }, { connection });
            }
            const tools = await client.listToolDefs();
            if (d.name === 'serena' && client.client !== connection) throw new Error('Serena disconnected after activation');
            const callable = readOnlyFilter(d.name, tools).filter(t => d.name !== 'serena'
                || !['activate_project', 'remove_project', 'onboarding'].includes(t.name));
            return { d, client, connection, tools: callable, up: true, filtered: tools.length - callable.length };
        } catch (e) {
            await client.stop().catch(() => {});
            return { d, up: false, error: e.message };
        }
    }));
    fed.sources = results;
    for (const r of results) {
        if (!r.up) {
            fed.downstreams.push({ name: r.d.name, up: false, error: r.error });
            log.warn(`федерация[${root}]: ${r.d.name} недоступен (${r.error}) — деградация, источник пропущен`);
            continue;
        }
        const advertised = new Set(allowlistFilter(r.d.name, r.tools, allow).map((t) => t.name));
        let added = 0, unlisted = 0;
        for (const t of r.tools) {
            if (fed.route.has(t.name)) { log.warn(`федерация[${root}]: коллизия имени '${t.name}' — затенён инструмент источника ${r.d.name} (приоритет у раннего)`); continue; }
            fed.route.set(t.name, { client: r.client, utility: r.d.name === 'utility', connection: r.d.name === 'serena' ? r.connection : undefined });
            if (!advertised.has(t.name)) { unlisted++; continue; } // вне allowlist: вызов по имени работает, в каталоге нет
            fed.tools.push(t);
            added++;
        }
        const note = (r.filtered ? ` (read-only: скрыто ${r.filtered} мутирующих)` : '')
            + (unlisted ? ` (allowlist: ${unlisted} вне каталога, доступны по имени)` : '');
        const connection = r.d.name === 'serena' ? r.connection : r.client.client;
        fed.downstreams.push({ name: r.d.name, client: r.client, connection, up: true, toolCount: added });
        log.info(`федерация[${root}]: ${r.d.name} подключён, инструментов +${added}${note}`);
    }
    return fed;
}

// Низкоуровневый Server, проксирующий tools/list и tools/call к федерации КОНКРЕТНОГО root.
const WORKSPACE_TOOLS = new Set(['catalog_scan', 'coordinator_status']);

function toolPermitted(name, args, globalTools, tools) {
    return (!tools || tools.has(name)) && (globalTools || (!WORKSPACE_TOOLS.has(name)
        && !(name === 'catalog_search' && (args?.project || args?.scope === 'all'))));
}

function deniedTool() {
    return { content: [{ type: 'text', text: 'Инструмент не разрешён настройками шлюза' }], isError: true };
}

function makeFederatedServer(withFederation, globalTools, tools) {
    const server = new Server({ name: 'codeintel-gateway', version: '0.2.0' }, { capabilities: { tools: {} } });
    server.setRequestHandler('tools/list', async () => withFederation(fed => ({
        tools: fed.tools.filter(tool => toolPermitted(tool.name, undefined, globalTools, tools)),
    })));
    server.setRequestHandler('tools/call', async (req) => {
        const { name, arguments: args } = req.params;
        if (!toolPermitted(name, args, globalTools, tools)) return deniedTool();
        return withFederation(fed => {
            const route = fed.route.get(name);
            if (!route) return deniedTool();
            const { root: _root, ...scoped } = args || {};
            return route.client.callToolRaw(name, route.utility ? { ...scoped, root: fed.root } : scoped, route);
        });
    });
    return server;
}

function readBody(req) {
    return new Promise((resolve, reject) => {
        const max = 1024 * 1024;
        const chunks = [];
        let length = 0;
        const timeout = setTimeout(() => fail(408, 'request body timeout'), 5000);
        function fail(status, message) {
            clearTimeout(timeout);
            req.pause();
            reject(Object.assign(new Error(message), { status }));
        }
        req.on('data', chunk => {
            length += chunk.length;
            if (length > max) fail(413, 'request body too large');
            else chunks.push(chunk);
        });
        req.once('close', () => { if (!req.complete) fail(400, 'incomplete request body'); });
        req.once('error', () => fail(400, 'invalid request body'));
        req.once('end', () => {
            clearTimeout(timeout);
            try {
                const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
                if (!validRequest(value, req.headersDistinct)) {
                    throw new Error('expected one MCP request');
                }
                resolve(value);
            } catch { fail(400, 'invalid MCP request body'); }
        });
    });
}

const REQUEST_SCHEMAS = new Map(Object.entries({
    initialize: specTypeSchemas.InitializeRequest,
    'server/discover': specTypeSchemas.DiscoverRequest,
    'tools/list': specTypeSchemas.ListToolsRequest,
    'tools/call': specTypeSchemas.CallToolRequest,
    ping: specTypeSchemas.PingRequest,
    'notifications/initialized': specTypeSchemas.InitializedNotification,
    'notifications/cancelled': specTypeSchemas.CancelledNotification,
}));

function matchesSchema(schema: unknown, value: unknown): boolean {
    return typeof schema === 'object' && schema !== null && 'safeParse' in schema
        && typeof schema.safeParse === 'function' && schema.safeParse(value).success === true;
}

function validRequest(message, headers) {
    if (!matchesSchema(specTypeSchemas.JSONRPCMessage, message) || typeof message.method !== 'string') return false;
    if (Object.hasOwn(message, 'id') === message.method.startsWith('notifications/')) return false;
    if (!matchesSchema(REQUEST_SCHEMAS.get(message.method), message)) return false;
    const method = headers['mcp-method'];
    const name = headers['mcp-name'];
    return (!method || (method.length === 1 && method[0] === message.method))
        && (!name || (name.length === 1 && message.method === 'tools/call' && name[0] === message.params.name));
}

function respondError(res, status, message) {
    if (res.destroyed) return;
    res.writeHead(status, { 'content-type': 'application/json', connection: 'close', 'cache-control': 'no-store' });
    res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message }, id: null }));
}

function writeLock(port: number, root: string, instance: string) {
    const d = globalDir();
    if (!existsSync(d)) mkdirSync(d, { recursive: true });
    const path = lockPath(port);
    const tmp = path + '.' + instance + '.tmp';
    try {
        writeFileSync(tmp, JSON.stringify({ pid: process.pid, port, instance, project: root, roots: [root], startedAt: Date.now() }, null, 2), { flag: 'wx', mode: 0o600 });
        renameSync(tmp, path);
    } finally { rmSync(tmp, { force: true }); }
}

// Discovery data is not proof of liveness or authority to signal the recorded PID.
export function readGatewayLock(selectedPort?: number | string) {
    const port = gatewayPort(selectedPort == null ? undefined : Number(selectedPort));
    try {
        const lock = JSON.parse(readFileSync(lockPath(port), 'utf8'));
        return lock?.port === port && typeof lock.instance === 'string' && lock.instance.length === 36 ? lock : null;
    } catch {
        return null;
    }
}

function controlProof(token: string, port: number, instance: string, action: string, nonce: string) {
    return createHmac('sha256', token).update(JSON.stringify(['codeintel-gateway-v1', port, instance, action, nonce])).digest('hex');
}

function validProof(actual: string | null, expected: string) {
    return typeof actual === 'string' && /^[a-f0-9]{64}$/.test(actual) && timingSafeEqual(Buffer.from(actual), Buffer.from(expected));
}

async function controlRequest(lock, stop: boolean) {
    if (!lock) return false;
    const token = serviceToken('gateway');
    if (!token) return false;
    const nonce = randomUUID();
    const proof = (action: string) => controlProof(token, lock.port, lock.instance, action, nonce);
    try {
        const url = `http://127.0.0.1:${lock.port}`;
        const headers = { 'x-codeintel-nonce': nonce };
        const live = await fetch(url + '/live', { method: 'HEAD', headers, redirect: 'error', signal: AbortSignal.timeout(2000) });
        if (!live.ok || !validProof(live.headers.get('x-codeintel-proof'), proof('live'))) return false;
        if (!stop) return true;
        const response = await fetch(url + '/stop', { method: 'POST', headers: { ...headers, 'x-codeintel-proof': proof('stop') },
            redirect: 'error', signal: AbortSignal.timeout(3000) });
        return response.ok && validProof(response.headers.get('x-codeintel-proof'), proof('stopping'));
    } catch { return false; }
}

export function verifyGatewayLock(lock) { return controlRequest(lock, false); }

// A legacy daemon cannot authenticate a control request. Detect an occupied legacy
// registration so an upgrade reports the situation without sending credentials or signals.
async function hasLegacyListener(port: number) {
    try {
        const old = JSON.parse(readOrdinaryFile(join(globalDir(), 'gateway.json')));
        if (old?.port !== port || !Number.isSafeInteger(old.pid) || old.pid <= 0) return false;
    } catch { return false; }
    return new Promise<boolean>(resolve => {
        const socket = createConnection({ host: '127.0.0.1', port });
        const finish = (connected: boolean) => { socket.destroy(); resolve(connected); };
        socket.once('connect', () => finish(true));
        socket.once('error', () => finish(false));
        socket.setTimeout(1500, () => finish(false));
    });
}

const LEGACY_GATEWAY_MESSAGE = 'Порт из прежнего gateway.json занят. Остановите прежний шлюз через его терминал или supervisor и запустите новую версию.';

export async function gatewayStatus(port = gatewayPort()) {
    const lock = readGatewayLock(port);
    if (await verifyGatewayLock(lock)) return { running: true, lock };
    if (await hasLegacyListener(port)) return { running: null, lock: null, status: 'legacy-unverified', port, message: LEGACY_GATEWAY_MESSAGE };
    return { running: false, lock: null };
}

// Запуск демона. argv: [] (start) | ['status'] | ['stop']. opts (для тестов/программно):
// { root, port, downstreams: [{name,command,args,env}], watch }.
// opts.downstreams задаёт федерацию ДЕФОЛТНОГО root (используется тестами и обратной совместимостью).
export async function startGateway(argv: string[] = [], opts: Record<string, any> = {}) {
    let cmd = 'start', selectedPort = opts.port;
    for (let i = 0; i < argv.length; i++) {
        if (argv[i] === '--port') selectedPort = Number(argv[++i]);
        else if (['start', 'status', 'stop'].includes(argv[i])) cmd = argv[i];
        else throw new Error('usage: codeintel-gateway [start|status|stop] [--port PORT]');
    }
    const port = gatewayPort(selectedPort);
    if (cmd === 'status') {
        process.stdout.write(JSON.stringify(await gatewayStatus(port), null, 2) + '\n');
        return;
    }
    if (cmd === 'stop') {
        const lock = readGatewayLock(port);
        if (!await controlRequest(lock, true)) {
            if (await hasLegacyListener(port)) throw new Error(LEGACY_GATEWAY_MESSAGE);
            if (lock) throw new Error('gateway instance could not be verified or stopped');
        }
        process.stdout.write(lock ? 'gateway stop accepted\n' : 'gateway not running\n');
        return;
    }

    const user = loadUserConfig();
    const defaultRoot = resolveRoot(resolve(opts.root || process.env.CODEINTEL_PROJECT || findProjectRoot(process.cwd())));
    if (!isDir(defaultRoot)) throw new Error('gateway default root must be a directory');
    const defaultKey = rootKey(defaultRoot);
    const instance = randomUUID();
    const configuredRoots = opts.allowedRoots ?? (process.env.CODEINTEL_GATEWAY_ROOTS
        ? JSON.parse(process.env.CODEINTEL_GATEWAY_ROOTS) : user.gatewayRoots ?? []);
    if (!Array.isArray(configuredRoots) || !configuredRoots.every(root => typeof root === 'string' && isAbsolute(root) && isDir(root))) {
        throw new Error('gateway roots must be an array of existing absolute directories');
    }
    const allowed = new Map([defaultRoot, ...configuredRoots].map(root => {
        const ref = canonicalProjectRoot(root, { directory: true });
        return [ref.rootKey, ref.identity];
    }));
    const globalTools = opts.globalTools ?? (user.gatewayAllowGlobal === true);
    const token = serviceToken('gateway', { create: true });
    const operator = { token, roots: allowed, defaultRoot, globalTools };
    const clients: (typeof operator & { tools?: Set<string> })[] = [operator];
    for (const entry of user.gatewayClients ?? []) {
        if (!/^[a-z][a-z0-9_]{0,40}$/.test(entry?.id ?? '') || !Array.isArray(entry.roots) || !entry.roots.length
            || !entry.roots.every(path => typeof path === 'string' && isAbsolute(path))
            || !Array.isArray(entry.tools) || !entry.tools.every(name => typeof name === 'string' && name)) {
            throw new Error('invalid gatewayClients entry');
        }
        const roots = new Map<string, string>(entry.roots.map(path => {
            const ref = canonicalProjectRoot(path, { directory: true });
            if (allowed.get(ref.rootKey) !== ref.identity) throw new Error('client root must be registered in gatewayRoots');
            return [ref.rootKey, ref.identity];
        }));
        const credential = serviceToken(`client_${entry.id}`);
        if (!credential || clients.some(client => client.token === credential)) throw new Error('missing or duplicate gateway client credential');
        clients.push({ token: credential, roots, defaultRoot: resolveRoot(entry.roots[0]), globalTools: false, tools: new Set<string>(entry.tools) });
    }
    const watch = opts.watch !== false;

    // Карта федераций по root + защита от гонок при ленивом параллельном построении.
    const federations = new Map();
    const building = new Map();
    const active = new Map<string, number>();
    let stopping = false;

    function downstreamsFor(root: string, identity) {
        if (opts.downstreamFactory) return opts.downstreamFactory(root);          // тест-хук: downstream на каждый root
        if (opts.downstreams && rootKey(root) === defaultKey) return opts.downstreams;
        return defaultDownstreams(root, watch, identity);
    }

    async function getFederation({ rootPath: root, rootKey: key, identity }) {
        if (stopping) throw new Error('gateway stopping');
        if (building.has(key)) return building.get(key);
        const ex = federations.get(key);
        if (ex) {
            ex.lastUsed = Date.now();
            const degraded = ex.downstreams.some((downstream) => !downstream.up);
            const disconnected = ex.downstreams.some(d => d.name === 'serena' && d.up && d.client.client !== d.connection);
            if (!disconnected && (!degraded || Date.now() - ex.builtAt < DEGRADED_RETRY_MS)) return ex;
            federations.delete(key);
        }
        const p = Promise.resolve().then(async () => {
            let fed;
            try {
                if (stopping || canonicalProjectRoot(root, { directory: true }).identity !== identity) {
                    throw new Error('authorized project directory changed before launch');
                }
                fed = await buildFederation(downstreamsFor(root, identity), root, ex);
                if (ex) await closeFederation(ex, new Set(fed.downstreams.map(d => d.client)));
                if (stopping || canonicalProjectRoot(root, { directory: true }).identity !== identity) {
                    throw new Error('federation registration is no longer active');
                }
                federations.set(key, fed);
                log.info(`федерация активна для root=${root}: инструментов ${fed.tools.length}, активных root: ${federations.size}`);
                return fed;
            } catch (error) {
                if (fed) await closeFederation(fed);
                if (ex) await closeFederation(ex);
                throw error;
            } finally {
                building.delete(key);
            }
        });
        building.set(key, p);
        return p;
    }

    async function closeFederation(fed, keep = new Set()) {
        for (const d of fed.downstreams) if (d.client && !keep.has(d.client)) await d.client.stop().catch(() => {});
    }

    const authorities = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
    const http = createServer({ headersTimeout: 5000, requestTimeout: 7000 }, async (req, res) => {
        const { host, origin, authorization } = req.headersDistinct;
        const authority = host?.[0]?.toLowerCase();
        if (host?.length !== 1 || !authorities.has(authority)
            || (origin && (origin.length !== 1 || origin[0] !== `http://${authority}`))) {
            return respondError(res, 403, 'untrusted HTTP authority');
        }
        // Liveness намеренно не читает SQLite и не опрашивает downstream-процессы. Supervisor
        // должен отличать живой event loop от более дорогой диагностической сводки /health.
        if ((req.url === '/live' && req.method === 'HEAD') || (req.url === '/stop' && req.method === 'POST')) {
            const nonce = req.headersDistinct['x-codeintel-nonce'];
            if (nonce?.length !== 1 || !/^[a-f0-9-]{36}$/.test(nonce[0])) return respondError(res, 400, 'invalid control nonce');
            const proof = (action: string) => controlProof(token, port, instance, action, nonce[0]);
            if (req.url === '/stop') {
                const supplied = req.headersDistinct['x-codeintel-proof'];
                if (supplied?.length !== 1 || !validProof(supplied[0], proof('stop'))) return respondError(res, 403, 'gateway control request denied');
                res.writeHead(202, { connection: 'close', 'cache-control': 'no-store', 'x-codeintel-proof': proof('stopping') });
                res.end();
                void stop().catch(e => log.error('gateway stop failed', e));
            } else {
                res.writeHead(200, { 'cache-control': 'no-store', 'x-codeintel-proof': proof('live') });
                res.end();
            }
            return;
        }
        if (req.url === '/live' && req.method === 'GET') {
            res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
            res.end(JSON.stringify({
                ok: true,
                port,
                pid: process.pid,
                uptimeSec: Math.floor(process.uptime()),
            }));
            return;
        }
        if (!['/health', '/mcp'].includes(req.url)) return respondError(res, 404, 'unknown endpoint');
        const client = authorization?.length === 1 && clients.find(c => authorizedBearer(authorization[0], c.token));
        if (!client) {
            return respondError(res, 401, 'gateway authentication required');
        }
        if (req.url === '/health' && req.method === 'GET') {
            if (client !== operator) return respondError(res, 403, 'operator credential required');
            const roots = [...federations.values()].map((f) => ({
                root: f.root,
                downstreams: f.downstreams.map((d) => ({ name: d.name, up: d.up, toolCount: d.toolCount })),
                tools: f.tools.length,
            }));
            const allDown = roots.flatMap((r) => r.downstreams);
            const maxTools = roots.reduce((m, r) => Math.max(m, r.tools), 0);
            let coordinator;
            if (globalTools) {
                try { coordinator = coordinatorStatus(); }
                catch { coordinator = { error: 'coordinator unavailable' }; }
            }
            res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
            res.end(JSON.stringify({ ok: true, port, project: defaultRoot, roots, downstreams: allDown, tools: maxTools, coordinator }));
            return;
        }
        if (req.url === '/mcp' && req.method === 'POST') {
            let body;
            try { body = await readBody(req); }
            catch (error) { return respondError(res, error.status, error.message); }
            // Явный root инструмента точнее статического project-header. Для initialize/tools/list
            // аргумента нет, поэтому они используют X-Codeintel-Root; последний фолбэк — defaultRoot.
            const hdr = req.headersDistinct['x-codeintel-root'];
            const argRoot = body.method === 'tools/call' ? body.params?.arguments?.root : undefined;
            if (hdr?.length > 1 || (argRoot !== undefined && typeof argRoot !== 'string')) {
                return respondError(res, 400, 'invalid project selector');
            }
            const selected = argRoot ?? hdr?.[0] ?? client.defaultRoot;
            if (!isAbsolute(selected) || selected.includes('\0')) return respondError(res, 403, 'project root is not authorized');
            let reqRoot;
            try {
                reqRoot = canonicalProjectRoot(selected, { directory: true });
                if (client.roots.get(reqRoot.rootKey) !== reqRoot.identity) throw new Error('root not allowed');
            } catch { return respondError(res, 403, 'project root is not authorized'); }
            // Only dispatch admitted by the MCP transport may warm the selected root.
            const loadFederation = async () => {
                try {
                    if (canonicalProjectRoot(reqRoot.rootPath, { directory: true }).identity !== reqRoot.identity) throw new Error('root changed');
                    const fed = await getFederation(reqRoot);
                    if (canonicalProjectRoot(reqRoot.rootPath, { directory: true }).identity !== reqRoot.identity) throw new Error('root changed');
                    return fed;
                }
                catch (e) {
                    log.error(`ошибка федерации root=${reqRoot.rootPath}: ${e.message}`);
                    throw new Error('federation unavailable');
                }
            };
            const withFederation = async (run) => {
                const key = reqRoot.rootKey;
                active.set(key, (active.get(key) || 0) + 1);
                try {
                    return await run(await loadFederation());
                } finally {
                    const count = active.get(key) - 1;
                    if (count) active.set(key, count); else active.delete(key);
                    const current = federations.get(key);
                    if (current) current.lastUsed = Date.now();
                }
            };
            try { await toNodeHandler(createMcpHandler(() => makeFederatedServer(withFederation, client.globalTools, client.tools)))(req, res, body); }
            catch {
                if (res.headersSent) res.destroy();
                else return respondError(res, 500, 'MCP request failed');
            }
            return;
        }
        return respondError(res, 405, 'method not allowed');
    });

    await new Promise<void>((resolve, reject) => {
        http.once('error', reject);
        http.listen(port, '127.0.0.1', () => { http.off('error', reject); resolve(); });
    });
    try { writeLock(port, defaultRoot, instance); }
    catch (error) { await new Promise<void>(resolve => http.close(() => resolve())); throw error; }
    http.on('error', e => log.error('gateway HTTP error', e));
    kickDrainWorker();
    log.info(`шлюз-демон слушает http://127.0.0.1:${port}/mcp (дефолтный проект ${defaultRoot}); инструментов: ${[...federations.values()][0]?.tools.length ?? 0}`);

    // Cheap wake-up/recovery: если прошлый drain-лидер упал без нового enqueue, очередь всё равно
    // оживёт. Лишние процессы проигрывают SQLite singleton-lock и сразу завершаются.
    const coordinatorTimer = setInterval(() => kickDrainWorker(), 15 * 1000);
    coordinatorTimer.unref();

    // Idle-эвикция простаивающих федераций (кроме дефолтной) — освобождает serena/CRG неиспользуемых репо.
    const idleMs = opts.idleMs ?? IDLE_TTL_MS;
    const evictTimer = setInterval(async () => {
        const now = Date.now();
        for (const [key, fed] of federations) {
            if (key === defaultKey || active.has(key)) continue;
            if (now - fed.lastUsed > idleMs) {
                federations.delete(key);
                log.info(`эвикция простаивающей федерации root=${fed.root} (idle > ${idleMs}мс); активных root: ${federations.size}`);
                await closeFederation(fed);
            }
        }
    }, Math.max(1, Math.min(60 * 1000, idleMs)));
    evictTimer.unref();

    // Программная остановка (без process.exit) — корректное освобождение ресурсов (§7.1a/R15).
    let shutdown: Promise<void>;
    const stop = () => shutdown ??= close();
    const close = async () => {
        stopping = true;
        process.removeListener('SIGINT', onSignal);
        process.removeListener('SIGTERM', onSignal);
        clearInterval(evictTimer);
        clearInterval(coordinatorTimer);
        await Promise.allSettled([...building.values()]);
        for (const fed of federations.values()) await closeFederation(fed);
        federations.clear();
        building.clear();
        if (readGatewayLock(port)?.instance === instance) rmSync(lockPath(port), { force: true });
        await new Promise<void>(resolve => http.close(() => resolve()));
    };
    const onSignal = async () => {
        log.info('остановка шлюза: освобождаю ресурсы');
        await stop();
        process.exit(0);
    };
    process.on('SIGINT', onSignal);
    process.on('SIGTERM', onSignal);

    // state в возвращаемом объекте — федерация дефолтного root (обратная совместимость для тестов/программы).
    return { http, port, get state() { return federations.get(defaultKey); }, federations, stop };
}
