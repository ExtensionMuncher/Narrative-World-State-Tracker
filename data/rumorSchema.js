// Rumor Mill schema and deterministic mechanics. No host, chat or LLM access.
export const RUMOR_SCHEMA_VERSION = 1;
export const RUMOR_MAX_BYTES = 512 * 1024;
export const SCOPES = Object.freeze(['ambient', 'cohort', 'community', 'standalone']);
export const TRUTH = Object.freeze(['unknown', 'partial', 'accurate', 'false', 'debunked']);
export const PERSISTENCE = Object.freeze({
    short_lived: { halfLife: 2, archiveAfter: 7 },
    sustained: { halfLife: 14, archiveAfter: 30 },
    entrenched: { halfLife: 180, archiveAfter: 180 }
});
const ORIGINS = ['canonical_delta', 'ambient_setting', 'simulated_spread', 'sanitized_secret', 'user_seed'];
const OUTCOMES = ['quiet', 'changed', 'never'];
const clone = x => JSON.parse(JSON.stringify(x));
const object = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const int = (x, fallback = 0, min = 0, max = Number.MAX_SAFE_INTEGER) =>
    Number.isSafeInteger(x) && x >= min && x <= max ? x : fallback;
const marker = x => Number.isSafeInteger(x) ? x : null; // negative historic markers after rebase are valid
const finite = x => typeof x === 'number' && Number.isFinite(x);
const score = (x, fallback) => finite(x) ? Math.max(0, Math.min(100, x)) : fallback;
const choice = (x, choices, fallback) => choices.includes(x) ? x : fallback;
const string = (x, max = 240) => typeof x === 'string' ? x.trim().slice(0, max) : '';
const bool = (x, fallback) => typeof x === 'boolean' ? x : fallback;
const uniqueStrings = (x, max = 240) => [...new Set((Array.isArray(x) ? x : []).map(v => string(v, max)).filter(Boolean))];
export const validStoryDay = x => Number.isSafeInteger(x) && x >= 0;
export const normalizeClaim = s => String(s ?? '').normalize('NFC').replace(/\s+/gu, ' ').trim().toLowerCase();
export function assertRumorSize(x, label) {
    if (new TextEncoder().encode(JSON.stringify(x)).length > RUMOR_MAX_BYTES)
        throw Object.assign(new Error(`Rumor Mill ${label} capacity exceeded. Export or explicitly clear records before continuing.`),{code:'NWST_RUMOR_CAPACITY'});
}
export function defaultRumorMill() {
    return { schemaVersion: 1, revision: 0, rumors: [], processed: {}, schedules: {},
        lastOutcome: { kind: 'never', day: null } };
}
export function defaultRumorControls() {
    return { schemaVersion: 1, revision: 0, enabled: false, automatic: true, ambientIntervalDays: 3,
        inject: false, influenceHI: true, influenceEvents: true, strictVisibility: false,
        maxLive: 25, maxArchive: 100, maxNew: 2, maxOps: 4, exclusions: [],
        secretPermissions: {}, revokedSecretGrants: [], suppressions: [], exposureLedger: [] };
}
function checkVersion(value, label) {
    if (!object(value)) throw new Error(`Invalid Rumor Mill ${label}.`);
    if (value.schemaVersion != null && value.schemaVersion !== 1)
        throw new Error(`Unsupported Rumor Mill ${label} schema: ${value.schemaVersion}.`);
    assertRumorSize(value, label);
}
function mapOf(value, fn) {
    return Object.fromEntries(Object.entries(object(value) ? value : {})
        .filter(([k]) => k && !['__proto__', 'prototype', 'constructor'].includes(k))
        .map(([k, v]) => [k, fn(v)]));
}
function refs(value) {
    return (Array.isArray(value) ? value : []).map(r => {
        if (!object(r)) throw new Error('Invalid rumor source reference.');
        return { kind: string(r.kind, 60), key: string(r.key, 512), revision: string(r.revision, 128) };
    });
}
export const heatBelow = (heat, threshold) => heat < threshold - 1e-10;
export function deriveRumorStatus(r, day) {
    if (r.archivedBy) return 'archived';
    if (heatBelow(r.heat, 15)) return 'dormant';
    if (heatBelow(r.heat, 35)) return 'fading';
    if (heatBelow(r.heat, 70) && validStoryDay(day) && Number.isSafeInteger(r.createdDay)
        && day >= r.createdDay && day - r.createdDay < 2) return 'emerging';
    return 'active';
}
export function normalizeRumor(value) {
    if (!object(value)) throw new Error('Invalid rumor record.');
    const id = string(value.id, 200), profileId = string(value.profileId, 200);
    const claim = string(value.claim, 240), audienceLabel = string(value.audienceLabel, 120);
    const summary = string(value.summary, 900);
    if (!id || !profileId || !claim || !summary || !audienceLabel || !SCOPES.includes(value.scope))
        throw new Error('Rumor is missing a required field or has an invalid scope.');
    const communityIds = uniqueStrings(value.communityIds, 200);
    if (value.scope === 'community' && !communityIds.length) throw new Error('Community rumor requires a community ID.');
    const r = { id, profileId, scope: value.scope, audienceLabel, communityIds,
        locationLabel: string(value.locationLabel, 120) || null, claim, summary,
        truth: choice(value.truth, TRUTH, 'unknown'), credibility: score(value.credibility, 30),
        heat: score(value.heat, 40), persistence: choice(value.persistence, Object.keys(PERSISTENCE), 'sustained'),
        createdDay: marker(value.createdDay), lastEvaluatedDay: marker(value.lastEvaluatedDay),
        lastReinforcedDay: marker(value.lastReinforcedDay), dormantSinceDay: finite(value.dormantSinceDay) ? value.dormantSinceDay : null,
        archivedBy: choice(value.archivedBy, ['auto', 'user'], null), pinned: value.pinned === true, locked: value.locked === true,
        origin: { kind: choice(value.origin?.kind, ORIGINS, 'user_seed'), note: string(value.origin?.note), refs: refs(value.origin?.refs) },
        provenance: (Array.isArray(value.provenance) ? value.provenance : []).slice(-8).map(p => ({
            kind: string(p?.kind, 60), day: marker(p?.day), note: string(p?.note), refs: refs(p?.refs)
        })),
        secretDependencies: (Array.isArray(value.secretDependencies) ? value.secretDependencies : []).map(d => {
            const secretId = string(d?.secretId, 200), versionFingerprint = string(d?.versionFingerprint, 128);
            if (!secretId || !versionFingerprint) throw new Error('Invalid rumor secret dependency.');
            return { secretId, versionFingerprint, ...(string(d.grantId, 200) ? {grantId:string(d.grantId,200)} : {}) };
        }),
        lineage: uniqueStrings(value.lineage, 512), parentId: string(value.parentId, 200) || null,
        recordRevision: int(value.recordRevision), userEdited: value.userEdited === true
    };
    // Locked records retain their last evaluated status; never infer a newer date on load.
    r.status = deriveRumorStatus(r, r.lastEvaluatedDay);
    return r;
}
export function normalizeRumorMill(value = defaultRumorMill()) {
    checkVersion(value, 'state');
    const rumors = (Array.isArray(value.rumors) ? value.rumors : []).map(normalizeRumor);
    if (new Set(rumors.map(r => r.id)).size !== rumors.length) throw new Error('Duplicate rumor IDs.');
    const out = { schemaVersion: 1, revision: int(value.revision), rumors,
        // Ledger subrecords are bounded, JSON-only, and retained without dropping old evidence.
        processed: mapOf(value.processed, v => clone(v)),
        schedules: mapOf(value.schedules, s => ({
            lastAutoDay: marker(s?.lastAutoDay), lastAmbientDay: marker(s?.lastAmbientDay),
            lastSuccessfulDay: marker(s?.lastSuccessfulDay), lastDecayDay: marker(s?.lastDecayDay)
        })),
        lastOutcome: { kind: choice(value.lastOutcome?.kind, OUTCOMES, 'never'), day: marker(value.lastOutcome?.day) } };
    assertRumorSize(out, 'state');
    return out;
}
export function normalizeRumorControls(value = defaultRumorControls()) {
    checkVersion(value, 'controls');
    const out = defaultRumorControls();
    for (const key of ['enabled','automatic','inject','influenceHI','influenceEvents','strictVisibility']) out[key] = bool(value[key], out[key]);
    out.revision = int(value.revision);
    for (const [k, min, max] of [['ambientIntervalDays',1,365],['maxLive',5,100],['maxArchive',10,500],['maxNew',1,5],['maxOps',1,10]])
        out[k] = int(value[k], out[k], min, max);
    out.maxNew = Math.min(out.maxNew, out.maxOps);
    out.exclusions = (Array.isArray(value.exclusions) ? value.exclusions : []).map(e => {
        if (!object(e)) throw new Error('Invalid rumor exclusion.');
        return { kind: string(e.kind, 60), key: string(e.key, 512), revision: string(e.revision, 128) || null,
            profileId: string(e.profileId, 200) || null };
    });
    out.secretPermissions = mapOf(value.secretPermissions, p => {
        if (!object(p)) throw new Error('Invalid rumor secret permission.');
        return { secretId: string(p.secretId, 200), versionFingerprint: string(p.versionFingerprint, 128),
            approvedHint: string(p.approvedHint, 240), profileId: string(p.profileId, 200),
            enabled: p.enabled === true, ...(string(p.grantId,200) ? {grantId:string(p.grantId,200)} : {}) };
    });
    out.revokedSecretGrants = uniqueStrings(value.revokedSecretGrants,200);
    out.suppressions = (Array.isArray(value.suppressions) ? value.suppressions : []).map(s => {
        if (!object(s) || !string(s.rumorId, 200) || !string(s.profileId, 200)) throw new Error('Invalid rumor suppression.');
        return { rumorId: string(s.rumorId, 200), profileId: string(s.profileId, 200),
            normalizedClaimHashes: uniqueStrings(s.normalizedClaimHashes, 512), claimPreview: string(s.claimPreview),
            sourceRefs: refs(s.sourceRefs), ...(s.secretDependent===true?{secretDependent:true}:{}), deletedDay: marker(s.deletedDay) };
    });
    out.exposureLedger = (Array.isArray(value.exposureLedger) ? value.exposureLedger : []).map(e => {
        if (!object(e) || !string(e.rumorId, 200) || !string(e.profileId, 200) || !string(e.claimVariant))
            throw new Error('Invalid rumor exposure record.');
        return { rumorId: string(e.rumorId, 200), profileId: string(e.profileId, 200),
            claimVariant: string(e.claimVariant), claimHash: string(e.claimHash, 512),
            consumer: string(e.consumer, 60), firstStoryDay: marker(e.firstStoryDay), lastStoryDay: marker(e.lastStoryDay),
            firstObservedBoundary: string(e.firstObservedBoundary, 200) || null };
    });
    assertRumorSize(out, 'controls');
    return out;
}
export const isSecretDependent = r => !!r.secretDependencies?.length || r.origin?.kind==='sanitized_secret' ||
    !!r.origin?.refs?.some(x=>x.kind==='sanitized_secret') ||
    !!r.provenance?.some(p=>p.refs?.some(x=>x.kind==='sanitized_secret'));
export const dependencyKey = d => JSON.stringify([d.secretId,d.versionFingerprint,d.grantId]);
export function dependenciesAllowed(r, valid=[]) {
    if(!isSecretDependent(r))return true;
    const keys=new Set(valid.map(dependencyKey));
    return !!r.secretDependencies?.length && r.secretDependencies.every(d=>!!d.grantId&&keys.has(dependencyKey(d)));
}
export function unionSecretDependencies(...groups) {
    return [...new Map(groups.flat().map(d=>[dependencyKey(d),d])).values()];
}
// One shared suppression rule for reads, capacity and automatic maintenance.
// A restored physical row can remain for history, but is not a live/archive slot.
export function isRumorSuppressed(rumor, controls) {
    const variants = new Set([normalizeClaim(rumor.claim), ...(rumor.lineage || [])]);
    return (controls.suppressions || []).some(s => s.profileId === rumor.profileId &&
        (s.rumorId === rumor.id || variants.has(normalizeClaim(s.claimPreview)) ||
         (s.normalizedClaimHashes || []).some(h => variants.has(h))));
}
export function decayRumors(state, controls, profileId, day) {
    const next = normalizeRumorMill(state);
    if (!validStoryDay(day)) return { state: next, changed: false, blocked: false };
    const before = JSON.stringify(next);
    let archived = next.rumors.filter(r => r.archivedBy && !isRumorSuppressed(r, controls)).length;
    let blocked = false;
    const evaluated = [], eligible = [];
    // First evaluate every eligible record without assigning archive capacity.
    for (const r of next.rumors) {
        if (r.profileId !== profileId || r.locked || r.archivedBy || isRumorSuppressed(r, controls)) continue;
        const previous = r.lastEvaluatedDay;
        if (previous !== null && day < previous) { blocked = true; continue; }
        if (previous === day) continue;
        const config = PERSISTENCE[r.persistence];
        const original = JSON.stringify(r);
        const oldHeat = r.heat;
        if (previous !== null) {
            r.heat = oldHeat * 2 ** (-(day - previous) / config.halfLife);
            if (heatBelow(r.heat, 15) && r.dormantSinceDay === null) {
                r.dormantSinceDay = !heatBelow(oldHeat, 15) ? previous + config.halfLife * Math.log2(Math.max(15, oldHeat) / 15) : previous;
            }
        } else if (heatBelow(r.heat, 15) && r.dormantSinceDay === null) r.dormantSinceDay = day;
        r.lastEvaluatedDay = day;
        if (!heatBelow(r.heat, 15)) r.dormantSinceDay = null;
        const entry = { r, previous, config, original, oldHeat };
        evaluated.push(entry);
        if (r.dormantSinceDay !== null && !r.pinned) {
            // A prior evaluated day already had its chance to archive. Never
            // backdate a newly freed slot to that previously evaluated day.
            const archiveDay = Math.max(previous === null ? day : previous + 1,
                Math.ceil(r.dormantSinceDay + config.archiveAfter - 1e-10));
            if (archiveDay <= day) eligible.push({ ...entry, archiveDay });
        }
    }
    // Allocate slots in the same chronological order as daily maintenance.
    // Exact day ties use stable IDs (code-unit order, independent of locale
    // and array order). Freeze each winner's heat on its actual archive day.
    eligible.sort((a, b) => a.archiveDay - b.archiveDay ||
        (a.r.id < b.r.id ? -1 : a.r.id > b.r.id ? 1 : 0));
    for (const { r, previous, config, oldHeat, archiveDay } of eligible) {
        if (archived >= controls.maxArchive) { blocked = true; continue; }
        if (archiveDay < day && previous !== null)
            r.heat = oldHeat * 2 ** (-(archiveDay - previous) / config.halfLife);
        r.lastEvaluatedDay = archiveDay;
        r.archivedBy = 'auto';
        archived++;
    }
    for (const { r, original } of evaluated) {
        r.status = deriveRumorStatus(r, r.lastEvaluatedDay);
        if (JSON.stringify(r) !== original) r.recordRevision++;
    }
    const changed = JSON.stringify(next) !== before;
    if (changed) next.revision++;
    return { state: next, changed, blocked };
}
export function rebaseRumorMill(state, delta) {
    const next = normalizeRumorMill(state);
    if (!Number.isSafeInteger(delta) || delta === 0) return next;
    const shift = (o, key) => { if (finite(o[key])) o[key] += delta; };
    for (const r of next.rumors) {
        for (const k of ['createdDay','lastEvaluatedDay','lastReinforcedDay','dormantSinceDay']) shift(r,k);
        for (const p of r.provenance) shift(p,'day');
    }
    for (const schedule of Object.values(next.schedules)) for (const k of Object.keys(schedule)) shift(schedule,k);
    shift(next.lastOutcome, 'day');
    // Ambient reinforcement keys are timeline-relative, unlike source proofs.
    next.processed=Object.fromEntries(Object.entries(next.processed).map(([key,value])=>{
        if(!key.startsWith('slot:'))return [key,value];
        try{
            const parts=JSON.parse(key.slice(5)), day=Number(parts[2]);
            if(parts.length===3&&Number.isSafeInteger(day)&&Number.isSafeInteger(day+delta)){
                parts[2]=String(day+delta);return ['slot:'+JSON.stringify(parts),value];
            }
        }catch{}
        return [key,value];
    }));
    next.revision++;
    return next;
}
export function restoreRumorMill(snapshot, current) {
    const next = snapshot == null ? defaultRumorMill() : normalizeRumorMill(snapshot);
    // Keep a monotonic mutation revision to reject any result begun before rewind.
    next.revision = Math.max(next.revision, normalizeRumorMill(current).revision) + 1;
    return next;
}
