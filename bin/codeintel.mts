#!/usr/bin/env node
// Артефакт 1: командная строка утилиты-ядра.
import { main } from '../src/cli.mjs';

main().then((code) => process.exit(code));
