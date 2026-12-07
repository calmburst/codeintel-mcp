// Единый модуль content-hash. Используется индексатором, кешем проверок и хуком свежести.
// Инвариант §9.1: дельта определяется строго по SHA-256 нормализованного (CRLF→LF) содержимого,
// иначе Windows-checkout (autocrlf) даёт ложные дельты на каждом файле.

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

// Нормализация переводов строк перед хешированием: CRLF→LF и одиночный CR→LF.
export function normalizeEol(text: string): string {
    return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

// SHA-256 от уже нормализованной строки.
export function sha256(text: string): string {
    return createHash('sha256').update(text, 'utf8').digest('hex');
}

// Content-hash файла: читаем как utf8, нормализуем EOL, хешируем.
export function hashFile(path: string) {
    return sha256(normalizeEol(readFileSync(path, 'utf8')));
}

// Content-hash произвольного содержимого (уже прочитанного).
export function hashContent(raw: string): string {
    return sha256(normalizeEol(raw));
}

// Хеш набора строк (для составного ключа check_cache, конфигов и т.п.) — порядок значим.
export function hashParts(parts: Iterable<unknown>): string {
    const h = createHash('sha256');
    for (const p of parts) h.update(String(p ?? ''), 'utf8').update('\0');
    return h.digest('hex');
}
