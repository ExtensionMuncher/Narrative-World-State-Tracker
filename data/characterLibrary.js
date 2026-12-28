import { individualMemberLabels, rosterLabels } from './characterIdentityAdmission.js?v=1.4.6';
// Character Library pure transaction core. All functions return detached
// candidates; no storage, chat, DOM, scanner, or model access in CL1.
import {
    CHARACTER_LIMITS as L, SUSCEPTIBILITY, PROFILE_FIELDS, own, invalid, capacity, clone,
    nameKey, text, opaqueId, newCharacterId, aliases, normalizeFields, normalizePermissions,
    memberships, storyDay, record, defaultProfileControl,
    defaultCharacterLibraryState, defaultCharacterLibraryControls,
    normalizeCharacterLibraryState, normalizeCharacterLibraryControls,
} from './characterLibrarySchema.js?v=1.4.6';
import { toCanonicalId, aliasOverlapMatch } from './aliasRegistryCore.js?v=1.4.6';
import { identityComparisonKeys, declaredOwnerKeys, explicitProfileOwnership } from './characterLibraryAliases.js?v=1.4.6';

const unique = values => [...new Map(values.map(v=>[nameKey(v),v])).values()];
const same = (a,b) => JSON.stringify(a) === JSON.stringify(b);
const EMPTY_FIELDS = Object.freeze({role:'unknown',age:null,ageClass:'unknown',overview:'',
    portrait:'',occupation:'',abilities:[],reputation:'',availability:'unknown',attributes:[],resistance:[],exposureTags:[]});

export function emptyCharacterLibrary() {
    return {state:defaultCharacterLibraryState(),controls:defaultCharacterLibraryControls()};
}
function rootOf(controls,id) {
    opaqueId(id);
    const map=new Map(controls.redirects.map(r=>[r.from,r.to]));
    const seen=new Set();let current=id;
    while(map.has(current)){
        if(seen.has(current)) invalid('Character Library redirect cycle.');
        seen.add(current);current=map.get(current);
    }
    return current;
}
function roots(library) {
    return [...new Set([...library.state.profiles.map(p=>p.characterId),
        ...library.controls.entries.filter(c=>c.manualCreated).map(c=>c.characterId)]
        .map(id=>rootOf(library.controls,id)))];
}
function allIds(library){
    return new Set([...library.state.profiles.map(p=>p.characterId),
        ...library.controls.entries.map(c=>c.characterId),
        ...library.controls.redirects.flatMap(r=>[r.from,r.to])]);
}
function getControl(library,id){
    return library.controls.entries.find(c=>c.characterId===id)??defaultProfileControl(id);
}
// A manual identity declaration or a dedicated admission attestation is
// required. Ordinary legacy/scanner provenance and capitalization are not proof.
function individualAuthority(control,autos){
    return control.manualCreated||control.individualConfirmed===true||own(control.overrides,'displayName')||
        (control.membershipOverride?.length>0)||autos.some(r=>r.provenance.individualAdmission);
}
function automaticRecords(library,id,day=null){
    return library.state.profiles.filter(p=>rootOf(library.controls,p.characterId)===id &&
        (day===null||p.lastMeaningfulUpdateDay===null||p.lastMeaningfulUpdateDay<=day))
        .sort((a,b)=>Number(b.characterId===id)-Number(a.characterId===id)||a.characterId.localeCompare(b.characterId));
}
function readOptions(library,options={}){
    if(options.day!==undefined&&options.day!==null)storyDay(options.day);
    if(!options.aliasProjection||options.day!==undefined&&options.day!==null)return {...options,aliasProjection:null,projectedIndex:null};
    const anchors=new Map(),baseProfiles=new Map();
    for(const id of roots(library)){
        const control=getControl(library,id);
        const base=getProfileInternal(library,id,{includeSuppressed:true});
        if(base)baseProfiles.set(id,base);
        const names=[control.overrides.displayName,...automaticRecords(library,id).map(r=>r.fields.displayName)].filter(Boolean);
        for(const n of names){const key=nameKey(n),ids=anchors.get(key)??new Set();ids.add(id);anchors.set(key,ids);}
    }
    const index=new Map(),mappedOwners=new Map();
    for(const candidate of options.aliasProjection.candidates){
        const names=[candidate.displayName,...candidate.manualAliases].map(nameKey);
        const ids=new Set(names.flatMap(n=>[...(anchors.get(n)??[])]));
        if(ids.size!==1)continue;
        const id=[...ids][0],base=baseProfiles.get(id);
        if(!base||base.suppressed)continue;
        const ownership=explicitProfileOwnership(options.aliasProjection,base);
        if(ownership.conflicted||candidate.ownerKey&&ownership.owners.size&&!ownership.owners.has(candidate.ownerKey))continue;
        if(candidate.ownerKey){const keys=mappedOwners.get(id)??new Set();keys.add(candidate.ownerKey);mappedOwners.set(id,keys);}
        const byAnchor=index.get(id)??new Map();
        for(const n of names){const rows=byAnchor.get(n)??[];rows.push(candidate);byAnchor.set(n,rows);}
        index.set(id,byAnchor);
    }
    for(const [id,keys] of mappedOwners)if(keys.size>1)index.delete(id);
    return {...options,projectedIndex:index};
}
function projectedCandidate(index,id,anchor){
    const matching=index?.get(id)?.get(nameKey(anchor))??[];
    return matching.length===1?matching[0]:null;
}
function getProfileInternal(library,id,{includeSuppressed=false,day=null,aliasProjection=null,projectedIndex=null,legacyBlacklist=[],allowUnverified=false}={}){
    // Never use a live compatibility source set for a historical read.
    if(day!==null){aliasProjection=null;projectedIndex=null;}
    id=rootOf(library.controls,id);
    const control=getControl(library,id), autos=automaticRecords(library,id,day);
    if (!autos.length&&!control.manualCreated) return null;
    if (control.suppressed&&!includeSuppressed) return null;
    const autoFields={};
    // Redirected source only fills holes. Target automatic fields take precedence.
    for(const p of autos)for(const key of PROFILE_FIELDS)if(!own(autoFields,key)&&own(p.fields,key))autoFields[key]=clone(p.fields[key]);
    const fields={...clone(EMPTY_FIELDS),...autoFields,...clone(control.overrides)};
    if(!fields.displayName) return null;
    // Quarantine conclusively malformed/collective legacy auto rows from live
    // projections without deleting IDs, controls, or historical facts.
    if(day===null&&!allowUnverified&&!individualAuthority(control,autos))return null;
    const autoManual = [], autoNames=[];
    for(const p of autos){
        const currentCandidate=projectedCandidate(projectedIndex,id,p.fields.displayName);
        const blacklisted=p.provenance.source==='legacy'&&legacyBlacklist.some(b=>
            aliasOverlapMatch(b,toCanonicalId(p.fields.displayName),[p.fields.displayName,...p.automaticAliases])||
            nameKey(b?.display)===nameKey(p.fields.displayName));
        if (p.provenance.source==='legacy' && aliasProjection!==null) {
            // Live compatibility reads honor the current legacy resolver and
            // blacklist. Missing/ambiguous legacy groups yield no alias claims.
            if(currentCandidate){
                autoNames.push(...currentCandidate.automaticAliases);
                autoManual.push(...currentCandidate.manualAliases,...(currentCandidate.source==='manual_identity'?[currentCandidate.displayName]:[]));
            }
        } else if(!blacklisted){
            autoNames.push(...p.automaticAliases);
            if(currentCandidate?.source==='manual_identity'){autoManual.push(...currentCandidate.manualAliases,currentCandidate.displayName);autoNames.push(...currentCandidate.automaticAliases);}
        }
        if(!blacklisted)autoNames.push(...(p.discoveredAliases??[]));
        // The previous automatic display is a historical identity anchor.
        if(nameKey(p.fields.displayName)!==nameKey(fields.displayName) &&
            (p.provenance.source!=='legacy'||!blacklisted&&(aliasProjection===null||currentCandidate)))autoNames.push(p.fields.displayName);
    }
    // Manually-created profiles may have explicit legacy aliases, but a
    // candidate matched only by a short alias is not an identity binding.
    if(aliasProjection!==null && !autos.length){
        const match=projectedCandidate(projectedIndex,id,fields.displayName);
        if(match){autoNames.push(...match.automaticAliases);autoManual.push(...match.manualAliases,...(match.source==='manual_identity'?[match.displayName]:[]));}
    }
    const suppressedKeys = new Set(control.suppressedAutomaticAliases.map(nameKey));
    const seen=new Set([nameKey(fields.displayName)]);
    const effective=[];
    const add=(values,origin)=>{for(const name of values){
        const key=nameKey(name);if(seen.has(key))continue;
        if(origin==='automatic'&&suppressedKeys.has(key))continue;
        seen.add(key);effective.push({name,origin});
    }};
    add(control.manualAliases,'manual');
    // A comma-list edit is an authoritative profile-local alias list, including an empty list.
    // Legacy registry records remain intact for their own consumers.
    if(!control.aliasListEdited){add(autoManual,'legacy_manual');add(autoNames,'automatic');}
    if(effective.length>L.aliases)capacity('Effective profile alias capacity exceeded. Resolve aliases before continuing.');
    const related = new Map();
    for (const row of library.state.memberships.filter(r=>autos.some(p=>p.characterId===r.characterId))) {
        if(!related.has(row.communityId)||row.characterId===id)related.set(row.communityId,{communityId:row.communityId,role:row.role});
    }
    const affiliations=control.membershipOverride!==null?clone(control.membershipOverride):[...related.values()];
    if(affiliations.length>L.memberships)capacity('Effective profile membership capacity exceeded.');
    const meaningfulDays=[...autos.map(p=>p.lastMeaningfulUpdateDay),control.lastMeaningfulUpdateDay].filter(x=>x!==null);
    return {characterId:id,...fields,aliases:effective,affiliations,
        locked:control.locked,suppressed:control.suppressed,permissions:clone(control.permissions),
        lastMeaningfulUpdateDay:meaningfulDays.length?Math.max(...meaningfulDays):null,
        fieldOrigins:Object.fromEntries(PROFILE_FIELDS.filter(k=>own(control.overrides,k)||own(autoFields,k))
            .map(k=>[k,own(control.overrides,k)?'manual':'automatic'])),
        provenance:autos.map(p=>({characterId:p.characterId,...clone(p.provenance)}))};
}
export function normalizeCharacterLibrary(value=emptyCharacterLibrary()){
    record(value,['state','controls'],'library');
    if(!own(value,'state')||!own(value,'controls'))invalid('Incomplete Character Library bundle.');
    const library={state:normalizeCharacterLibraryState(value.state),controls:normalizeCharacterLibraryControls(value.controls)};
    if(allIds(library).size>L.durableIds)capacity('Character Library retained identity capacity exceeded; explicit user cleanup required.');
    if(roots(library).length>L.profiles)capacity('Character Library profile capacity exceeded.');
    // Redirected controls are never effective: manual merge consolidates them.
    const redirected=new Set(library.controls.redirects.map(r=>r.from));
    if(library.controls.entries.some(c=>redirected.has(c.characterId)))invalid('Redirected identity retains conflicting controls.');
    // Manual Targeted state can survive rewind before automatic discovery; its ID
    // must still be anchored by an existing control or a retained known ID.
    const ids=allIds(library);
    if(library.controls.targeted.some(s=>!ids.has(s.characterId)))invalid('Unknown manual Targeted character.');
    for(const id of roots(library))getProfileInternal(library,id,{includeSuppressed:true});
    return library;
}
function nextRevision(value){if(value>=Number.MAX_SAFE_INTEGER)capacity('Character Library revision capacity exceeded.');return value+1;}
function updateControl(library,control,day=null){
    if(day!==null)control.lastMeaningfulUpdateDay=storyDay(day);
    control.revision=nextRevision(control.revision);
    const i=library.controls.entries.findIndex(c=>c.characterId===control.characterId);
    if(i<0)library.controls.entries.push(control);else library.controls.entries[i]=control;
    library.controls.revision=nextRevision(library.controls.revision);
    return normalizeCharacterLibrary(library);
}
function currentRequired(library,id){
    const profile=getProfileInternal(library,id);
    if(!profile)invalid('Character Library profile is missing or suppressed.');
    return profile;
}
export function resolveCharacterId(value,id){
    return rootOf(normalizeCharacterLibrary(value).controls,id);
}
export function getCharacterProfile(value,id,options={}){
    if(options.day!==undefined&&options.day!==null)storyDay(options.day);
    const lib=normalizeCharacterLibrary(value);return getProfileInternal(lib,id,readOptions(lib,options));
}
export function listCharacterProfiles(value,options={}){
    if(options.day!==undefined&&options.day!==null)storyDay(options.day);
    const library=normalizeCharacterLibrary(value);
    const prepared=readOptions(library,options);return roots(library).map(id=>getProfileInternal(library,id,prepared)).filter(Boolean);
}
export function setAutomaticProfileUpdates(value,enabled){
    if(typeof enabled!=='boolean')invalid('Invalid automatic maintenance setting.');
    const lib=normalizeCharacterLibrary(value);
    if(lib.controls.automatic===enabled)return lib;
    lib.controls.automatic=enabled;lib.controls.revision=nextRevision(lib.controls.revision);
    return normalizeCharacterLibrary(lib);
}
function checkId(library,idFactory){
    const id=opaqueId(idFactory());
    if(allIds(library).has(id))invalid('Character ID collision.');
    return id;
}
/** User action, independently of automatic mode. Same-name people receive
 * different IDs and remain ambiguous in lookups, never silently merged. */
export function createCharacter(value,fields,options={}){
    const lib=normalizeCharacterLibrary(value);
    const overrides=normalizeFields(fields);
    if(!overrides.displayName)invalid('Character requires a name.');
    const id=checkId(lib,options.idFactory??newCharacterId);
    const control=defaultProfileControl(id);
    control.manualCreated=true;control.overrides=overrides;
    control.manualAliases=aliases(options.manualAliases??[]);
    control.permissions=normalizePermissions(options.permissions??{});
    if(options.affiliations!==undefined)control.membershipOverride=memberships(options.affiliations);
    return {characterId:id,library:updateControl(lib,control,options.day??null)};
}
export function editCharacter(value,id,changes,options={}){
    const lib=normalizeCharacterLibrary(value),profile=currentRequired(lib,id);
    const control=getControl(lib,profile.characterId);
    record(changes,['fields','manualAliases','aliasList','permissions','affiliations','clearOverrides'],'edit');
    if(own(changes,'fields'))control.overrides={...control.overrides,...normalizeFields(changes.fields)};
    if(own(changes,'clearOverrides')){
        if(!Array.isArray(changes.clearOverrides)||changes.clearOverrides.some(k=>!PROFILE_FIELDS.includes(k)))
            invalid('Invalid override clearing request.');
        for(const k of changes.clearOverrides)delete control.overrides[k];
    }
    if(own(changes,'manualAliases'))control.manualAliases=aliases(changes.manualAliases);
    if(own(changes,'aliasList')){
        if(own(changes,'manualAliases'))invalid('Conflicting alias edits.');
        if(!Array.isArray(changes.aliasList)||changes.aliasList.some(n=>typeof n!=='string'))invalid('Invalid alias list.');
        control.manualAliases=aliases(unique(changes.aliasList.map(n=>n.trim()).filter(Boolean))).filter(n=>nameKey(n)!==nameKey(profile.displayName));
        control.aliasListEdited=true;
    }
    if(own(changes,'permissions'))control.permissions={...control.permissions,...normalizePermissions(changes.permissions)};
    if(own(changes,'affiliations'))control.membershipOverride=changes.affiliations===null?null:memberships(changes.affiliations);
    return updateControl(lib,control,options.day??null);
}
// A manual ability editor may be rebased across disjoint mutations, but never
// onto another identity or over a changed field. Compare against the exact
// captured stable ID and effective field origin at the authoritative queue head.
export function characterAbilitiesMatch(value,id,expected){
    const lib=normalizeCharacterLibrary(value),p=getProfileInternal(lib,id);
    return !!p&&p.characterId===id&&same(p.abilities,expected.abilities)&&
        (p.fieldOrigins.abilities??null)===(expected.origin??null);
}
export function editCharacterAbilities(value,id,expected,abilities,options={}){
    if(!characterAbilitiesMatch(value,id,expected))invalid('Abilities or character identity changed. Cancel and reopen this editor to review the latest values.');
    return editCharacter(value,id,{fields:{abilities}},options);
}
export function setCharacterLock(value,id,locked){
    if(typeof locked!=='boolean')invalid('Invalid lock.');
    const lib=normalizeCharacterLibrary(value),p=currentRequired(lib,id),control=getControl(lib,p.characterId);
    if(control.locked===locked)return lib;
    control.locked=locked;return updateControl(lib,control);
}
/** An exact profile-local filter, kept durable independently of timeline.
 * For legacy automatic aliases the UI must also obtain/commit the legacy
 * group blacklist plan (characterLibraryAliases.js) in CL2. */
export function suppressCharacterAutomaticAlias(value,id,alias,options={}){
    const lib=normalizeCharacterLibrary(value),p=getProfileInternal(lib,rootOf(lib.controls,id),readOptions(lib,options));
    if(!p||p.suppressed)invalid('Character profile unavailable.');
    const key=nameKey(text(alias,L.name,true));
    if(!p.aliases.some(a=>a.origin==='automatic'&&nameKey(a.name)===key))invalid('Not an effective automatic alias.');
    const control=getControl(lib,p.characterId);
    control.suppressedAutomaticAliases=unique([...control.suppressedAutomaticAliases,alias.trim()]);
    return updateControl(lib,control);
}
export function restoreCharacterAutomaticAlias(value,id,alias){
    const lib=normalizeCharacterLibrary(value),p=currentRequired(lib,id),control=getControl(lib,p.characterId);
    const key=nameKey(text(alias,L.name,true));
    control.suppressedAutomaticAliases=control.suppressedAutomaticAliases.filter(n=>nameKey(n)!==key);
    return updateControl(lib,control);
}
export function deleteCharacter(value,id,options={}){
    const lib=normalizeCharacterLibrary(value),p=getProfileInternal(lib,id,readOptions(lib,options));
    if(!p||p.suppressed)invalid('Character profile unavailable.');
    const control=getControl(lib,p.characterId);
    // Store full identity anchors, not derived short aliases: suppressing a
    // common surname must not suppress an unrelated future person.
    control.suppressionNames=unique([...control.suppressionNames,p.displayName,
        ...automaticRecords(lib,p.characterId).flatMap(a=>[a.fields.displayName,...(a.discoveredAliases??[])]),...control.manualAliases,
        ...p.aliases.filter(a=>a.origin==='legacy_manual').map(a=>a.name)]);
    control.individualConfirmed=true;control.suppressed=true;return updateControl(lib,control);
}
export function restoreCharacter(value,id){
    const lib=normalizeCharacterLibrary(value),root=rootOf(lib.controls,id),control=getControl(lib,root);
    if(!control.suppressed)invalid('Character is not suppressed.');
    control.suppressed=false;
    return updateControl(lib,control);
}
/** Management-only visible suppression records; not consumed by shared readers. */
export function listSuppressedCharacters(value){
    const lib=normalizeCharacterLibrary(value);
    return lib.controls.entries.filter(c=>c.suppressed).filter(c=>{
        if(c.manualCreated||own(c.overrides,'displayName'))return true;
        return individualAuthority(c,automaticRecords(lib,c.characterId));
    }).map(c=>{
        const p=getProfileInternal(lib,c.characterId,{includeSuppressed:true});
        return {characterId:c.characterId,displayName:p?.displayName??c.suppressionNames[0]??null,profileAvailable:!!p};
    });
}
/** No fuzzy lookup, no first-match collision overwrite. Report all claims. */
export function resolveCharacterName(value,label,options={}){
    const key=nameKey(label);
    if(!key)return {status:'unresolved',characterIds:[]};
    const matches=listCharacterProfiles(value,options).filter(p=>[p.displayName,...p.aliases.map(a=>a.name)].some(n=>nameKey(n)===key));
    const characterIds=matches.map(p=>p.characterId);
    if(options.day==null&&options.aliasProjection?.identityClaims){
        const projection=options.aliasProjection,owners=declaredOwnerKeys(projection,label);
        if(owners.size>1||matches.some(p=>explicitProfileOwnership(projection,p).conflicted))
            return {status:'ambiguous',characterIds};
        if(owners.size===1){
            const owner=[...owners][0],candidate=projection.candidates.find(c=>c.ownerKey===owner);
            if(!candidate||identityComparisonKeys(label).some(k=>(projection.heldIdentityKeys??[]).includes(k)))
                return {status:'unresolved',characterIds:[]};
            if(matches.some(p=>!explicitProfileOwnership(projection,p).owners.has(owner)))return {status:'ambiguous',characterIds};
        }
    }
    return {status:matches.length===1?'resolved':matches.length?'ambiguous':'unresolved',characterIds,
        ...(matches.length===1?{characterId:characterIds[0]}:{})};
}
export function referenceCharacter(value,id,options={}){
    const profile=getCharacterProfile(value,id,options);
    return profile?{characterId:profile.characterId,displayName:profile.displayName,role:profile.role}:null;
}
/** A historical record keeps its own display snapshot if the profile is
 * suppressed, gone before rewind, or unresolved. No destructive rewrite. */
export function resolveCharacterReference(value,ref,options={}){
    record(ref,['characterId','displaySnapshot'],'reference');
    const displaySnapshot=text(ref.displaySnapshot,L.name,true);
    if(ref.characterId===null)return {characterId:null,displayName:displaySnapshot,resolved:false};
    const lib=normalizeCharacterLibrary(value),id=rootOf(lib.controls,ref.characterId);
    const p=getProfileInternal(lib,id,readOptions(lib,options));
    return {characterId:id,displayName:p?.displayName??displaySnapshot,resolved:!!p};
}
export function resolveLegacyCommunityMembers(value,members,options={}){
    const raw=individualMemberLabels(members);
    return raw.map(displayName=>{
        const resolved=resolveCharacterName(value,displayName,options);
        return {displayName,characterId:resolved.status==='resolved'?resolved.characterId:null,status:resolved.status};
    });
}
export function projectCommunityCharacters(value,communityId,options={}){
    opaqueId(communityId);
    return listCharacterProfiles(value,options).flatMap(p=>p.affiliations.filter(m=>m.communityId===communityId)
        .map(m=>({characterId:p.characterId,displayName:p.displayName,role:p.role,membershipRole:m.role})));
}
function permissionMerge(target,source){
    const out={};
    for(const key of ['eligible','injury','temporaryInjury','permanentInjury','death']){
        const a=target[key],b=source[key];
        if(a===false||b===false)out[key]=false;
        else if(a===true||b===true)out[key]=true;
        else if(a===null||b===null)out[key]=null;
    }
    return out;
}
function membershipUnion(target,source){
    return target===null&&source===null?null:[...new Map([...(source??[]),...(target??[])].map(m=>[m.communityId,m])).values()];
}
function mergeResult(lib,from,to,options={}){
    const source=getControl(lib,from),target=getControl(lib,to);
    const oldTargetName=target.overrides.displayName,oldSourceName=source.overrides.displayName;
    const merged={...target,manualCreated:target.manualCreated||source.manualCreated,
        ...((target.individualConfirmed||source.individualConfirmed)?{individualConfirmed:true}:{}),
        overrides:{...source.overrides,...target.overrides},
        manualAliases:unique([...target.manualAliases,...source.manualAliases,
            ...(oldSourceName&&oldTargetName&&nameKey(oldSourceName)!==nameKey(oldTargetName)?[oldSourceName]:[])]),
        suppressedAutomaticAliases:unique([...target.suppressedAutomaticAliases,...source.suppressedAutomaticAliases]),
        suppressionNames:unique([...target.suppressionNames,...source.suppressionNames]),
        locked:target.locked||source.locked,
        ...((target.targetedOverrides||source.targetedOverrides)?{targetedOverrides:unique([...(target.targetedOverrides??[]),...(source.targetedOverrides??[])])}:{}),permissions:permissionMerge(target.permissions,source.permissions),
        membershipOverride:membershipUnion(target.membershipOverride,source.membershipOverride),
        lastMeaningfulUpdateDay:[target.lastMeaningfulUpdateDay,source.lastMeaningfulUpdateDay].filter(x=>x!==null).reduce((a,b)=>a===null?b:Math.max(a,b),null),
        revision:nextRevision(target.revision)};
    // If the target is purely automatic, do not let the source's name
    // accidentally rename it. An explicitly created source remains durable.
    if(!oldTargetName&&oldSourceName){
        const p=getProfileInternal(lib,to);
        merged.overrides.displayName=p.displayName;
        if(nameKey(oldSourceName)!==nameKey(p.displayName))merged.manualAliases=unique([...merged.manualAliases,oldSourceName]);
    }
    if(source.aliasListEdited||target.aliasListEdited){
        const prepared=readOptions(lib,options);
        const a=getProfileInternal(lib,from,prepared),b=getProfileInternal(lib,to,prepared);
        merged.aliasListEdited=true;
        merged.manualAliases=unique([...b.aliases.map(x=>x.name),...a.aliases.map(x=>x.name),a.displayName]).filter(n=>nameKey(n)!==nameKey(b.displayName));
    }
    // No copy of automatic facts into durable overrides, except the explicitly
    // user-selected target identity label above when merging a manual identity.
    lib.controls.entries=lib.controls.entries.filter(c=>c.characterId!==from&&c.characterId!==to);
    lib.controls.entries.push(merged);
    lib.controls.redirects=lib.controls.redirects.map(r=>r.to===from?{from:r.from,to}:r);
    lib.controls.redirects.push({from,to});
    lib.controls.revision=nextRevision(lib.controls.revision);
    return normalizeCharacterLibrary(lib);
}
export function previewCharacterMerge(value,sourceId,targetId,options={}){
    const lib=normalizeCharacterLibrary(value),prepared=readOptions(lib,options);
    const source=getProfileInternal(lib,sourceId,prepared),target=getProfileInternal(lib,targetId,prepared);
    if(!source||!target||source.suppressed||target.suppressed)invalid('Character profile is missing or suppressed.');
    if(source.characterId===target.characterId)invalid('Cannot merge an identity into itself.');
    const merged=mergeResult(normalizeCharacterLibrary(lib),source.characterId,target.characterId,options);
    const result=getProfileInternal(merged,target.characterId,readOptions(merged,options));
    return {sourceId:source.characterId,targetId:target.characterId,sourceName:source.displayName,targetName:target.displayName,
        stateRevision:lib.state.revision,controlsRevision:lib.controls.revision,
        conflicts:PROFILE_FIELDS.filter(k=>!same(source[k],target[k])).map(k=>({field:k,source:source[k],target:target[k],result:result[k]})),
        proposedAliases:clone(result.aliases),proposedAffiliations:clone(result.affiliations),
        proposedPermissions:clone(result.permissions),locked:result.locked};
}
export function mergeCharacters(value,preview,options={}){
    const lib=normalizeCharacterLibrary(value);
    if(!preview||!same(previewCharacterMerge(lib,preview.sourceId,preview.targetId,options),preview))
        invalid('Character Library merge preview is stale or invalid.');
    return mergeResult(lib,preview.sourceId,preview.targetId,options);
}
// Only recorded labels and explicit manual identity bindings are evidence.
// The projection preserves an Alias Manager group's original canonical
// label as a manual alias on rename; never inspect generated short aliases
// or legacyAliases (which also contain heuristic aliases).
function seedIdentityAnchors(candidate){
    return [candidate.displayName,...candidate.manualAliases];
}
function seedAnchorMatches(entry,exactKeys,comparisonKeys){
    return entry.suppressionNames.some(n=>exactKeys.has(nameKey(n))||
        identityComparisonKeys(n).some(k=>comparisonKeys.has(k)));
}
/** Explicit migration candidate preparation; no routine scanning or automatic
 * calls. A candidate with alias-only or multiple existing matches is review,
 * not a silent merge. Never writes legacy lists or existing community records. */
export function seedCharacterIdentities(value,projection,options={}){
    const lib=normalizeCharacterLibrary(value);
    const result={created:[],review:clone(projection.review??[])};
    const claimsByName=new Map(),exactByName=new Map(),claimsByComparison=new Map();
    const add=(index,labels,id)=>{for(const n of labels){
        const key=nameKey(n),ids=index.get(key)??new Set();ids.add(id);index.set(key,ids);
    }};
    for(const root of roots(lib)){
        const p=getProfileInternal(lib,root,{allowUnverified:true});if(!p)continue;
        const exact=[p.displayName,...automaticRecords(lib,root).map(r=>r.fields.displayName)];
        add(exactByName,exact,root);add(claimsByName,[...exact,...p.aliases.map(a=>a.name)],root);
        add(claimsByComparison,[...exact,...p.aliases.map(a=>a.name)].flatMap(identityComparisonKeys),root);
    }
    const preexistingProfiles=listCharacterProfiles(lib,{includeSuppressed:true});
    for(const c of projection.candidates){
        const displayName=text(c.displayName,L.name,true);
        const admission=c.source==='manual_identity'&&c.ownerKey?'declared':c.individualAdmission;
        if(!['declared','confirmed','observed'].includes(admission)){continue;}
        if(c.ownerKey){
            const ownerLabels=(projection.identityClaims??[]).filter(claim=>claim.ownerKey===c.ownerKey).map(claim=>claim.label);
            const ownerKeys=new Set(ownerLabels.flatMap(identityComparisonKeys));
            // An existing record carrying a shared label may be either
            // owner (or an R3 conflation). Preserve it, do not manufacture
            // additional IDs or attach either owner automatically.
            if(preexistingProfiles.some(p=>[p.displayName,...p.aliases.map(a=>a.name)].some(n=>identityComparisonKeys(n).some(k=>ownerKeys.has(k)))&&explicitProfileOwnership(projection,p).conflicted)){
                result.review.push({displayName,reason:'existing_declared_owner_collision'});continue;
            }
            if(lib.controls.entries.some(e=>e.suppressed&&e.suppressionNames.some(n=>identityComparisonKeys(n).some(k=>ownerKeys.has(k))))){
                result.review.push({displayName,reason:'profile_suppressed'});continue;
            }
        }
        const candidateAliases=aliases([...c.manualAliases,...c.automaticAliases]);
        const anchors=seedIdentityAnchors(c);
        const exactKeys=new Set(anchors.map(nameKey));
        const comparisonKeys=new Set(anchors.flatMap(identityComparisonKeys));
        if(lib.controls.entries.some(entry=>entry.suppressed&&seedAnchorMatches(entry,exactKeys,comparisonKeys))){
            result.review.push({displayName,reason:'profile_suppressed'});continue;
        }
        const claims=new Set([displayName,...candidateAliases].flatMap(n=>[
            ...(claimsByName.get(nameKey(n))??[]),
            ...identityComparisonKeys(n).flatMap(k=>[...(claimsByComparison.get(k)??[])])
        ]));
        const exact=exactByName.get(nameKey(displayName))??new Set();
        if(admission==='confirmed'&&!exact.size){
            const retained=lib.state.profiles.filter(r=>rosterLabels(r.fields.displayName).some(n=>nameKey(n)===nameKey(displayName)));
            const ids=new Set(retained.map(r=>rootOf(lib.controls,r.characterId)));
            if(ids.size===1&&[...claims].every(id=>ids.has(id))&&declaredOwnerKeys(projection,displayName).size<=1){
                const id=[...ids][0],control=getControl(lib,id);
                if(!control.suppressed&&!control.locked&&!own(control.overrides,'displayName')){
                    const row=retained.find(r=>rootOf(lib.controls,r.characterId)===id);
                    row.fields.displayName=displayName;row.provenance.individualAdmission='confirmed';row.revision=nextRevision(row.revision);
                    control.individualConfirmed=true;control.revision=nextRevision(control.revision);
                    const i=lib.controls.entries.findIndex(e=>e.characterId===id);if(i<0)lib.controls.entries.push(control);else lib.controls.entries[i]=control;
                    lib.state.revision=nextRevision(lib.state.revision);lib.controls.revision=nextRevision(lib.controls.revision);result.created.push(id);continue;
                }
            }
        }
        if(claims.size){
            if(claims.size!==1||exact.size!==1||![...exact].every(id=>claims.has(id)))result.review.push({displayName,reason:'existing_identity_collision'});
            else{
                const id=[...exact][0],control=getControl(lib,id),autos=automaticRecords(lib,id);
                // Re-attest ONLY an unambiguous exact retained identity, never allocate a duplicate.
                if(!individualAuthority(control,autos)&&!control.suppressed){
                    const row=autos.find(r=>nameKey(r.fields.displayName)===nameKey(displayName));
                    if(row){row.provenance.individualAdmission=admission;row.revision=nextRevision(row.revision);
                        lib.state.revision=nextRevision(lib.state.revision);result.created.push(id);if(admission==='confirmed'){control.individualConfirmed=true;const i=lib.controls.entries.findIndex(e=>e.characterId===id);if(i<0)lib.controls.entries.push(control);else lib.controls.entries[i]=control;control.revision=nextRevision(control.revision);lib.controls.revision=nextRevision(lib.controls.revision);}}
                }
            }
            continue;
        }
        // Existing durable orphan controls may originate on a later timeline.
        // An explicit rename/alias alone is not permission to manufacture a
        // replacement ID or reconstruct those missing historical records.
        if(lib.controls.entries.some(entry=>!entry.manualCreated&&!lib.state.profiles.some(p=>p.characterId===entry.characterId)&&
            [entry.overrides.displayName,...entry.manualAliases].filter(Boolean).some(n=>identityComparisonKeys(n).some(k=>comparisonKeys.has(k))))){
            result.review.push({displayName,reason:'retained_identity_collision'});continue;
        }
        const restored=lib.controls.entries.filter(entry=>!entry.suppressed&&!entry.manualCreated&&
            seedAnchorMatches(entry,exactKeys,comparisonKeys)&&
            !lib.state.profiles.some(p=>p.characterId===entry.characterId));
        // A normalized-only overlap is a review hold, not authority to
        // rebind an opaque ID. Exact explicit rename anchors can rebind a
        // uniquely restored identity, but conflicting anchors cannot.
        if(restored.length>1||restored.length===1&&!restored[0].suppressionNames.some(n=>exactKeys.has(nameKey(n)))){
            result.review.push({displayName,reason:'restored_identity_collision'});continue;
        }
        const characterId=restored[0]?.characterId??checkId(lib,options.idFactory??newCharacterId);
        lib.state.profiles.push({characterId,fields:{displayName,role:c.role},automaticAliases:aliases(c.automaticAliases),
            provenance:{source:'legacy',evidenceRefs:[],individualAdmission:admission},lastMeaningfulUpdateDay:options.day??null,revision:0});
        lib.state.revision=nextRevision(lib.state.revision);
        if(admission==='confirmed'){const control=getControl(lib,characterId);control.individualConfirmed=true;const i=lib.controls.entries.findIndex(e=>e.characterId===characterId);if(i<0)lib.controls.entries.push(control);else lib.controls.entries[i]=control;control.revision=nextRevision(control.revision);lib.controls.revision=nextRevision(lib.controls.revision);}
        result.created.push(characterId);add(exactByName,[displayName],characterId);add(claimsByName,[displayName,...candidateAliases],characterId);add(claimsByComparison,[displayName,...candidateAliases].flatMap(identityComparisonKeys),characterId);
    }
    return {library:normalizeCharacterLibrary(lib),...result};
}
/** Risk receives an allowlist, not profile prose, names, aliases, affiliations,
 * age number, evidence fingerprints, or reasons. No risk calculation here. */
export function projectRiskCharacters(value,day){
    storyDay(day);
    const lib=normalizeCharacterLibrary(value);
    return roots(lib).map(id=>{
        const p=getProfileInternal(lib,id,{day});
        if(!p||!individualAuthority(getControl(lib,id),automaticRecords(lib,id,day)))return null;
        const scopes=new Map();
        // Manual active status takes precedence over scanner; each scope
        // contributes at most one multiplier even following a redirect.
        for(const [source,rows] of [['scanner',lib.state.targeted],['manual',lib.controls.targeted]]){
            for(const s of rows){
                if(rootOf(lib.controls,s.characterId)!==id||day<s.startDay||day>=s.endDay)continue;
                if(source==='scanner'&&!automaticRecords(lib,id,day).some(r=>r.characterId===s.characterId))continue;
                for(const domain of s.domains){
                    if(source==='scanner'&&getControl(lib,id).targetedOverrides?.includes(domain))continue;
                    const old=scopes.get(domain);
                    if(!old||source==='manual'&&old.source==='scanner'||
                        source===old.source&&(s.startDay>old.startDay||s.startDay===old.startDay&&s.statusId<old.statusId)){
                        scopes.set(domain,{domain,statusId:s.statusId,startDay:s.startDay,endDay:s.endDay,
                            exposureMultiplier:s.exposureMultiplier,source});
                    }
                }
            }
        }
        return {characterId:id,role:p.role,ageClass:p.ageClass,availability:p.availability,
            permissions:{eligible:p.permissions.eligible??null,injury:p.permissions.injury??null,temporaryInjury:p.permissions.injury!==false&&p.permissions.temporaryInjury!==false,permanentInjury:p.permissions.injury===true&&p.permissions.permanentInjury===true,death:p.permissions.death??null},
            resistance:clone(p.resistance),targeted:[...scopes.values()]};
    }).filter(Boolean);
}
export function susceptibilityFor(riskCharacter,domain){
    const level=riskCharacter?.resistance?.find(r=>r.domain===nameKey(domain))?.level??'normal';
    return SUSCEPTIBILITY[level]??1;
}
