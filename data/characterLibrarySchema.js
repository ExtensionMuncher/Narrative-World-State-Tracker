// Versioned, strict, JSON-compatible Character Library contracts. No host or LLM access.
export const CHARACTER_LIBRARY_VERSION = 1;
export const CHARACTER_LIMITS = Object.freeze({
    profiles: 500, durableIds: 2000, aliases: 20, attributes: 8, overview: 600,
    abilities: 16, abilityText: 1000,
    name: 160, shortText: 240, memberships: 100, statuses: 8, domains: 8,
    targetedDefaultDays: 7, targetedMinDays: 1, targetedMaxDays: 30,
    targetedMultiplier: 3, maxBytes: 2 * 1024 * 1024,
});
export const SUSCEPTIBILITY = Object.freeze({
    nigh_invulnerable: 0.05, very_resistant: 0.10, resistant: 0.25,
    normal: 1, vulnerable: 1.5, very_vulnerable: 2,
});
export const PROFILE_FIELDS = Object.freeze([
    'displayName', 'role', 'age', 'ageClass', 'overview', 'occupation', 'abilities',
    'reputation', 'availability', 'attributes', 'resistance', 'exposureTags', 'portrait',
]);
const L = CHARACTER_LIMITS;
const forbidden = new Set(['__proto__', 'prototype', 'constructor']);
export const own = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
export function invalid(message = 'Invalid Character Library data.') {
    throw Object.assign(new Error(message), { code: 'NWST_CHARACTER_LIBRARY_INVALID' });
}
export function capacity(message) {
    throw Object.assign(new Error(message), { code: 'NWST_CHARACTER_LIBRARY_CAPACITY' });
}
export function record(value, allowed, label = 'record') {
    if (!value || typeof value !== 'object' || Array.isArray(value) ||
        ![Object.prototype, null].includes(Object.getPrototypeOf(value))) invalid('Invalid Character Library ' + label + '.');
    for (const key of Reflect.ownKeys(value)) {
        if (typeof key !== 'string' || forbidden.has(key) || !allowed.includes(key) ||
            !Object.getOwnPropertyDescriptor(value, key)?.enumerable ||
            !own(Object.getOwnPropertyDescriptor(value, key), 'value')) invalid('Unexpected Character Library ' + label + ' field.');
    }
    return value;
}
export const clone = value => JSON.parse(JSON.stringify(value));
export const nameKey = value => typeof value === 'string'
    ? value.normalize('NFC').toLowerCase().replace(/\s+/gu, ' ').trim() : '';
export function text(value, max, required = false) {
    if (typeof value !== 'string' || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value))
        invalid('Invalid Character Library text.');
    const result = value.trim();
    if (result.length > max || (required && !result)) invalid('Character Library text is empty or exceeds its limit.');
    return result;
}
export function opaqueId(value) {
    if (typeof value !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,199}$/.test(value) || forbidden.has(value))
        invalid('Invalid Character Library ID.');
    return value;
}
export function newCharacterId() {
    if (!globalThis.crypto?.randomUUID) invalid('Secure character ID generation is unavailable.');
    return 'char_' + globalThis.crypto.randomUUID();
}
export function list(value, max, map, key = null) {
    if (!Array.isArray(value)) invalid('Invalid Character Library list.');
    if (value.length > max) capacity('Character Library list exceeds its capacity.');
    const result = [];
    for (let i = 0; i < value.length; i++) {
        const item = Object.getOwnPropertyDescriptor(value, String(i));
        if (!item || !own(item, 'value')) invalid('Invalid Character Library list item.');
        result.push(map(item.value));
    }
    if (key && new Set(result.map(key)).size !== result.length) invalid('Duplicate Character Library list entry.');
    return result;
}
const choice = (value, allowed) => allowed.includes(value) ? value : invalid('Invalid Character Library enum.');
export const storyDay = value => Number.isSafeInteger(value) && value >= 0 ? value : invalid('Invalid story day.');
const dayOrNull = value => value === null ? null : storyDay(value);
const bool = value => typeof value === 'boolean' ? value : invalid('Invalid Character Library boolean.');
const nullableBool = value => value === null ? null : bool(value);
const revision = storyDay;
const domain = value => {
    const tag = nameKey(text(value, 100, true));
    if (forbidden.has(tag)) invalid('Invalid domain.');
    return tag;
};
const domains = value => list(value, L.domains, domain, x => x);
export const aliases = value => list(value, L.aliases, x => text(x, L.name, true), nameKey);
const shortList = value => list(value, L.attributes, x => text(x, L.shortText, true), nameKey);
export function normalizeResistance(value) {
    return list(value, L.domains, row => {
        record(row, ['domain', 'level'], 'resistance');
        return { domain: domain(row.domain), level: choice(row.level, Object.keys(SUSCEPTIBILITY)) };
    }, x => x.domain);
}
export function normalizeFields(value) {
    record(value, PROFILE_FIELDS, 'profile fields');
    const v = {};
    for (const key of Object.keys(value)) {
        const x = value[key];
        switch (key) {
            case 'displayName': v[key] = text(x, L.name, true); break;
            case 'role': v[key] = choice(x, ['pc', 'npc', 'unknown']); break;
            case 'age': v[key] = x === null ? null : Number.isSafeInteger(x) && x >= 0 && x <= 1000000 ? x : invalid('Invalid age.'); break;
            case 'ageClass': v[key] = choice(x, ['adult', 'minor', 'unknown']); break;
            case 'availability': v[key] = choice(x, ['deceased', 'unavailable', 'unknown', 'available']); break;
            case 'overview': v[key] = text(x, L.overview); break;
            case 'abilities': v[key] = list(x, L.abilities, a => text(a, L.abilityText, true), nameKey); break;
            case 'attributes': v[key] = shortList(x); break;
            case 'portrait':
                if (typeof x !== 'string' || x.length > 65536 || (x !== '' && !/^data:image\/jpeg;base64,[A-Za-z0-9+/]+={0,2}$/.test(x))) invalid('Invalid character portrait.');
                v[key] = x; break;
            case 'resistance': v[key] = normalizeResistance(x); break;
            case 'exposureTags': v[key] = domains(x); break;
            default: v[key] = text(x, L.shortText);
        }
    }
    return v;
}
export function normalizePermissions(value = {}) {
    record(value, ['eligible', 'injury', 'temporaryInjury', 'permanentInjury', 'death'], 'permissions');
    return Object.fromEntries(Object.keys(value).map(k => [k, nullableBool(value[k])]));
}
export function normalizeMembership(value) {
    record(value, ['communityId', 'role'], 'membership');
    return { communityId: opaqueId(value.communityId), role: text(value.role ?? '', L.shortText) };
}
export const memberships = value => list(value, L.memberships, normalizeMembership, x => x.communityId);
export function normalizeProvenance(value) {
    record(value, ['source', 'evidenceRefs', 'individualAdmission'], 'provenance');
    // Opaque source references only; never copy prompt text, secret bodies, or raw narrative.
    const source = choice(value.source, ['legacy', 'scanner']);
    const evidenceRefs = list(value.evidenceRefs ?? [], 8, opaqueId, x => x);
    if (source === 'scanner' && !evidenceRefs.length) invalid('Scanner provenance requires evidence references.');
    return { source, evidenceRefs, ...(own(value,'individualAdmission')?{individualAdmission:choice(value.individualAdmission,['declared','confirmed','observed'])}:{}) };
}
export function normalizeTargeted(value, source) {
    record(value, ['statusId','characterId','domains','startDay','endDay','exposureMultiplier',
        'reason','source','evidenceFingerprint','revision','evidenceRefs'], 'Targeted status');
    const startDay = storyDay(value.startDay), endDay = storyDay(value.endDay);
    if (endDay - startDay < L.targetedMinDays || endDay - startDay > L.targetedMaxDays)
        invalid('Invalid Targeted duration.');
    const scope = domains(value.domains);
    if (!scope.length || value.source !== source || value.exposureMultiplier !== L.targetedMultiplier)
        invalid('Invalid Targeted status scope or source.');
    const fingerprint = value.evidenceFingerprint ?? null;
    if ((source === 'scanner' || fingerprint !== null) && (typeof fingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(fingerprint)))
        invalid('Invalid Targeted evidence fingerprint.');
    return { statusId: opaqueId(value.statusId), characterId: opaqueId(value.characterId),
        domains: scope, startDay, endDay, exposureMultiplier: L.targetedMultiplier,
        reason: text(value.reason ?? '', L.shortText), source, evidenceFingerprint: fingerprint, revision: revision(value.revision),
        ...(own(value,'evidenceRefs')?{evidenceRefs:list(value.evidenceRefs,8,x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x)?x:invalid('Invalid Targeted evidence reference.'),x=>x)}:{}) };
}
function normalizeProfile(value) {
    record(value, ['characterId','fields','automaticAliases','discoveredAliases','provenance','lastMeaningfulUpdateDay','revision'], 'automatic profile');
    const fields = normalizeFields(value.fields);
    if (own(fields,'portrait')) invalid('Portraits are manual only.');
    if (!fields.displayName) invalid('Automatic profile needs a display name.');
    return { characterId: opaqueId(value.characterId), fields,
        automaticAliases: aliases(value.automaticAliases ?? []), ...(value.discoveredAliases===undefined?{}:{discoveredAliases:aliases(value.discoveredAliases)}), provenance: normalizeProvenance(value.provenance),
        lastMeaningfulUpdateDay: dayOrNull(value.lastMeaningfulUpdateDay), revision: revision(value.revision) };
}
function normalizeControl(value) {
    record(value, ['characterId','manualCreated','overrides','manualAliases','suppressedAutomaticAliases','locked',
        'suppressed','suppressionNames','permissions','membershipOverride','lastMeaningfulUpdateDay','revision','targetedOverrides','aliasListEdited','individualConfirmed'], 'profile control');
    const overrides = normalizeFields(value.overrides ?? {});
    const manualCreated = bool(value.manualCreated);
    if (manualCreated && !overrides.displayName) invalid('Manual profile needs a display name.');
    return { characterId: opaqueId(value.characterId), manualCreated, overrides,
        ...(own(value,'individualConfirmed')?{individualConfirmed:bool(value.individualConfirmed)}:{}),
        manualAliases: aliases(value.manualAliases ?? []),
        ...(own(value,'aliasListEdited')?{aliasListEdited:bool(value.aliasListEdited)}:{}),
        suppressedAutomaticAliases: list(value.suppressedAutomaticAliases ?? [], L.durableIds, x => text(x,L.name,true), nameKey),
        locked: bool(value.locked), suppressed: bool(value.suppressed),
        suppressionNames: list(value.suppressionNames ?? [], L.durableIds, x => text(x,L.name,true), nameKey),
        permissions: normalizePermissions(value.permissions ?? {}),
        ...(own(value,'targetedOverrides')?{targetedOverrides:list(value.targetedOverrides,L.durableIds,domain,x=>x)}:{}),
        membershipOverride: value.membershipOverride === null ? null : memberships(value.membershipOverride),
        lastMeaningfulUpdateDay: dayOrNull(value.lastMeaningfulUpdateDay), revision: revision(value.revision) };
}
export const defaultCharacterLibraryState = () => ({schemaVersion:1, revision:0, profiles:[], memberships:[], targeted:[]});
export const defaultCharacterLibraryControls = () => ({schemaVersion:1, revision:0, automatic:false, entries:[], redirects:[], targeted:[]});
export const defaultProfileControl = characterId => ({characterId:opaqueId(characterId), manualCreated:false,
    overrides:{},manualAliases:[],suppressedAutomaticAliases:[],locked:false,suppressed:false,suppressionNames:[],
    permissions:{},membershipOverride:null,lastMeaningfulUpdateDay:null,revision:0});
function version(value, keys) {
    record(value, keys, 'schema');
    if (value.schemaVersion !== CHARACTER_LIBRARY_VERSION) invalid('Unsupported Character Library schema version.');
}
function checkSize(value) {
    if (new TextEncoder().encode(JSON.stringify(value)).length > L.maxBytes) capacity('Character Library storage capacity exceeded.');
    return value;
}
function statusList(values, source) {
    const rows = list(values, L.durableIds * L.statuses, v => normalizeTargeted(v, source), x => x.statusId);
    const counts = new Map();
    for (const row of rows) {
        const n = (counts.get(row.characterId) ?? 0) + 1;
        if (n > L.statuses) capacity('Character Library Targeted status capacity exceeded.');
        counts.set(row.characterId, n);
    }
    // Same-source overlapping active intervals for the same domain never stack.
    const scopes = new Map();
    for (const row of rows) for (const tag of row.domains) {
        const key = row.characterId + '\u0000' + tag;
        const previous = scopes.get(key) ?? [];
        if (previous.some(p => p.startDay < row.endDay && row.startDay < p.endDay)) invalid('Overlapping Targeted status scope.');
        previous.push(row); scopes.set(key, previous);
    }
    return rows;
}
export function normalizeCharacterLibraryState(value = defaultCharacterLibraryState()) {
    version(value, ['schemaVersion','revision','profiles','memberships','targeted','evidenceFloor','rosterRewindHold']);
    const profiles = list(value.profiles, L.durableIds, normalizeProfile, x => x.characterId);
    const ids = new Set(profiles.map(x => x.characterId));
    const relations = list(value.memberships, L.durableIds * L.memberships, row => {
        record(row,['characterId','communityId','role','sourceLabels'],'membership relation');
        return {characterId:opaqueId(row.characterId), ...normalizeMembership({communityId:row.communityId,role:row.role}), ...(own(row,'sourceLabels')?{sourceLabels:aliases(row.sourceLabels)}:{})};
    }, x => x.characterId + '\u0000' + x.communityId);
    const membershipCounts = new Map();
    for (const r of relations) {
        if (!ids.has(r.characterId)) invalid('Unknown automatic membership character.');
        const n = (membershipCounts.get(r.characterId) ?? 0) + 1;
        if (n > L.memberships) capacity('Character Library membership capacity exceeded.');
        membershipCounts.set(r.characterId, n);
    }
    const targeted = statusList(value.targeted, 'scanner');
    if (targeted.some(x => !ids.has(x.characterId))) invalid('Unknown automatic Targeted character.');
    return checkSize({schemaVersion:1,revision:revision(value.revision),profiles,memberships:relations,targeted,...(own(value,'evidenceFloor')?{evidenceFloor:storyDay(value.evidenceFloor)}:{}),...(own(value,'rosterRewindHold')?{rosterRewindHold:bool(value.rosterRewindHold)}:{})});
}
export function normalizeCharacterLibraryControls(value = defaultCharacterLibraryControls()) {
    version(value, ['schemaVersion','revision','automatic','entries','redirects','targeted','communityAutomatic','communityLinksVersion','identityOwnershipVersion','communityAdmissionVersion']);
    const entries = list(value.entries, L.durableIds, normalizeControl, x => x.characterId);
    const redirects = list(value.redirects, L.durableIds, row => {
        record(row,['from','to'],'redirect');
        return {from:opaqueId(row.from),to:opaqueId(row.to)};
    }, x => x.from);
    const edges = new Map(redirects.map(r=>[r.from,r.to]));
    for (const from of edges.keys()) {
        const seen = new Set(); let current = from;
        while (edges.has(current)) {
            if (seen.has(current)) invalid('Character Library redirect cycle.');
            seen.add(current); current=edges.get(current);
        }
    }
    const targeted = statusList(value.targeted, 'manual');
    return checkSize({schemaVersion:1,revision:revision(value.revision),automatic:bool(value.automatic),entries,redirects,targeted,
        ...(own(value,'communityAutomatic')?{communityAutomatic:bool(value.communityAutomatic)}:{}),
        ...(own(value,'communityLinksVersion')?{communityLinksVersion:choice(value.communityLinksVersion,[1])}:{}),
        ...(own(value,'identityOwnershipVersion')?{identityOwnershipVersion:choice(value.identityOwnershipVersion,[1])}:{}),
        ...(own(value,'communityAdmissionVersion')?{communityAdmissionVersion:choice(value.communityAdmissionVersion,[1])}:{})});
}
