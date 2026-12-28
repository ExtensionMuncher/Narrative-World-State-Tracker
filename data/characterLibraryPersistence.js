// Pure native-carrier contracts. Storage owns all reads/writes.
import { normalizeCharacterLibrary, emptyCharacterLibrary, seedCharacterIdentities, listCharacterProfiles } from './characterLibrary.js?v=1.4.7';
import { upgradeCommunityMembership, maintainCommunityIdentities } from './communityMembership.js?v=1.4.7';
import { toCanonicalId, normalizeBlacklistAliases } from './aliasRegistryCore.js?v=1.4.7';
import { buildPublicAliasProjection } from './characterLibraryAliases.js?v=1.4.7';
import { defaultProfileControl, normalizeCharacterLibraryState, invalid, own, nameKey, opaqueId } from './characterLibrarySchema.js?v=1.4.7';

export const CHARACTER_STATE = 'characterLibraryState';
export const CHARACTER_CONTROLS = 'characterLibraryControls';
export const CHARACTER_KEYS = Object.freeze([CHARACTER_STATE, CHARACTER_CONTROLS]);
export const IDENTITY_SOURCE_KEYS = Object.freeze(['communities','events','notebook','aliasRegistry','aliasBlacklist','secretsMeta','worldState']);
export function decodeCharacterBundle(container, prefix='') {
    const [stateKey,controlsKey]=CHARACTER_KEYS.map(k=>prefix+k);
    const state=own(container,stateKey), controls=own(container,controlsKey);
    if(state!==controls) invalid('Character Library native bundle is incomplete.');
    if(!state)return {initialized:false,library:emptyCharacterLibrary()};
    // Explicit undefined/null is corruption, not an uninitialized default.
    if(!container[stateKey]||!container[controlsKey]) invalid('Character Library native bundle is invalid.');
    return {initialized:true,library:normalizeCharacterLibrary({state:container[stateKey],controls:container[controlsKey]})};
}
export function encodeCharacterBundle(value) {
    const lib=normalizeCharacterLibrary(value);
    return {[CHARACTER_STATE]:lib.state,[CHARACTER_CONTROLS]:lib.controls};
}
export function projectLegacyIdentitySources(data) {
    const meta=data.secretsMeta??{};
    const name=typeof meta.userCharacterName==='string'?meta.userCharacterName.trim():'';
    const aliases=typeof meta.userCharacterAliases==='string'?meta.userCharacterAliases.split(',').map(s=>s.trim()).filter(Boolean):[];
    // Same normalization contract as the legacy Alias Manager's getter.
    const autoBlacklist=(Array.isArray(data.aliasBlacklist)?data.aliasBlacklist:[]).flatMap((raw,index)=>{
        if(!raw||typeof raw!=='object')return [];
        const canonical=toCanonicalId(raw.canonical||raw.display||'');
        const aliases=normalizeBlacklistAliases([canonical,raw.display,...(Array.isArray(raw.aliases)?raw.aliases:[])]);
        if(!canonical&&!aliases.length)return [];
        return [{id:String(raw.id||`alias_blacklist_${canonical||index}`),canonical:canonical||aliases[0],
            display:String(raw.display||raw.canonical||aliases[0]||'').trim(),aliases,
            kinds:normalizeBlacklistAliases(raw.kinds||[]),blacklistedAt:Number(raw.blacklistedAt)||0}];
    });
    return buildPublicAliasProjection({communities:data.communities,events:data.events,notebook:data.notebook,
        manualGroups:data.aliasRegistry,autoBlacklist,pc:{name,aliases}});
}
export function seedLegacyCharacterBundle(library, sources, options={}) {
    const day=sources.worldState?.currentDay?.elapsedStoryDays;
    const projection=projectLegacyIdentitySources(sources);
    const seeded=seedCharacterIdentities(library,projection,{day:Number.isSafeInteger(day)&&day>=0?day:null,...options});
    // Migrate only unambiguous, directly listed public members. Preserve the
    // original community string; do not fabricate profiles or leadership.
    const known=new Map();
    const profiles=listCharacterProfiles(seeded.library,{aliasProjection:projection});
    const accepted=new Set(projection.candidates.flatMap(c=>[c.displayName,...c.manualAliases]).map(nameKey));
    const auto=new Set(seeded.library.state.profiles.map(p=>p.characterId));
    for(const p of profiles)for(const label of [p.displayName,...p.aliases.filter(a=>a.origin!=='automatic').map(a=>a.name)]){
        const key=nameKey(label),ids=known.get(key)??new Set();ids.add(p.characterId);known.set(key,ids);
    }
    const relations=seeded.library.state.memberships;
    const existing=new Set(relations.map(r=>r.characterId+'\u0000'+r.communityId));
    let added=0;
    for(const row of projection.communityMembers){
        try{opaqueId(row.communityId);}catch{continue;}
        for(const label of row.members){
            if(!accepted.has(nameKey(label)))continue;
            const ids=known.get(nameKey(label));
            if(ids?.size!==1)continue;
            const id=[...ids][0],key=id+'\u0000'+row.communityId;
            if(!auto.has(id)||existing.has(key))continue;
            relations.push({characterId:id,communityId:row.communityId,role:'member',sourceLabels:[label]});existing.add(key);added++;
        }
    }
    if(added){
        seeded.library.state.revision++;
        seeded.library=normalizeCharacterLibrary(seeded.library);
    }
    seeded.library=markCommunityAdmissionUpgrade(markIdentityOwnershipUpgrade(upgradeCommunityMembership(seeded.library,sources.communities,projection)));
    return seeded;
}
// Durable one-time repair marker, retained across timeline restoration. For
// already initialized chats recover ONLY current explicit owners, not newly
// discovered community/event participants or abandoned transcript evidence.
function markIdentityOwnershipUpgrade(value){
    const lib=normalizeCharacterLibrary(value);
    if(lib.controls.identityOwnershipVersion!==1){
        lib.controls.identityOwnershipVersion=1;lib.controls.revision++;
    }
    return normalizeCharacterLibrary(lib);
}
export function reconcileExplicitIdentityOwnership(value,sources,options={}){
    const lib=normalizeCharacterLibrary(value);
    // R6 re-attests exact existing declared owners even after the old repair.
    // Never seed new owners on every reopen: after the original upgrade,
    // only retained rows can be re-attested.
    const already=lib.controls.identityOwnershipVersion===1;
    // Only reconcile current user-authored identity sources, with the actual
    // public projection still guarding collective/private/ambiguous labels.
    const projection=projectLegacyIdentitySources(sources);
    const explicit=projection.candidates.filter(c=>c.source==='manual_identity'&&(!already||lib.state.profiles.some(r=>nameKey(r.fields.displayName)===nameKey(c.displayName))));
    const day=sources.worldState?.currentDay?.elapsedStoryDays;
    const seeded=seedCharacterIdentities(lib,{...projection,candidates:explicit},
        {day:Number.isSafeInteger(day)&&day>=0?day:null,...options});
    return {...seeded,library:markIdentityOwnershipUpgrade(seeded.library)};
}
// Rewind removes only timeline facts. A durable manual status attached to
// an ID discovered after the rewind must retain its anchor, not become an
// invalid control or create an invented profile.
export function rewindCharacterBundle(library,snapshot) {
    const current=normalizeCharacterLibrary(library);
    const state=snapshot===undefined?emptyCharacterLibrary().state:normalizeCharacterLibraryState(snapshot);
    if(snapshot===null)invalid('Invalid Character Library snapshot.');
    const controls=current.controls;
    const ids=new Set([...state.profiles.map(p=>p.characterId),...controls.entries.map(c=>c.characterId),
        ...controls.redirects.flatMap(r=>[r.from,r.to])]);
    let anchored=false;
    for(const t of controls.targeted)if(!ids.has(t.characterId)){
        controls.entries.push(defaultProfileControl(t.characterId));ids.add(t.characterId);anchored=true;
    }
    if(anchored)controls.revision++;
    return normalizeCharacterLibrary({state,controls});
}
export function validateCharacterSnapshots(snapshots) {
    if(!snapshots||typeof snapshots!=='object'||Array.isArray(snapshots))return;
    for(const row of Object.values(snapshots))if(row&&own(row,'characterLibraryStateSnapshot')){
        if(!row.characterLibraryStateSnapshot)invalid('Invalid Character Library snapshot.');
        normalizeCharacterLibraryState(row.characterLibraryStateSnapshot);
    }
}

function markCommunityAdmissionUpgrade(value){
    const lib=normalizeCharacterLibrary(value);
    if(lib.controls.communityAdmissionVersion!==1){lib.controls.communityAdmissionVersion=1;lib.controls.revision++;}
    return normalizeCharacterLibrary(lib);
}
export function reconcileCommunityAdmissionUpgrade(value,sources){
    let lib=normalizeCharacterLibrary(value);
    if(lib.controls.communityAdmissionVersion===1)return lib;
    // A restored timeline may retain non-temporal community prose. Never
    // backfill from that prose on reopen; fresh current updates or a user
    // command can supply authority. Respect automatic OFF on existing chats.
    if(lib.state.evidenceFloor===undefined){
        const day=sources.worldState?.currentDay?.elapsedStoryDays;
        lib=maintainCommunityIdentities(lib,(sources.communities??[]).filter(c=>!c.locked),projectLegacyIdentitySources(sources),{
            enroll:lib.controls.automatic,upgrade:true,day:Number.isSafeInteger(day)&&day>=0?day:null});
    }
    if(lib.state.evidenceFloor!==undefined&&!lib.state.rosterRewindHold){lib.state.rosterRewindHold=true;lib.state.revision++;}
    return markCommunityAdmissionUpgrade(lib);
}
