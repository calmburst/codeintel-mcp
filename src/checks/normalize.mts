// Нормализатор диагностики §13.6: единый расширенный LSP Diagnostic вместо сырого вывода раннеров.
// Серьёзность кодируется числом LSP (1=Error 2=Warning 3=Info 4=Hint); агрегация в строковый статус — §8.5.
import { pathToFileURL } from 'node:url';

export const Severity = { Error: 1, Warning: 2, Info: 3, Hint: 4 };

// Собрать один элемент диагностики в формате §13.6.
export function diag({ source, file, line = 1, character = 1, endLine, endCharacter, severity = Severity.Error, code, message, fixable = false }: { source: string; file: string; line?: number; character?: number; endLine?: number; endCharacter?: number; severity?: number; code?: string | number; message: string; fixable?: boolean }) {
    return {
        source,
        uri: pathToFileURL(file).href,
        range: {
            start: { line: Math.max(0, line - 1), character: Math.max(0, character - 1) },
            end: { line: Math.max(0, (endLine ?? line) - 1), character: Math.max(0, (endCharacter ?? character) - 1) },
        },
        severity,
        code: code ?? null,
        message,
        fixable,
    };
}

// Агрегация массива диагностик в строковый статус check_cache (§8.5).
export function aggregateStatus(diagnostics) {
    if (!diagnostics || !diagnostics.length) return 'ok';
    if (diagnostics.some((d) => d.severity === Severity.Error)) return 'error';
    if (diagnostics.some((d) => d.severity === Severity.Warning)) return 'warning';
    return 'ok';
}

// Дополнить диагностики метаданными уровня/свежести при выдаче L0 (§13.6).
export function decorate(diagnostics, { fresh, ageSec, level }) {
    return diagnostics.map((d) => ({ ...d, fresh, age_sec: ageSec, level }));
}
