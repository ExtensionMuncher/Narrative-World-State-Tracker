// Local best-effort redaction. No private text or matching diagnostics leave
// this adapter. Similarity does not establish public visibility.
import { normalizeClaim } from './rumorSchema.js?v=1.4.7';
const privateMarkers = /\b(?:strictly private|author[- ]only|not publicly known|nobody knows|known only to|hidden intention|secretly intends|privately plans|unrevealed|private thought)\b/i;
const words = s => normalizeClaim(s).match(/[\p{L}\p{N}]+/gu) || [];
function grams(tokens, n) {
    const out = new Set();
    for (let i=0; i<=tokens.length-n; i++) out.add(tokens.slice(i,i+n).join(' '));
    return out;
}
export function makePrivateProjectionFilter(notebook) {
    const privateTexts = new Set();
    const collect = value => {
        if (typeof value === 'string') {
            const normalized = normalizeClaim(value);
            if (normalized) privateTexts.add(normalized);
        } else if (Array.isArray(value)) for(const item of value) collect(item);
    };
    for (const secret of notebook?.secrets || []) {
        for (const k of ['title','secret','evidenceShown','pressureRisk','revealConditions']) collect(secret?.[k]);
    }
    for (const hi of notebook?.hiddenIntentions || []) {
        for (const k of ['objective','strategy','nextAction','triggerConditions','constraints','privateRationale','reason','description','summary']) collect(hi?.[k]);
    }
    const entries = [...privateTexts].map(text => ({
        text,
        tokens: words(text),
        // Short single Latin/ASCII word or number: match the complete token,
        // not an accidental substring such as "ash" in "cash". Phrases,
        // punctuation-bearing IDs and scripts without word separators retain
        // conservative literal matching. Keep the old long-copy check.
        exactToken: text.length < 12 && /^[a-z0-9]+$/u.test(text)
            ? new RegExp(`(?:^|[^a-z0-9])${text}(?=$|[^a-z0-9])`, 'u')
            : null
    }));
    return candidate => {
        if (typeof candidate !== 'string' || !candidate.trim() || privateMarkers.test(candidate)) return false;
        const c = normalizeClaim(candidate);
        const cw = words(c), cg = grams(cw,4);
        for (const e of entries) {
            const exactCopy = e.exactToken
                ? e.exactToken.test(c)
                : c.includes(e.text);
            if (exactCopy || (c.length >= 24 && e.text.includes(c))) return false;
            if (e.tokens.length >= 4 && cw.length >= 4) {
                const eg = grams(e.tokens,4);
                let count=0;
                for (const g of eg) if (cg.has(g)) count++;
                if (count >= Math.max(1,Math.ceil(eg.size*0.5))) return false;
                const unique = new Set(e.tokens.filter(t=>t.length>=4));
                const overlap = [...unique].filter(t=>cw.includes(t)).length;
                if (unique.size>=4 && overlap/unique.size>=0.85) return false;
            }
        }
        return true;
    };
}
