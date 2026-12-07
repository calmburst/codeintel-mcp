// Нормализация текста перед FTS5: сохраняем исходное написание и добавляем только
// альтернативные identifier-токены.  Не дублируем весь документ — иначе длина
// поля и BM25 статистика искусственно раздуваются.
export function expandForFts(text) {
    if (!text) return '';
    const source = String(text);
    const additions = new Set();
    for (const match of source.matchAll(/[A-Za-z_$][A-Za-z0-9_$]*/g)) {
        const identifier = match[0];
        const expanded = identifier
            // URLParser -> URL Parser (до обычного lower/digit -> Upper split).
            .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
            .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
            .replace(/[_$]+/g, ' ')
            .trim()
            .replace(/\s+/g, ' ');
        if (expanded && expanded !== identifier) additions.add(expanded);
    }
    return additions.size ? `${source} ${[...additions].join(' ')}` : source;
}
