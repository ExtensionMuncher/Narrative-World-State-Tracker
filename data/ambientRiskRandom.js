// ART RNG v1: stable, purpose-separated, synchronous and browser-compatible.
// Non-cryptographic; seed must be supplied by the future native activation layer.
export const RNG_VERSION = 1;
export function randomUnit(seed, day, purpose, ...parts) {
    const input = JSON.stringify([RNG_VERSION, seed, day, purpose, ...parts]);
    let h = 2166136261;
    for (let i = 0; i < input.length; i++) {
        h ^= input.charCodeAt(i);
        h = Math.imul(h, 16777619);
    }
    h ^= h >>> 16; h = Math.imul(h, 0x85ebca6b);
    h ^= h >>> 13; h = Math.imul(h, 0xc2b2ae35); h ^= h >>> 16;
    return (h >>> 0) / 4294967296;
}
export const idOrder = (a,b) => a < b ? -1 : a > b ? 1 : 0;
export function weightedChoice(rows, weight, unit) {
    const eligible = rows.filter(x => weight(x) > 0);
    const total = eligible.reduce((n,x) => n + weight(x), 0);
    if (!total) return null;
    if (!Number.isFinite(total)) throw new Error('ART invalid weight sum');
    let remaining = unit * total;
    for (const item of eligible) {
        remaining -= weight(item);
        if (remaining < 0) return item;
    }
    return eligible[eligible.length - 1];
}
export const occurrenceKey = (seed, day) => 'art1_' + seed + '_' + day + '_0';
