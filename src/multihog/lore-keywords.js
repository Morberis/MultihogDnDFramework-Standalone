function escapeRegExp(value) {
    return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function keywordHits(haystack, keyword) {
    const needle = String(keyword || '').trim();
    if (needle.length < 2) return false;
    return new RegExp(`(?:^|\\W)${escapeRegExp(needle)}(?:$|\\W)`, 'i').test(haystack);
}
