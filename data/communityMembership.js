import { isNarrativeChatMessage } from '../llm/detectedEventValidation.js?v=1.4.7';
import { hasExplicitNarrativeEvidence } from '../llm/persistentEvidence.js?v=1.4.7';
import { declaredOwnerKeys, explicitProfileOwnership, identityComparisonKeys } from './characterLibraryAliases.js?v=1.4.7';
import { makePrivateProjectionFilter } from './rumorPrivacy.js?v=1.4.7';
import { rosterLabels } from './characterIdentityAdmission.js?v=1.4.7';
// CL5: the existing library membership relation is canonical. Legacy
// community.members is retained as input/display text, not a second ID table.
import { normalizeCharacterLibrary, listCharacterProfiles, editCharacter, resolveCharacterId, resolveCharacterName, seedCharacterIdentities } from './characterLibrary.js?v=1.4.7';
import { CHARACTER_LIMITS as L, nameKey, opaqueId, text, invalid, own } from './characterLibrarySchema.js?v=1.4.7';

export const COMMUNITY_TYPES=Object.freeze(['organization','school','business','informal group','faction','household','other']);
export const communityAutomatic=library=>library.controls.communityAutomatic!==false;
export function setCommunityAutomatic(value,enabled){
    if(typeof enabled!=='boolean')invalid('Invalid community maintenance setting.');
    const lib=normalizeCharacterLibrary(value);
    if(communityAutomatic(lib)===enabled)return lib;
    lib.controls.communityAutomatic=enabled;lib.controls.revision++;
    return normalizeCharacterLibrary(lib);
}
export function communityMetadata(input){
    const out={};
    if(own(input,'communityType')){
        if(input.communityType!==''&&!COMMUNITY_TYPES.includes(input.communityType))invalid('Invalid community type.');
        out.communityType=input.communityType;
    }
    for(const k of ['locked','riskExcluded'])if(own(input,k)){
        if(typeof input[k]!=='boolean')invalid('Invalid community control.');
        out[k]=input[k];
    }
    return out;
}
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const memberLabels=rosterLabels;
function rootResolver(lib){
    const edges=new Map(lib.controls.redirects.map(r=>[r.from,r.to]));
    return id=>{while(edges.has(id))id=edges.get(id);return id;};
}
// Derive display and unresolved legacy text, without resolving ambiguous or
// private-only labels on the fly. Explicitly overridden removals remain
// unlinked even when the legacy string mentions that name.
export function communityMembershipViews(value,communities,projection){
    const lib=normalizeCharacterLibrary(value),root=rootResolver(lib);
    const profiles=listCharacterProfiles(lib,{aliasProjection:projection});
    const controls=new Map(lib.controls.entries.map(c=>[c.characterId,c]));
    const known=new Map(),byCommunity=new Map(),relationLabels=new Map();
    for(const p of profiles){
        for(const n of [p.displayName,...p.aliases.filter(a=>a.origin!=='automatic').map(a=>a.name)]){
            const k=nameKey(n),ids=known.get(k)??new Set();ids.add(p.characterId);known.set(k,ids);
        }
        for(const a of p.affiliations){
            const bucket=byCommunity.get(a.communityId)??new Map();
            bucket.set(p.characterId,{characterId:p.characterId,displayName:p.displayName,role:a.role,
                origin:controls.get(p.characterId)?.membershipOverride!=null?'manual':'automatic'});
            byCommunity.set(a.communityId,bucket);
        }
    }
    for(const r of lib.state.memberships){
        if(!byCommunity.get(r.communityId)?.has(root(r.characterId)))continue;
        const labels=relationLabels.get(r.communityId)??new Set();
        for(const n of r.sourceLabels??[])labels.add(nameKey(n));
        relationLabels.set(r.communityId,labels);
    }
    const accepted=new Set((projection?.candidates??[]).filter(c=>c.source==='manual_identity').flatMap(c=>[c.displayName,...c.manualAliases]).map(nameKey));
    return new Map(communities.map(community=>{
        const members=byCommunity.get(community.id)??new Map();
        const pending=memberLabels(community.members).filter(n=>{
            const key=nameKey(n),ids=known.get(key);
            if(declaredOwnerKeys(projection,n).size>1||ids?.size>1)return true;
            const id=ids?.size===1?[...ids][0]:null;
            if(id&&explicitProfileOwnership(projection,profiles.find(p=>p.characterId===id)).conflicted)return true;
            return !relationLabels.get(community.id)?.has(key)&&!(id&&members.has(id));
        });
        const eligible=pending.filter(n=>{
            if(!(projection.communityMembers.find(c=>c.communityId===community.id)?.rawMembers??[]).some(x=>nameKey(x)===nameKey(n)))return false;
            if(!known.has(nameKey(n))&&!projection.candidates.some(c=>nameKey(c.displayName)===nameKey(n)))return false;
            const keys=new Set(identityComparisonKeys(n));
            if(lib.controls.entries.some(c=>c.suppressed&&c.suppressionNames.some(x=>identityComparisonKeys(x).some(k=>keys.has(k)))))return false;
            const ids=known.get(nameKey(n));
            if(ids?.size>1)return false;
            const id=ids?.size===1?[...ids][0]:null;
            if(id){const p=profiles.find(p=>p.characterId===id),c=controls.get(id);
                if(p.locked||c?.membershipOverride!=null||explicitProfileOwnership(projection,p).conflicted)return false;}
            return true;
        });
        const unresolved=pending.filter(n=>known.has(nameKey(n))||accepted.has(nameKey(n)));
        const actionable=eligible.filter(n=>known.has(nameKey(n))||accepted.has(nameKey(n)));
        const confirmable=eligible.filter(n=>!actionable.includes(n));
        return [community.id,{members:[...members.values()],unresolved,actionable,confirmable}];
    }));
}
export function communityMembershipView(value,community,projection){
    return communityMembershipViews(value,[community],projection).get(community.id);
}
// Automatic association requires an existing automatic identity and a safe,
// exact public member label with no competing profile claim. Never create a
// profile from the member text, or derive leadership from prose.
export function reconcileCommunityMembership(value,community,projection,{upgrade=false,bindNew=true,day=null,bindIds=null}={}){
    const lib=normalizeCharacterLibrary(value);try{opaqueId(community.id);}catch{return lib;}
    const root=rootResolver(lib);
    const raw=memberLabels(community.members);
    const safe=new Set((projection.communityMembers.find(c=>c.communityId===community.id)?.rawMembers??[]).map(nameKey));
    const labels=raw.filter(n=>safe.has(nameKey(n))&&n.length<=L.name);
    const keys=new Set(raw.map(nameKey));
    const accepted=new Set(projection.candidates.flatMap(c=>[c.displayName,...c.manualAliases]).map(nameKey));
    const profiles=listCharacterProfiles(lib,{aliasProjection:projection});
    const automatic=new Map();
    for(const row of lib.state.profiles){const id=root(row.characterId);if(!automatic.has(id)||row.characterId===id)automatic.set(id,row.characterId);}
    const claims=new Map();
    for(const p of profiles)for(const n of [p.displayName,...p.aliases.filter(a=>a.origin!=='automatic').map(a=>a.name)]){
        const k=nameKey(n),ids=claims.get(k)??new Set();ids.add(p.characterId);claims.set(k,ids);
    }
    const prior=lib.state.memberships.filter(r=>r.communityId===community.id),others=lib.state.memberships.filter(r=>r.communityId!==community.id);
    const byId=new Map(),claimed=new Set();
    // Preserve established ID bindings through rename/merge and retain only
    // still-present safe labels. Unlabelled CL2 rows are preserved on the
    // one-time upgrade; an explicit changed list can remove unbound rows.
    for(const r of prior){
        const id=root(r.characterId);
        const p=profiles.find(x=>x.characterId===id);
        const control=lib.controls.entries.find(c=>c.characterId===id);
        const names=new Set([p?.displayName,...(p?.aliases??[]).filter(a=>a.origin!=='automatic').map(a=>a.name)].filter(Boolean).map(nameKey));
        const oldLabels=(r.sourceLabels??[]).filter(n=>keys.has(nameKey(n)));
        const inferred=!r.sourceLabels?labels.filter(n=>names.has(nameKey(n))&&claims.get(nameKey(n))?.size===1):[];
        const kept=[...new Map([...oldLabels,...inferred].map(n=>[nameKey(n),n])).values()];
        if(kept.length||upgrade||control?.locked||control?.suppressed||control?.membershipOverride!==null&&control?.membershipOverride!==undefined){
            // Keep suppressed/locked/manual-shadowed history, but do not
            // resurrect it or grant a new automatic identity.
            const next={...r,...(kept.length?{sourceLabels:kept}:{})};
            byId.set(r.characterId,next);for(const n of kept)claimed.add(nameKey(n));
        }
    }
    for(const n of labels){
        if(!bindNew)break;
        const k=nameKey(n);if(claimed.has(k))continue;
        const ids=claims.get(k);if(ids?.size!==1)continue;
        const resolved=resolveCharacterName(lib,n,{aliasProjection:projection});if(resolved.status!=='resolved'||!ids.has(resolved.characterId))continue;
        const id=[...ids][0],p=profiles.find(x=>x.characterId===id);let autoId=automatic.get(id);
        const control=lib.controls.entries.find(c=>c.characterId===id);
        if(bindIds&&!bindIds.has(id)||p?.locked||control?.membershipOverride!==null&&control?.membershipOverride!==undefined)continue;
        if(!accepted.has(k)&&!p?.aliases.some(a=>a.origin==='manual'&&nameKey(a.name)===k)&&nameKey(p?.displayName)!==k)continue;
        // A user-created profile may have no timeline record. Attach the
        // membership to that same opaque ID, never a second profile.
        if(!autoId&&control?.manualCreated){
            lib.state.profiles.push({characterId:id,fields:{displayName:p.displayName},automaticAliases:[],provenance:{source:'legacy',evidenceRefs:[]},lastMeaningfulUpdateDay:day,revision:0});
            automatic.set(id,id);autoId=id;lib.state.revision++;
        }
        if(!autoId)continue;
        const priorRow=[...byId.values()].find(r=>root(r.characterId)===id);
        const row=priorRow??{characterId:autoId,communityId:community.id,role:'member',sourceLabels:[]};
        const current=row.sourceLabels??[];
        if(current.length>=L.aliases||others.filter(r=>r.characterId===row.characterId).length>=L.memberships)continue;
        row.sourceLabels=[...current,n];byId.set(row.characterId,row);claimed.add(k);
    }
    const next=[...others,...byId.values()];
    
    const order=rows=>[...rows].sort((a,b)=>a.communityId.localeCompare(b.communityId)||a.characterId.localeCompare(b.characterId));
    if(!same(order(next),order(lib.state.memberships))){lib.state.memberships=next;lib.state.revision++;}
    return normalizeCharacterLibrary(lib);
}
export function upgradeCommunityMembership(value,communities,projection){
    let lib=normalizeCharacterLibrary(value);
    if(lib.controls.communityLinksVersion===1)return lib;
    // CL3's evidence floor can mark a rewind (or a toggle). Existing
    // community strings are not temporal snapshots; do not promote new
    // links from them after that ambiguous timeline boundary.
    const bindNew=lib.state.evidenceFloor===undefined;
    for(const c of communities??[])lib=reconcileCommunityMembership(lib,c,projection,{upgrade:true,bindNew});
    lib.controls.communityLinksVersion=1;lib.controls.revision++;
    return normalizeCharacterLibrary(lib);
}
// Explicit user edits use the same durable per-profile override that CL4
// already exposes. Only changed membership rows are written.
export function applyCommunityMembershipEdits(value,id,edits,projection,day=null){
    opaqueId(id);let lib=normalizeCharacterLibrary(value);
    if(!Array.isArray(edits)||edits.length>L.profiles)invalid('Invalid community membership edits.');
    const seen=new Set();
    for(const e of edits){
        if(!e||typeof e!=='object'||Object.keys(e).some(k=>!['characterId','role'].includes(k)))invalid('Invalid membership edit.');
        const root=resolveCharacterId(lib,opaqueId(e.characterId));
        if(root!==e.characterId||seen.has(root))invalid('Stale or duplicate character membership.');
        seen.add(root);
        const p=listCharacterProfiles(lib,{aliasProjection:projection}).find(p=>p.characterId===root);
        if(!p)invalid('Character is unavailable. Review membership again.');
        const role=e.role===null?null:text(e.role,L.shortText);
        const prior=p.affiliations.find(a=>a.communityId===id);
        if((prior?.role??null)===role)continue;
        const memberships=p.affiliations.filter(a=>a.communityId!==id);
        if(role!==null)memberships.push({communityId:id,role});
        lib=editCharacter(lib,root,{affiliations:memberships},{day});
    }
    return lib;
}
export function removeCommunityMembership(value,id){
    const lib=normalizeCharacterLibrary(value);
    const before=lib.state.memberships.length;
    lib.state.memberships=lib.state.memberships.filter(r=>r.communityId!==id);
    if(before!==lib.state.memberships.length)lib.state.revision++;
    let changed=false;
    for(const c of lib.controls.entries)if(c.membershipOverride?.some(a=>a.communityId===id)){
        c.membershipOverride=c.membershipOverride.filter(a=>a.communityId!==id);c.revision++;changed=true;
    }
    if(changed)lib.controls.revision++;
    return normalizeCharacterLibrary(lib);
}
// Narrow public risk organization projection. No summaries, membership prose,
// private-only communities, character relationships or risk calculations.
export function projectRiskCommunities(communities,projection){
    const allowed=new Set(projection.communityMembers.map(c=>c.communityId));
    return communities.filter(c=>allowed.has(c.id)).flatMap(c=>{
        try{opaqueId(c.id);return [{communityId:c.id,label:text(c.name,L.name,true),
            type:COMMUNITY_TYPES.includes(c.communityType)?c.communityType:null,excluded:c.riskExcluded===true}];}catch{return [];}
    });
}

// Enroll only roster candidates from explicitly selected current sources.
// Never infer a person from arbitrary summary/secret text, or create on
// historical replay. All mutations are committed by the caller as a pair.
export function maintainCommunityIdentities(value,communities,projection,{enroll=false,confirmedNames=[],day=null,idFactory,upgrade=false,bindNew=true,bindIds=null}={}){
    let lib=normalizeCharacterLibrary(value);
    if(enroll){
        const roster=new Set(communities.flatMap(c=>projection.communityMembers.find(r=>r.communityId===c.id)?.rawMembers??[]).map(nameKey));
        const selected=new Set(confirmedNames.map(nameKey));
        const candidates=projection.candidates.filter(c=>[c.displayName,...c.manualAliases].some(n=>roster.has(nameKey(n)))&&(c.source==='manual_identity'||selected.has(nameKey(c.displayName))))
            .map(c=>c.source==='manual_identity'?c:{...c,individualAdmission:'confirmed'});
        lib=seedCharacterIdentities(lib,{...projection,candidates},{day,...(idFactory?{idFactory}:{})}).library;
    }
    for(const c of communities)lib=reconcileCommunityMembership(lib,c,projection,{upgrade,day,bindNew,bindIds});
    return lib;
}

// Require an affirmative, community-scoped relationship, not word co-occurrence.
// Conservative grammar: unsupported wording is deferred, never guessed.
export function hasAffirmativeMembershipRole(r, community){
    if(!r||typeof r.name!=='string'||typeof r.role!=='string'||typeof r.evidence!=='string'||!community?.name)return false;
    const norm=s=>s.normalize('NFKC').trim().replace(/\s+/g,' ').toLowerCase();
    const n=norm(r.name), t=norm(r.role), c=norm(community.name), e=norm(r.evidence).replace(/[.!]$/,'');
    if(!n||!t||!c||t.length>240||/[.!?;:\n]/.test(t)||/\b(?:not|never|former|acting as if|alleged|possible|prospective)\b/.test(t))return false;
    return ['is','serves as','works as','became','was appointed as','has been appointed as','was promoted to','has been promoted to'].some(v=>
        ['', 'a ', 'an ', 'the '].some(a=>['of','at','for','in','with'].some(p=>e===`${n} ${v} ${a}${t} ${p} ${c}`)||e===`${n} ${v} ${c}'s ${t}`));
}
// Authority is a property of the complete source, not a fragment quoted by
// the planner. Deliberately bounded: only a whole, plain narrator message
// matching the positive relationship grammar can authorize an automatic title.
// Mixed prose (even if genuinely affirmative), dialogue, embedded documents,
// and unclassified speakers are held rather than interpreted.
export function hasAuthoritativeMembershipRole(r,community,evidenceMessages){
    if(!hasAffirmativeMembershipRole(r,community)||!Array.isArray(evidenceMessages))return false;
    return evidenceMessages.some(m=>m?.is_user===false&&!m.is_system&&isNarrativeChatMessage(m)&&
        m.mes.trim()===r.evidence.trim()&&hasExplicitNarrativeEvidence(r.evidence,[m]));
}
export function applyAutomaticMembershipRoles(value,community,projection,roles,notebook,evidenceMessages=[]){
    const lib=normalizeCharacterLibrary(value),safe=makePrivateProjectionFilter(notebook),root=rootResolver(lib);
    const labels=new Set(rosterLabels(community.members).map(nameKey));
    let changed=false;
    for(const r of roles??[]){
        if(!hasAuthoritativeMembershipRole(r,community,evidenceMessages)||!labels.has(nameKey(r.name))||!safe(r.role)||!safe(r.evidence)||nameKey(r.role)==='member')continue;
        const match=resolveCharacterName(lib,r.name,{aliasProjection:projection});if(match.status!=='resolved')continue;
        const c=lib.controls.entries.find(x=>x.characterId===match.characterId);
        if(c?.locked||c?.suppressed||c?.membershipOverride!=null)continue;
        const row=lib.state.memberships.find(x=>x.communityId===community.id&&root(x.characterId)===match.characterId);
        if(row&&row.role!==r.role.trim()){row.role=text(r.role,L.shortText,true);changed=true;}
    }
    if(changed)lib.state.revision++;
    return normalizeCharacterLibrary(lib);
}
