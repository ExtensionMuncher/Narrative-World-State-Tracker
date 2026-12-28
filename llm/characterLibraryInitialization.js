// INIT-CP4: isolated historical discovery, using existing stable-ID admission
// and the native paired carrier. Ordinary cadence authority remains unchanged.
import { prepareInitializationEvidence, applyCharacterProposals, initializationAliasEvidence, profilePrompt } from './characterLibraryProposals.js?v=1.4.6';
import { projectLegacyIdentitySources, seedLegacyCharacterBundle } from '../data/characterLibraryPersistence.js?v=1.4.6';
import { listCharacterProfiles } from '../data/characterLibrary.js?v=1.4.6';
import { identityComparisonKeys } from '../data/characterLibraryAliases.js?v=1.4.6';
import { nameKey, CHARACTER_LIMITS, record } from '../data/characterLibrarySchema.js?v=1.4.6';
import { automaticIndividual, rosterLabels } from '../data/characterIdentityAdmission.js?v=1.4.6';
import { maintainCommunityIdentities, hasAuthoritativeMembershipRole, applyAutomaticMembershipRoles, communityAutomatic } from '../data/communityMembership.js?v=1.4.6';
import { makePrivateProjectionFilter } from '../data/rumorPrivacy.js?v=1.4.6';

export const DISCOVERY_PROMPT = `Initialize Character Library from historical narrative evidence only. Dedicated discovery: inspect Narration AND Dialogs, including attributed speakers. An attributable public speaker establishes that individual's presence, not the truth of their utterance. Never infer facts about named third parties from dialogue, role labels, private thoughts, secrets, rumors, hypotheticals, invented background/filler or crowds. Use complete exact supplied quotes and refs; do not reconstruct text. Identify distinct named individuals or genuinely recurring unnamed individuals (two independent observations). Return only JSON:
{"characterProposals":[{"id":null,"name":"Mara Ives","identityKind":"individual","field":"identity","value":"Mara Ives","ref":"M1","quote":"Mara Ives said, \\"Hello.\\""},{"id":null,"name":"Mara Ives","field":"alias","value":"Mara","ref":"M2","quote":"Mara Ives is also known as Mara."}],"affiliations":[{"name":"Mara Ives","communityId":"existing community ID","role":"captain","ref":"M3","quote":"Mara Ives is the captain of Harbor Guild."}]}
For existing profiles use their offered ID for aliases; null for a newly discovered canonical identity. Only explicit same-person alias evidence (plain narration or a public speaker explicitly stating their own alias, e.g. Mara said, "I go by Silver."), not inferred nicknames or third-party guesses. Use one identity per person; do not register explicit aliases as separate people. For recurring unnamed individuals include secondRef and secondQuote. Affiliations must be explicit full narrator-established membership or title, not co-occurrence, speech claims, past roles or speculation; only existing community IDs. Do not invent communities, susceptibility, other profile fields, or alter manual choices. Return empty arrays if unsupported. Up to 32 character proposals and 32 affiliations per response.`;

// Secret titles can be a person's name. A public identity is not itself a
// private fact. Keep all substantive private text in the public filter.
export const discoveryNotebook=notebook=>({...notebook,secrets:(notebook?.secrets??[]).map(s=>{
    const title=String(s?.title??'');
    const nameTitle=/^\p{Lu}[\p{L}’'\-]*(?: \p{Lu}[\p{L}’'\-]*){0,2}$/u.test(title)&&automaticIndividual(title);
    return nameTitle?{...s,title:undefined}:s;
})});
export async function discoveryChunks(messages,library,sources,rumor,offset=0){
    const notebook=discoveryNotebook(sources.notebook),safe=makePrivateProjectionFilter(notebook);
    const projection=projectLegacyIdentitySources({...sources,notebook});
    const chunks=[];
    for(let start=0;start<messages.length;){
        let end=start, chars=0;
        while(end<messages.length&&end-start<60){
            const length=String(messages[end]?.mes??'').length;
            if(end>start&&chars+length>20000)break;
            chars+=length;end++;
        }
        const slice=messages.slice(start,end);
        const table=await prepareInitializationEvidence(slice,offset+start);
        start=end;
        // Keep provenance table object (its weak-map authority is not serializable).
        const evidence=Object.entries(table).flatMap(([ref,quotes])=>Object.keys(quotes).filter(q=>safe(q)&&rumor(q)).map(quote=>({ref,quote})));
        if(!evidence.length)continue;
        const profiles=profilePrompt(library,projection,slice,t=>safe(t)&&rumor(t));
        const communities=(sources.communities??[]).filter(c=>safe(c.name)&&rumor(c.name)).map(c=>({id:c.id,name:c.name}));
        chunks.push({table,messages:slice,profiles,prompt:JSON.stringify({evidence,existingProfiles:profiles,communities})});
    }
    return chunks;
}
export function parseDiscovery(reply){
    try{
        const text=String(reply??'').trim().replace(/^\x60\x60\x60(?:json)?\s*|\s*\x60\x60\x60$/gi,'');
        const result=JSON.parse(text);
        if(!Array.isArray(result?.characterProposals)||!Array.isArray(result?.affiliations)||result.characterProposals.length>32||result.affiliations.length>32)return null;
        return result;
    }catch{return null;}
}
export function applyDiscovery(previous,sources,chunks,rumor,{idFactory}={}){
    const notebook=discoveryNotebook(sources.notebook),safe=makePrivateProjectionFilter(notebook);
    const allowed=t=>safe(t)&&rumor(t);
    let communities=JSON.parse(JSON.stringify(sources.communities??[]));
    const projectionFor=()=>projectLegacyIdentitySources({...sources,communities,notebook});
    let projection=projectionFor();
    let library=previous.initialized?previous.library:seedLegacyCharacterBundle(previous.library,{...sources,notebook},idFactory?{idFactory}:{}).library;
    const day=sources.worldState?.currentDay?.elapsedStoryDays??0;
    const original=JSON.stringify(library);
    const profileList=()=>listCharacterProfiles(library,{aliasProjection:projection,includeSuppressed:true});
    const find=name=>{const hits=profileList().filter(p=>nameKey(p.displayName)===nameKey(name));return hits.length===1?hits[0]:null;};
    const authority=(row,chunk)=>{
        if(!row||typeof row.name!=='string'||typeof row.role!=='string'||typeof row.quote!=='string'||typeof row.ref!=='string'||!Object.hasOwn(chunk.table,row.ref)||!Object.hasOwn(chunk.table[row.ref],row.quote)||!automaticIndividual(row.name)||!allowed(row.name)||!allowed(row.role)||!allowed(row.quote))return null;
        const c=communities.find(c=>c.id===row.communityId);
        if(!c||!allowed(c.name)||!hasAuthoritativeMembershipRole({...row,evidence:row.quote},c,chunk.messages))return null;
        return c;
    };
    const identities=chunks.flatMap(chunk=>chunk.result.characterProposals.filter(r=>r?.field==='identity').map(row=>({row,chunk})));
    const aliases=chunks.flatMap(chunk=>chunk.result.characterProposals.filter(r=>r?.field==='alias').map(row=>({row,chunk})));
    const affiliations=chunks.flatMap(chunk=>chunk.result.affiliations.map(row=>({row,chunk})));
    // CP4-R1: identity admission and alias ownership are separate stages.
    // Sort by source coordinates, not provider or chunk arrival order.
    const compare=(a,b)=>a<b?-1:a>b?1:0;
    const refNumber=ref=>typeof ref==='string'&&/^M[0-9]+$/.test(ref)?Number(ref.slice(1)):Number.MAX_SAFE_INTEGER;
    const rowOrder=(a,b)=>refNumber(a.row.ref)-refNumber(b.row.ref)||
        compare(JSON.stringify([a.row.name,a.row.value,a.row.id,a.row.quote,a.row.secondRef,a.row.secondQuote]),JSON.stringify([b.row.name,b.row.value,b.row.id,b.row.quote,b.row.secondRef,b.row.secondQuote]));
    const confirmed=new Set(),created=new Set();
    let accepted=0,held=0;
    const trial=(base,row,chunk,ids=[])=>applyCharacterProposals(base,[row],{day,projection,table:chunk.table,notebook,blacklist:sources.aliasBlacklist??[],communities,rumor,offeredIds:ids,initialization:true,...(idFactory?{idFactory}:{}),
        membershipEvidence:r=>affiliations.some(a=>a.chunk===chunk&&a.row.name===r.name&&a.row.ref===r.ref&&a.row.quote===r.quote&&authority(a.row,chunk))});
    const admit=({row,chunk})=>{
        if(typeof row.name!=='string'||find(row.name))return;
        const result=trial(library,row,chunk);
        library=result.library;accepted+=result.accepted;held+=result.held;
        if(result.accepted){const p=find(row.name);if(p){created.add(p.characterId);confirmed.add(p.characterId);}}
    };
    // A validated affiliation can itself establish a named individual. Keep
    // it independent of alias claims, even if another character claims its label.
    const affiliationNames=new Set();
    for(const {row,chunk} of affiliations)if(authority(row,chunk)){
        affiliationNames.add(nameKey(row.name));
        identities.push({row:{id:null,name:row.name,value:row.name,field:'identity',identityKind:'individual',ref:row.ref,quote:row.quote},chunk});
    }
    const evidenced=aliases.filter(({row,chunk})=>{
        try{
            record(row,['id','name','field','value','ref','quote','secondRef','secondQuote','identityKind'],'alias claim');
            return (row.id===null||typeof row.id==='string')&&typeof row.name==='string'&&row.name.trim()===row.name&&row.name.length<=CHARACTER_LIMITS.name&&
                typeof row.value==='string'&&row.value.trim()===row.value&&row.value.length<=CHARACTER_LIMITS.name&&
                identityComparisonKeys(row.value).length>0&&initializationAliasEvidence(row,chunk.table)&&allowed(row.quote)&&allowed(row.name)&&allowed(row.value);
        }catch{return false;}
    });
    const canonical=new Set(evidenced.map(({row})=>nameKey(row.name)));
    const deferred=[];
    identities.sort((a,b)=>Number(canonical.has(nameKey(b.row.name)))-Number(canonical.has(nameKey(a.row.name)))||rowOrder(a,b));
    for(const item of identities){
        const {row}=item,key=nameKey(row.name);
        // A later mention of an explicitly introduced alias is not by itself
        // a second person. Defer only exact labels; prior independent name
        // evidence, a competing canonical claimant, or affiliation is retained.
        // Nothing is discarded until a particular alias has survived planning.
        if(!canonical.has(key)&&!affiliationNames.has(key)&&evidenced.some(a=>nameKey(a.row.value)===key&&refNumber(a.row.ref)<refNumber(row.ref))){
            deferred.push(item);continue;
        }
        admit(item);
    }
    const aliasOrder=(a,b)=>compare(nameKey(a.row.value),nameKey(b.row.value))||compare(nameKey(a.row.name),nameKey(b.row.name))||rowOrder(a,b);
    aliases.sort(aliasOrder);
    function planAliases(){
        const base=library,claims=[],index=new Map();
        const profiles=profileList();
        const ownerFor=(row,chunk)=>{
            if(row.id===null)return find(row.name);
            if(!chunk.profiles.some(p=>p.id===row.id))return null;
            // The offered label may be an explicitly authored alias, not
            // the display name. Use the stable ID; the shared proposal guard
            // verifies exact label authority and rejects competing anchors.
            return profiles.find(p=>p.characterId===row.id&&
                [p.displayName,...p.aliases.filter(a=>a.origin!=='automatic').map(a=>a.name)].some(n=>nameKey(n)===nameKey(row.name)))??null;
        };
        for(const {row,chunk} of aliases){
            if(typeof row.name!=='string')continue;
            const p=ownerFor(row,chunk);if(!p)continue;
            const ids=chunk.profiles.map(x=>x.id);
            if(created.has(p.characterId))ids.push(p.characterId);
            const resolved=row.id===null&&created.has(p.characterId)?{...row,id:p.characterId}:row;
            // The original guard remains the sole admission authority. Its
            // candidate mutation is private and discarded, so every candidate
            // is judged against exactly the same pre-alias library.
            if(!trial(base,resolved,chunk,ids).accepted)continue;
            const keys=identityComparisonKeys(resolved.value);
            const claim={row:resolved,chunk,ids,owner:p.characterId,keys};
            claims.push(claim);
            for(const key of keys){
                if(!index.has(key))index.set(key,new Set());
                index.get(key).add(p.characterId);
            }
        }
        // Suppressed/locked/manual-edited identities cannot receive automatic
        // updates. Their independently evidenced claim can still be a reason
        // not to grant a new exclusive owner (never resurrect the profile).
        for(const {row,chunk} of evidenced){
            const p=ownerFor(row,chunk);
            if(!p||(!p.suppressed&&!p.locked&&!base.controls.entries.find(c=>c.characterId===p.characterId)?.aliasListEdited))continue;
            if(row.id!==null&&(row.id!==p.characterId||!chunk.profiles.some(x=>x.id===row.id)))continue;
            for(const key of identityComparisonKeys(row.value)){
                if(!index.has(key))index.set(key,new Set());
                index.get(key).add(p.characterId);
            }
        }
        let next=base,added=0;
        const admitted=new Set(),seenByOwner=new Map();
        for(const claim of claims){
            if(claim.keys.some(k=>index.get(k).size>1))continue;
            const seen=seenByOwner.get(claim.owner)??new Set();
            if(claim.keys.some(k=>seen.has(k)))continue;
            const result=trial(next,claim.row,claim.chunk,claim.ids);
            if(!result.accepted)continue;
            next=result.library;added++;
            for(const key of claim.keys)seen.add(key);
            seenByOwner.set(claim.owner,seen);
            admitted.add(nameKey(claim.row.value));
        }
        return {library:next,added,admitted};
    }
    // Restore deferred identity candidates for every alias that failed (including
    // conflicts, invalid ID/evidence, or capacity). Replan against the expanded
    // canonical set before committing any alias; each pass consumes deferred
    // rows, so this terminates without provider retries or native writes.
    let plan=planAliases(),pending=deferred;
    while(pending.length){
        const restore=pending.filter(({row})=>!plan.admitted.has(nameKey(row.name)));
        if(!restore.length)break;
        const restored=new Set(restore);
        pending=pending.filter(item=>!restored.has(item));
        for(const item of restore)admit(item);
        plan=planAliases();
    }
    library=plan.library;accepted+=plan.added;held+=aliases.length-plan.added;
    // Reconcile only new evidence-confirmed identities and positive scoped
    // affiliations. Never delete roster text or replace an existing title.
    if(communityAutomatic(library)&&!library.state.rosterRewindHold){
        if(confirmed.size)library=maintainCommunityIdentities(library,communities.filter(c=>!c.locked),projection,{day,upgrade:true,bindIds:confirmed});
        for(const {row,chunk} of affiliations){
            const c=authority(row,chunk),p=c&&find(row.name);
            if(!c||c.locked||!p||p.locked||p.suppressed)continue;
            const control=library.controls.entries.find(x=>x.characterId===p.characterId);
            if(control?.membershipOverride!=null||p.affiliations.some(a=>a.communityId===c.id&&nameKey(a.role)!=='member'))continue;
            const old=c.members;
            if(!rosterLabels(old).some(n=>nameKey(n)===nameKey(row.name)))c.members=[old,row.name].filter(Boolean).join(', ');
            if(c.members.length>12000){c.members=old;continue;}
            const nextProjection=projectionFor();
            let next=maintainCommunityIdentities(library,[c],nextProjection,{day,upgrade:true,bindIds:new Set([p.characterId])});
            if(!listCharacterProfiles(next,{aliasProjection:nextProjection}).find(x=>x.characterId===p.characterId)?.affiliations.some(a=>a.communityId===c.id)){c.members=old;continue;}
            if(row.role.length<=CHARACTER_LIMITS.shortText)next=applyAutomaticMembershipRoles(next,c,nextProjection,[{...row,evidence:row.quote}],notebook,chunk.messages);
            library=next;projection=nextProjection;
        }
    }
    return {library,communities,accepted,held,changed:!previous.initialized||JSON.stringify(library)!==original||JSON.stringify(communities)!==JSON.stringify(sources.communities??[])};
}
