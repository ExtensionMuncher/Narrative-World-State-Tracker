import { automaticIndividual, individualMemberLabels, rosterLabels } from './characterIdentityAdmission.js?v=1.4.6';
// Public-source alias compatibility adapter. Never call the unrestricted resolver here.
// The existing legacy matching engine runs on a deliberately restricted source set.
// This module is pure; CL2 will supply chat-scoped snapshots and commit plans.
import { buildAliasRegistryFromSources, toCanonicalId, aliasOverlapMatch, normalizeBlacklistAliases } from './aliasRegistryCore.js?v=1.4.6';
import { makePrivateProjectionFilter } from './rumorPrivacy.js?v=1.4.6';
import { CHARACTER_LIMITS as L, nameKey } from './characterLibrarySchema.js?v=1.4.6';

const arr = value => Array.isArray(value) ? value : [];
const clean = value => typeof value === 'string' ? value.trim() : '';
const generic = /^(?:unknown|unnamed|someone|everyone|the others|staff|members|students|guards|servants|operatives|group|team|nobody|none|n\/a|etc\.?|user|you|me)$/iu;
const safeLabel = value => typeof value === 'string' && value.trim().length > 0 &&
    value.trim().length <= L.name && !/[\r\n\u0000-\u001f\u007f]/u.test(value) && !generic.test(value.trim());
const unique = names => {
    const seen=new Map();for(const n of names.filter(safeLabel)){const k=nameKey(n);if(!seen.has(k))seen.set(k,n.trim());}
    return [...seen.values()];
};
// ASCII legacy normalization destroys non-Latin scripts and some letters.
// Never pass those names through its heuristic identity merging. Keep exact
// Unicode labels as reviewable candidates, not a name-derived primary key.
function legacySafe(name) {
    const letters = name.match(/\p{L}/gu) || [];
    return !!toCanonicalId(name) && letters.every(c => /\p{Script=Latin}/u.test(c) && !!toCanonicalId(c));
}
// Conservative equivalence for deny/hold decisions only; never a stable ID
// or permission to merge. Namespace the exact and legacy keys so a
// non-Latin label cannot accidentally match an ASCII-stripped identity.
export function identityComparisonKeys(name) {
    if (!safeLabel(name)) return [];
    const exact = 'exact:' + nameKey(name);
    return legacySafe(name) ? [exact, 'legacy:' + toCanonicalId(name)] : [exact];
}
// Claims carry a namespaced source-owner key. Label equivalence is a deny
// comparison, not the owner key. Unknown/old synthetic claims without a key
// are not positive ownership evidence.
export function declaredOwnerKeys(projection,label) {
    const keys=new Set(identityComparisonKeys(label));
    return new Set((projection?.identityClaims??[]).filter(c=>identityComparisonKeys(c.label).some(k=>keys.has(k))).map(c=>c.ownerKey).filter(Boolean));
}
export function explicitProfileOwnership(projection,profile) {
    const displayOwners=declaredOwnerKeys(projection,profile.displayName);
    const owners=new Set(displayOwners);
    for(const alias of profile.aliases??[])if(alias.origin!=='automatic'){
        const keys=declaredOwnerKeys(projection,alias.name);
        // A shared nickname is not positive proof that the profile owns
        // both people. Distinct *unique* declared anchors are a conflict.
        if(keys.size===1)owners.add([...keys][0]);
    }
    return {owners,conflicted:displayOwners.size>1||owners.size>1};
}
function prohibitedOrigin(record) {
    return !!(record?.private || record?.visibility === 'private' || record?.visibility === 'secret' ||
        record?.promotedSecretId || record?.knowledgeSummary || record?.sourceSecretId ||
        record?.sourceIntentionIds?.length || record?.sourceRumorIds?.length || record?.sourceRumorVariants?.length ||
        record?.sourceRiskIncidentId || record?.sourceRiskId || record?.sourceSpecialDayId || record?.isNPC);
}
function publicEvent(event, safe) {
    return event && ['resolved','inprogress'].includes(event.status) && event.origin === 'detected' &&
        !prohibitedOrigin(event) && [event.title,event.description,...arr(event.participants)]
            .filter(v=>typeof v==='string' && v.trim()).every(safe);
}
function publicCommunity(community, safe) {
    return community && typeof community.id === 'string' && community.id && safeLabel(community.name) &&
        !prohibitedOrigin(community) && safe(community.name);
}

/**
 * No full resolver output, raw messages, card labels, rumor text, secret names
 * or HI actors are accepted as identity evidence. Notebook is used only as a
 * local deny filter against copied private text, never as an extraction source.
 * Manual groups/explicit configured PC are user-authorized identity evidence.
 * Candidate ambiguity is a review result, not permission to combine profiles.
 */
export function buildPublicAliasProjection({communities=[],events=[],manualGroups=[],autoBlacklist=[],pc={},notebook={}}={}) {
    const safe = makePrivateProjectionFilter(notebook);
    const allowed = n => safeLabel(n) && safe(n);
    const communityRows = arr(communities).filter(c=>publicCommunity(c,safe));
    const eventRows = arr(events).filter(e=>publicEvent(e,safe));
    const groups = new Set(communityRows.map(c=>nameKey(c.name)));
    // A roster is independent public identity evidence. Private records are
    // never extraction sources; copied private content still fails the local
    // content filter. Mere appearance in a private actor list is not a veto.
    const directNames=unique([...eventRows.flatMap(e=>arr(e.participants).filter(automaticIndividual)),
        ...(allowed(pc.name)?[pc.name,...arr(pc.aliases)]:[])].filter(allowed));
    const memberAllowed=n=>allowed(n);
    const publicNames=unique([...communityRows.flatMap(c=>individualMemberLabels(c.members).filter(n=>memberAllowed(n)&&automaticIndividual(n))),...directNames]);
    const manual = arr(manualGroups).map((g,index)=>({g,index})).filter(({g})=>allowed(g?.display || g?.canonical)).map(({g,index})=>{
        const display=clean(g.display||g.canonical);
        // The saved canonical is immutable under Alias Manager rename. Use
        // its exact stored value as identity, not normalized editable text.
        // Missing/denied source IDs are separate per-row, never coalesced.
        const storedCanonical=allowed(g.canonical)?clean(g.canonical):null;
        const canonical=storedCanonical?toCanonicalId(storedCanonical):toCanonicalId(display);
        const oldLabel=storedCanonical&&nameKey(storedCanonical)!==nameKey(display)
            ? publicNames.find(n=>nameKey(n)===nameKey(storedCanonical))??storedCanonical : null;
        return {ownerKey:storedCanonical?'legacy:'+storedCanonical:'legacy-unbound:'+index,
            display,canonical,canonicalLabel:storedCanonical??display,linkable:!g.canonical||!!storedCanonical,
            aliases:unique([...arr(g.aliases).filter(allowed),...(oldLabel?[oldLabel]:[])])};
    });
    // Consolidate declarations only by immutable source identity. A PC has
    // its own namespace. Separate legacy canonical records can never merge
    // merely because a user picks the same editable display.
    const pcNames=unique(allowed(pc.name)?[pc.name,...arr(pc.aliases).filter(allowed)]:[]);
    const pcKeys=new Set(pcNames.map(nameKey));
    const pcNameKey=pcNames.length?nameKey(pc.name):null;
    const owners=new Map();
    const manualOwners=new Map();
    for(const g of manual){
        const owner=manualOwners.get(g.ownerKey)??{...g,aliases:[],role:'unknown'};
        owner.aliases=unique([...owner.aliases,g.display,...g.aliases]).filter(n=>nameKey(n)!==nameKey(owner.display));
        manualOwners.set(g.ownerKey,owner);
    }
    if(pcNameKey)owners.set('pc:configured',{ownerKey:'pc:configured',display:clean(pc.name),canonical:toCanonicalId(pc.name),
        canonicalLabel:clean(pc.name),aliases:pcNames.filter(n=>nameKey(n)!==pcNameKey),role:'pc'});
    // An explicit cross-link must include both the PC's exact primary name
    // and a different explicitly declared PC label, anchored by the legacy
    // canonical. A rename to the PC display alone is not evidence. Require
    // uniqueness across legacy owners, including any competing claim on
    // the PC primary name or the matched canonical.
    const links=[...manualOwners.values()].filter(g=>{
        if(!g.linkable||!pcNameKey||!pcKeys.has(nameKey(g.canonicalLabel)))return false;
        const names=unique([g.display,g.canonicalLabel,...g.aliases]).map(nameKey);
        return names.includes(pcNameKey)&&names.some(n=>n!==pcNameKey&&pcKeys.has(n))&&names.every(n=>pcKeys.has(n));
    });
    const linked=links.length===1&&!([...manualOwners.values()].some(g=>g.ownerKey!==links[0].ownerKey&&
        [g.display,g.canonicalLabel,...g.aliases].some(n=>identityComparisonKeys(n).some(k=>[pc.name,links[0].canonicalLabel].flatMap(identityComparisonKeys).includes(k)))))?links[0]:null;
    for(const g of manualOwners.values()){
        if(linked&&g.ownerKey===linked.ownerKey){
            const owner=owners.get('pc:configured');
            owner.aliases=unique([...owner.aliases,g.display,...g.aliases]).filter(n=>nameKey(n)!==pcNameKey);
        }else owners.set(g.ownerKey,g);
    }
    const explicit=[...owners.values()];
    const explicitLabels=unique(explicit.flatMap(o=>[o.display,...o.aliases]));
    const labels=unique([...publicNames,...explicitLabels]);
    const explicitClaims=new Map();
    for(const o of explicit)for(const n of [o.display,...o.aliases])for(const key of identityComparisonKeys(n)){
        const claims=explicitClaims.get(key)??new Set();claims.add(o);explicitClaims.set(key,claims);
    }
    const claimed=n=>new Set(identityComparisonKeys(n).flatMap(k=>[...(explicitClaims.get(k)??[])]));
    const collision=new Set();
    // Exact labels and punctuation-equivalent spellings are deny-only unless
    // the same explicit owner actually declared each spelling.
    for(const n of labels)if(claimed(n).size>1)collision.add(nameKey(n));
    const byLegacy=new Map();
    for(const n of labels.filter(legacySafe)){
        const key=toCanonicalId(n), values=byLegacy.get(key)??[];values.push(n);byLegacy.set(key,values);
    }
    for(const values of byLegacy.values())if(values.length>1){
        const claims=values.map(n=>explicit.filter(o=>[o.display,...o.aliases].some(a=>nameKey(a)===nameKey(n))));
        if(!(claims.every(x=>x.length===1)&&claims.every(x=>x[0]===claims[0][0])))
            for(const n of values)collision.add(nameKey(n));
    }
    const exactExplicit=new Set(explicitLabels.map(nameKey));
    const candidates=[],review=[],seen=new Set(),reviewed=new Set(),heldKeys=new Set();
    const addReview=(names,reason)=>{
        for(const name of unique(names)){
            for(const key of identityComparisonKeys(name))heldKeys.add(key);
            const k=nameKey(name);
            if(!reviewed.has(k)){review.push({displayName:name,reason});reviewed.add(k);}seen.add(k);
        }
    };
    const disputed=n=>collision.has(nameKey(n))||groups.has(nameKey(n));
    for(const n of labels.filter(n=>collision.has(nameKey(n))))addReview([n],'normalization_or_manual_collision');
    for(const n of labels.filter(n=>groups.has(nameKey(n))))addReview([n],'collective_or_ambiguous_kind');
    // Only unrelated labels enter as standalone narrative participants. An
    // explicit name/alias may appear in many sources but is not a new owner.
    const legacyNames=publicNames.filter(n=>legacySafe(n)&&!disputed(n)&&!exactExplicit.has(nameKey(n)));
    const safeManual=explicit.filter(o=>legacySafe(o.display)&&!disputed(o.display)).map(o=>({
        canonical:o.canonical||toCanonicalId(o.display),display:o.display,
        aliases:o.aliases.filter(n=>legacySafe(n)&&!disputed(n))
    }));
    // Keep legacy auto-alias behavior for declared owners, but never use the
    // legacy result as authority to combine or discard explicit owners.
    const resolver=buildAliasRegistryFromSources({
        events:[{participants:[...legacyNames,...safeManual.map(g=>g.display)]}],
        communities:communityRows.filter(c=>legacySafe(c.name)).map(c=>({name:c.name})),
        manualGroups:safeManual,autoBlacklist:arr(autoBlacklist),
    });
    const entities=resolver.allEntities();
    const rawFor=e=>labels.filter(n=>legacySafe(n)&&!disputed(n)&&e.aliases.includes(toCanonicalId(n)));
    const blacklist=e=>arr(autoBlacklist).some(b=>aliasOverlapMatch(b,e.canonical,e.aliases));
    for(const o of explicit){
        const all=[o.display,...o.aliases];
        const fallback=o.role!=='pc'&&nameKey(o.canonicalLabel)!==nameKey(o.display)
            ?o.aliases.find(n=>nameKey(n)===nameKey(o.canonicalLabel)):null;
        // If the editable display is shared, use the independently declared
        // original canonical label only if it is unique and non-disputed.
        // Never invent a label or silently pick a nickname.
        const displayName=disputed(o.display)?(fallback&&!disputed(fallback)&&claimed(fallback).size===1?fallback:null):o.display;
        if(!displayName){addReview(all,'explicit_owner_held');continue;}
        const manualAliases=all.filter(n=>!disputed(n)&&nameKey(n)!==nameKey(displayName));
        const related=legacySafe(displayName)?entities.filter(e=>e.aliases.includes(toCanonicalId(displayName))):[];
        const entity=related.length===1?related[0]:null;
        const raw=entity?rawFor(entity):[];
        const unclaimed=raw.filter(n=>!exactExplicit.has(nameKey(n)));
        // A speculative legacy association with another independently named
        // person is not permission to grant that label to this owner.
        if(unclaimed.length)addReview(unclaimed,'heuristic_identity_merge');
        const otherOwner=raw.some(n=>[...claimed(n)].some(owner=>owner!==o));
        const auto=entity&&!unclaimed.length&&!otherOwner&&!blacklist(entity)&&
            !entity.kinds.some(k=>['group','organization'].includes(k))
            ?unique(entity.aliases.map(a=>raw.find(n=>toCanonicalId(n)===a)??a))
                .filter(n=>allowed(n)&&!disputed(n)&&!claimed(n).size&&!exactExplicit.has(nameKey(n))&&
                    !all.some(m=>toCanonicalId(m)===toCanonicalId(n))):[];
        if(manualAliases.length+auto.length>L.aliases){addReview(all.concat(auto),'alias_capacity');continue;}
        candidates.push({displayName,ownerKey:o.ownerKey,role:o.role,manualAliases,automaticAliases:auto,
            legacyCanonical:legacySafe(displayName)?(o.canonical||toCanonicalId(o.display)):null,
            legacyAliases:entity?[...entity.aliases]:[],source:'manual_identity'});
        for(const n of all)seen.add(nameKey(n));
    }
    for(const entity of entities){
        const raw=rawFor(entity).filter(n=>!exactExplicit.has(nameKey(n))&&!seen.has(nameKey(n)));
        if(!raw.length)continue;
        if(entity.kinds.some(k=>['group','organization'].includes(k))||rawFor(entity).some(n=>exactExplicit.has(nameKey(n)))){
            addReview(raw,'collective_or_ambiguous_kind');continue;
        }
        if(raw.length>1){addReview(raw,'heuristic_identity_merge');continue;}
        const displayName=raw[0];
        const auto=unique(entity.aliases.map(a=>raw.find(n=>toCanonicalId(n)===a)??a))
            .filter(n=>allowed(n)&&!disputed(n)&&nameKey(n)!==nameKey(displayName)&&!claimed(n).size&&!exactExplicit.has(nameKey(n)));
        if(auto.length>L.aliases){addReview(raw.concat(auto),'alias_capacity');continue;}
        candidates.push({displayName,role:'unknown',manualAliases:[],automaticAliases:blacklist(entity)?[]:auto,
            legacyCanonical:entity.canonical,legacyAliases:[...entity.aliases],source:'public_identity'});
        seen.add(nameKey(displayName));
    }
    for(const n of labels){
        const k=nameKey(n);
        if(seen.has(k)||exactExplicit.has(k))continue;
        if(legacySafe(n)||arr(autoBlacklist).some(b=>[b?.display,...arr(b?.aliases)].some(x=>nameKey(x)===k))){
            addReview([n],'legacy_suppressed_or_unresolved');continue;
        }
        candidates.push({displayName:n,role:'unknown',manualAliases:[],automaticAliases:[],legacyCanonical:null,legacyAliases:[],source:'public_identity'});
        seen.add(k);
    }
    // Shared derived/automatic labels are held, never used to eliminate two
    // separately established full names. All held comparison keys remain
    // available to the scanner even when no candidate survived.
    const claims=new Map();
    for(const c of candidates)for(const n of [c.displayName,...c.manualAliases,...c.automaticAliases])for(const key of identityComparisonKeys(n)){
        const set=claims.get(key)??new Set();set.add(c);claims.set(key,set);
    }
    const conflictKeys=new Set([...heldKeys,...[...claims].filter(([,owners])=>owners.size>1).map(([key])=>key)]);
    const conflicts=n=>identityComparisonKeys(n).some(k=>conflictKeys.has(k));
    const accepted=[];
    for(const c of candidates){
        if(conflicts(c.displayName)){
            addReview([c.displayName,...c.manualAliases,...c.automaticAliases],'candidate_alias_collision');continue;
        }
        for(const key of ['manualAliases','automaticAliases']){
            const disputed=c[key].filter(conflicts);
            addReview(disputed,'candidate_alias_collision');
            c[key]=c[key].filter(n=>!conflicts(n));
        }
        accepted.push(c);
    }
    // Keep the full authorization guard; diagnostics are not persistence or
    // model prompt data. Explicit aliases remain deny evidence even when the
    // corresponding owner is excluded or a profile-local edit hides them.
    const identityClaims=explicit.flatMap(o=>[o.display,...o.aliases].map(label=>({label,ownerKey:o.ownerKey,owner:o.display})));
    return {candidates:accepted,review,heldIdentityKeys:[...heldKeys],identityClaims,communityMembers:communityRows.map(c=>({
        communityId:c.id,members:individualMemberLabels(c.members).filter(memberAllowed),rawMembers:rosterLabels(c.members).filter(memberAllowed)
    }))};
}

/** Pure legacy blacklist plan. Old Alias Manager suppresses *groups*, not
 * individual aliases. Never silently convert effective auto aliases to manual.
 * CL2 must commit this plan with controls in one native carrier transaction. */
export function planLegacyAliasSuppression(candidate, existingBlacklist, idFactory, now) {
    if (!candidate?.legacyCanonical || !Array.isArray(candidate.legacyAliases)) return null;
    const entries = arr(existingBlacklist).map(x=>JSON.parse(JSON.stringify(x)));
    const aliases = normalizeBlacklistAliases([candidate.legacyCanonical,candidate.displayName,...candidate.legacyAliases]);
    const previous = entries.find(e=>aliasOverlapMatch(e,candidate.legacyCanonical,aliases));
    if(previous){previous.aliases=normalizeBlacklistAliases([...arr(previous.aliases),...aliases]);previous.display=candidate.displayName;previous.kinds=normalizeBlacklistAliases([...arr(previous.kinds),'character']);previous.blacklistedAt=now;}
    else entries.push({id:idFactory(),canonical:candidate.legacyCanonical,display:candidate.displayName,aliases,kinds:['character'],blacklistedAt:now});
    return entries;
}
