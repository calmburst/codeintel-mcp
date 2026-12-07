import { readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));

function checkDirectory(dir) {
    const entries = readdirSync(dir, { withFileTypes: true });
    const sources = new Set(entries.filter(e => e.isFile() && e.name.endsWith('.mts') && !e.name.endsWith('.d.mts')).map(e => e.name));
    for (const entry of entries) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) checkDirectory(path);
        else if (/\.(mjs|d\.mts)$/.test(entry.name) && !sources.has(entry.name.replace(/\.(mjs|d\.mts)$/, '.mts'))) {
            throw new Error('Orphan build output: ' + relative(root, path) + '. Remove it or pack from a clean checkout.');
        }
    }
}

for (const dir of ['bin', 'src']) checkDirectory(join(root, dir));
