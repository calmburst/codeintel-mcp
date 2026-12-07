// Командная строка codeintel. Реестр команд расширяется по вехам.
import { findProjectRoot, withProjectState } from './core/paths.mjs';
import { loadConfig } from './core/config.mjs';
import { CodeIntelError, log } from './core/log.mjs';
import { registerCoreCommands } from './commands/core.mjs';
import { registerIndexCommands } from './commands/indexCmd.mjs';
import { registerSearchCommands } from './commands/searchCmd.mjs';
import { registerStructuralCommands } from './commands/structuralCmd.mjs';
import { registerCatalogCommands } from './commands/catalogCmd.mjs';
import { registerCheckCommands } from './commands/checkCmd.mjs';
import { registerHookCommands } from './commands/hookCmd.mjs';
import { registerAgentCommands } from './commands/agentCmd.mjs';
import { createProfileSpan } from './core/profile.mjs';

interface CommandContext {
    root: string;
    cfg: ReturnType<typeof loadConfig>;
    opts: Record<string, string | boolean>;
    positional: string[];
}

interface Command {
    describe: string;
    run(context: CommandContext): unknown;
    aliases?: string[];
    aliasFor?: string;
}

const commands = new Map<string, Command>();
export function defineCommand(name: string, { describe, run, aliases = [] }: Command) {
    const entry = { describe, run, aliases };
    commands.set(name, entry);
    for (const alias of aliases) {
        if (!alias || alias === name || commands.has(alias)) continue;
        commands.set(alias, { ...entry, aliasFor: name });
    }
}

registerCoreCommands(defineCommand);
registerIndexCommands(defineCommand);
registerSearchCommands(defineCommand);
registerStructuralCommands(defineCommand);
registerCatalogCommands(defineCommand);
registerCheckCommands(defineCommand);
registerHookCommands(defineCommand);
registerAgentCommands(defineCommand);

// Простой парсер флагов: --key value, --flag (bool), позиционные.
export function parseArgs(argv: readonly string[]) {
    const opts: Record<string, string | boolean> = {};
    const positional = [];
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a.startsWith('--')) {
            const key = a.slice(2);
            const next = argv[i + 1];
            if (key === 'json' || key === 'help' || next === undefined || next.startsWith('--')) {
                opts[key] = true;
            } else {
                opts[key] = next;
                i++;
            }
        } else {
            positional.push(a);
        }
    }
    return { opts, positional };
}

function ctx(opts: CommandContext['opts']) {
    const root = opts.root ? String(opts.root) : findProjectRoot();
    return { root, cfg: loadConfig(root), opts };
}

function printHelp() {
    process.stdout.write('codeintel — единый инструмент code-intelligence\n\nКоманды:\n');
    for (const [name, c] of commands) {
        if (c.aliasFor) continue;
        const aliasNote = c.aliases?.length ? ` (aliases: ${c.aliases.join(', ')})` : '';
        process.stdout.write(`  ${name.padEnd(16)} ${c.describe}${aliasNote}\n`);
    }
    process.stdout.write('\nГлобальные флаги: --root <путь>  --json\n');
}

export async function main(argv: string[] = process.argv.slice(2)) {
    return withProjectState(() => mainInProjectState(argv));
}

async function mainInProjectState(argv) {
    const { opts, positional } = parseArgs(argv);
    const cmd = positional[0];
    if (!cmd || cmd === 'help' || opts.help) {
        printHelp();
        return 0;
    }
    const entry = commands.get(cmd) || commands.get(cmd.replaceAll('-', '_')) || commands.get(cmd.replaceAll('_', '-'));
    if (!entry) {
        process.stderr.write(`неизвестная команда: ${cmd}\n`);
        printHelp();
        return 2;
    }
    try {
        if (cmd === '__job' || cmd === '__drain') {
            await entry.run({ opts, positional, root: undefined, cfg: undefined });
            return 0;
        }
        const context = ctx(opts);
        const span = createProfileSpan(context.root, cmd, { source: 'cli' });
        let result;
        try {
            result = await entry.run({ ...context, positional: positional.slice(1) });
            const degradation = [];
            if (['bm25-only', 'bm25-fallback', 'hybrid-partial', 'semantic-partial'].includes((result as { mode?: string })?.mode)) degradation.push(result.mode);
            if ((result as { degraded?: boolean })?.degraded) degradation.push('degraded');
            span.finish(result, { degradation, cache: (result as { cache?: unknown })?.cache });
        } catch (e) {
            span.fail(e);
            throw e;
        }
        if (result !== undefined) {
            if (opts.json) process.stdout.write(JSON.stringify(result, null, 2) + '\n');
            else if (typeof result === 'string') process.stdout.write(result + '\n');
            else process.stdout.write(JSON.stringify(result, null, 2) + '\n');
        }
        return 0;
    } catch (e) {
        if (e instanceof CodeIntelError) {
            process.stderr.write(`ошибка [${e.code}]: ${e.message}\n`);
            return 1;
        }
        log.error(e);
        return 1;
    }
}
