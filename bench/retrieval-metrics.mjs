// Binary relevance, one credit per labelled target even when retrieval returns duplicates.
export function scoreRanking(results, expected, k, matches) {
    const seen = new Set();
    let first = 0, dcg = 0, ideal = 0;
    for (const [rank, result] of results.slice(0, k).entries()) {
        const index = expected.findIndex((target, i) => !seen.has(i) && matches(result, target));
        if (index < 0) continue;
        seen.add(index);
        if (!first) first = rank + 1;
        dcg += 1 / Math.log2(rank + 2);
    }
    for (let rank = 0; rank < Math.min(k, expected.length); rank++) ideal += 1 / Math.log2(rank + 2);
    return { firstRelevantRank: first || null, reciprocalRank: first ? 1 / first : 0,
        recall: expected.length ? seen.size / expected.length : 0, ndcg: ideal ? dcg / ideal : 0 };
}

export function radiusRecall(expected, observed) {
    if (!expected?.size || !observed) return null;
    let matches = 0;
    for (const path of expected) if (observed.has(path)) matches++;
    return matches / expected.size;
}
