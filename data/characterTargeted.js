// Durable manual decisions and story-day exposure. No risk simulator access.
import { normalizeCharacterLibrary, getCharacterProfile, resolveCharacterId } from './characterLibrary.js?v=1.4.7';
import { CHARACTER_LIMITS as L, defaultProfileControl, normalizeTargeted, invalid, storyDay, nameKey, newCharacterId } from './characterLibrarySchema.js?v=1.4.7';

function bump(n){if(!Number.isSafeInteger(n+1))invalid('Revision overflow.');return n+1;}
function control(lib,id){
    let c=lib.controls.entries.find(c=>c.characterId===id);
    if(!c){c=defaultProfileControl(id);lib.controls.entries.push(c);}
    return c;
}
function touch(lib,c){c.revision=bump(c.revision);lib.controls.revision=bump(lib.controls.revision);return normalizeCharacterLibrary(lib);}
function profile(lib,id){const p=getCharacterProfile(lib,id);if(!p)invalid('Character unavailable.');return p;}
export function applyManualTargeted(value,id,{domains,day,duration=L.targetedDefaultDays,reason='',idFactory=newCharacterId}){
    const lib=normalizeCharacterLibrary(value),p=profile(lib,id),c=control(lib,p.characterId);
    const row=normalizeTargeted({statusId:idFactory(),characterId:p.characterId,domains,startDay:storyDay(day),
        endDay:day+duration,exposureMultiplier:L.targetedMultiplier,reason,source:'manual',evidenceFingerprint:null,revision:0},'manual');
    // Replace overlapping domains only; leave other domains intact.
    lib.controls.targeted=lib.controls.targeted.flatMap(s=>{
        if(resolveCharacterId(lib,s.characterId)!==p.characterId)return [s];
        const remaining=s.domains.filter(d=>!row.domains.includes(d));
        return remaining.length?[{...s,domains:remaining}]:[];
    });
    lib.controls.targeted.push(row);
    c.targetedOverrides=[...new Set([...(c.targetedOverrides??[]),...row.domains])];
    return {library:touch(lib,c),characterId:p.characterId,statusId:row.statusId};
}
export function editManualTargeted(value,id,statusId,{day,endDay,reason}){
    const lib=normalizeCharacterLibrary(value),p=profile(lib,id),c=control(lib,p.characterId);
    const s=lib.controls.targeted.find(s=>s.statusId===statusId&&resolveCharacterId(lib,s.characterId)===p.characterId);
    if(!s||storyDay(day)<s.startDay||day>=s.endDay)invalid('Manual Targeted status is not active.');
    const next=normalizeTargeted({...s,endDay:endDay??s.endDay,reason:reason??s.reason,revision:bump(s.revision)},'manual');
    if(next.endDay<=day)invalid('Use End to finish a status.');
    Object.assign(s,next);
    return touch(lib,c);
}
// Ending scanner status is durable, even when rewinding over its original start.
export function endCharacterTargeted(value,id,domains,day){
    const lib=normalizeCharacterLibrary(value),p=profile(lib,id),c=control(lib,p.characterId);
    storyDay(day);
    if(!Array.isArray(domains)||!domains.length||domains.some(d=>typeof d!=='string'||!nameKey(d)))invalid('Invalid Targeted domains.');
    const tags=domains.map(nameKey);
    lib.controls.targeted=lib.controls.targeted.flatMap(s=>{
        if(resolveCharacterId(lib,s.characterId)!==p.characterId)return [s];
        const remaining=s.domains.filter(d=>!tags.includes(d));
        return remaining.length?[{...s,domains:remaining}]:[];
    });
    c.targetedOverrides=[...new Set([...(c.targetedOverrides??[]),...tags])];
    return touch(lib,c);
}
