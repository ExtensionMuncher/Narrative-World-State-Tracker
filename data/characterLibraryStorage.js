import * as snapshotStorage from './storage.js?v=1.4.6';
// CL2 host facade: all mutations use the native storage queue. No scanner,
// UI, provider, or prompt integration.
import { readStoredCharacterLibrary, mutateStoredCharacterLibrary, getChatData } from './storage.js?v=1.4.6';
import { projectLegacyIdentitySources, seedLegacyCharacterBundle, reconcileExplicitIdentityOwnership, reconcileCommunityAdmissionUpgrade, rewindCharacterBundle } from './characterLibraryPersistence.js?v=1.4.6';
import { normalizeCharacterLibrary, getCharacterProfile, listCharacterProfiles, suppressCharacterAutomaticAlias,
    restoreCharacterAutomaticAlias } from './characterLibrary.js?v=1.4.6';
import { upgradeCommunityMembership, maintainCommunityIdentities } from './communityMembership.js?v=1.4.6';
import { planLegacyAliasSuppression } from './characterLibraryAliases.js?v=1.4.6';
import { nameKey, invalid } from './characterLibrarySchema.js?v=1.4.6';
import { aliasOverlapMatch, toCanonicalId } from './aliasRegistryCore.js?v=1.4.6';
import { isNarrativeChatMessage } from '../llm/detectedEventValidation.js?v=1.4.6';
import { getActiveStoryOperation, getStoryOperationEpoch } from '../lib/storyOperationLock.js?v=1.4.6';
import { isChatScopeActive, chatScopeKey } from '../utils.js?v=1.4.6';

function currentNarrativeCount(){
    try{const chat=SillyTavern.getContext().chat;if(Array.isArray(chat))return chat.filter(isNarrativeChatMessage).length;}catch{}
    return null;
}
function withEvidenceFloor(value,count){
    if(count===null)return value;
    const next=normalizeCharacterLibrary(value);
    // Current raw transcript may retain abandoned future turns; only new
    // narrative after the rewind/enable can be considered for maintenance.
    next.state.evidenceFloor=count;
    next.state.revision++;
    return normalizeCharacterLibrary(next);
}
export function getStoredCharacterLibrary(chatId){
    return readStoredCharacterLibrary(chatId).library;
}
export function migrateCharacterLibrary(chatId,validate=null){
    const guard=editGuard(chatId,validate);
    const pending=()=>(snapshotStorage.hasPendingStorySnapshot?snapshotStorage.hasPendingStorySnapshot(chatId):Object.values(getChatData(chatId,'snapshots')??{}).some(s=>s?.pendingDayAdvance||s?.pendingTimeSkip));
    const migrationGuard=()=>{
        if(!guard())return false;
        if(pending())throw new Error('Character Library initialization is waiting for pending day advancement or time-skip recovery. Finish recovery before retrying.');
        return true;
    };
    return mutateStoredCharacterLibrary(chatId,({initialized,library},sources)=>{
        if(initialized){
            
            const repair=reconcileExplicitIdentityOwnership(library,sources);
            const next=reconcileCommunityAdmissionUpgrade(upgradeCommunityMembership(repair.library,sources.communities,projectLegacyIdentitySources(sources)),sources);
            if(JSON.stringify(next)===JSON.stringify(library))return undefined;
            return {library:next,result:{created:repair.created,review:repair.review}};
        }
        const seeded=seedLegacyCharacterBundle(library,sources);
        // Persist even an empty migration result once: later reopening must
        // not quietly seed new scanner discoveries while automatic is off.
        return {library:upgradeCommunityMembership(seeded.library,sources.communities,projectLegacyIdentitySources(sources)),result:{created:seeded.created,review:seeded.review}};
    },migrationGuard);
}
// Load and view recovery share one migration per concrete native header.
// A completed/failed task is never cached here; a later explicit retry can
// revalidate the authoritative header without replaying a stale candidate.
const activeMigrations = new WeakMap();
export function migrateCharacterLibraryForScope(scope) {
    if (!scope?.metadataRef || !isChatScopeActive(scope))
        return Promise.reject(new Error('Open the active chat before initializing its Character Library.'));
    const ref=scope.metadataRef, key=chatScopeKey(scope);
    const existing=activeMigrations.get(ref);
    if(existing?.key===key)return existing.promise;
    const epoch=getStoryOperationEpoch(scope.chatId);
    const task={key,promise:null};
    task.promise=Promise.resolve().then(()=>{
        if(!isChatScopeActive(scope))throw new Error('The active chat changed before Character Library initialization.');
        return migrateCharacterLibrary(scope.chatId,()=>isChatScopeActive(scope)&&getStoryOperationEpoch(scope.chatId)===epoch);
    }).finally(()=>{if(activeMigrations.get(ref)===task)activeMigrations.delete(ref);});
    activeMigrations.set(ref,task);
    return task.promise;
}
// Capture story epoch at request time; a queued edit must not cross a
// foreground timeline operation which started and completed before it ran.
function editGuard(chatId,validate){
    const epoch=getStoryOperationEpoch(chatId);
    return ()=>!getActiveStoryOperation(chatId)&&getStoryOperationEpoch(chatId)===epoch&&(!validate||validate()===true);
}
export function editStoredCharacterLibrary(chatId, operation, {expected=null,validate=null}={}){
    const baseline=expected===null?null:JSON.stringify(normalizeCharacterLibrary(expected));
    return mutateStoredCharacterLibrary(chatId,({library,initialized},sources)=>{
        if(baseline!==null&&JSON.stringify(library)!==baseline)throw new Error('Character Library changed; refresh and review again.');
        const current=initialized?library:seedLegacyCharacterBundle(library,sources).library;
        const proposal=operation(current,projectLegacyIdentitySources(sources));
        if(!proposal||proposal.then)invalid('Character Library operation must return a synchronous candidate.');
        let next=proposal.library??proposal;
        const projection=projectLegacyIdentitySources(sources);
        const identityShape=l=>JSON.stringify(listCharacterProfiles(l,{aliasProjection:projection}).map(p=>[p.characterId,p.displayName,p.aliases.filter(a=>a.origin!=='automatic')]));
        const before=identityShape(current),after=identityShape(next);
        // Explicit name/alias edits and manual creation may resolve a current
        // roster, but never backfill stale legacy text following a rewind.
        if(before!==after&&!next.state.rosterRewindHold&&(next.controls.communityAdmissionVersion===1||next.state.evidenceFloor===undefined)){
            const day=sources.worldState?.currentDay?.elapsedStoryDays;
            next=maintainCommunityIdentities(next,(sources.communities??[]).filter(c=>!c.locked),projection,{day:Number.isSafeInteger(day)&&day>=0?day:null,upgrade:true});
        }
        if(!current.controls.automatic&&next.controls.automatic)next=withEvidenceFloor(next,currentNarrativeCount());
        return {library:next,result:proposal.library?{characterId:proposal.characterId??null,...(proposal.statusId?{statusId:proposal.statusId}:{})}:null};
    },editGuard(chatId,validate));
}

export function suppressStoredAutomaticAlias(chatId,characterId,alias,validate=null){
    return mutateStoredCharacterLibrary(chatId,({library},sources)=>{
        const projection=projectLegacyIdentitySources(sources);
        const p=getCharacterProfile(library,characterId,{aliasProjection:projection});
        if(!p)invalid('Character profile unavailable.');
        const next=suppressCharacterAutomaticAlias(library,characterId,alias,{aliasProjection:projection});
        const names=[p.displayName,...p.aliases.filter(a=>a.origin==='legacy_manual').map(a=>a.name)].map(nameKey);
        const candidates=projection.candidates.filter(c=>[c.displayName,...c.manualAliases].some(n=>names.includes(nameKey(n)))&&
            c.automaticAliases.some(n=>nameKey(n)===nameKey(alias)));
        const legacyProfile=p.provenance.some(r=>r.source==='legacy');
        if(candidates.length>1||legacyProfile&&candidates.length!==1)invalid('Ambiguous legacy alias group; review before suppression.');
        const plan=candidates.length===1?planLegacyAliasSuppression(candidates[0],sources.aliasBlacklist,
            ()=> 'alias_blacklist_'+globalThis.crypto.randomUUID(),Date.now()):null;
        return {library:next,...(plan?{aliasBlacklist:plan}:{})};
    },editGuard(chatId,validate));
}
export function restoreStoredAutomaticAlias(chatId,characterId,alias,blacklistId=null,validate=null){
    return mutateStoredCharacterLibrary(chatId,({library},sources)=>{
        const p=getCharacterProfile(library,characterId);
        if(!p)invalid('Character profile unavailable.');
        if(!library.controls.entries.some(c=>c.characterId===p.characterId&&c.suppressedAutomaticAliases.some(a=>nameKey(a)===nameKey(alias))))
            invalid('Automatic alias is not suppressed.');
        const next=restoreCharacterAutomaticAlias(library,characterId,alias);
        if(blacklistId===null)return {library:next};
        const rows=Array.isArray(sources.aliasBlacklist)?sources.aliasBlacklist:[];
        const matches=rows.filter(r=>r?.id===blacklistId&&aliasOverlapMatch(r,toCanonicalId(p.displayName),[p.displayName,
            ...p.aliases.filter(a=>a.origin!=='automatic').map(a=>a.name)]));
        if(matches.length!==1)invalid('Legacy blacklist group is missing or ambiguous.');
        return {library:next,aliasBlacklist:rows.filter(r=>r.id!==blacklistId)};
    },editGuard(chatId,validate));
}
// Used by Previous Day and both Time Skip rollback paths. Carry the restored
// world (if supplied) and state/controls through one native candidate.
export function restoreStoredCharacterTimeline(chatId,snapshot,worldState,validate=null,ambientRiskSnapshot=undefined){
    const state=snapshot===undefined?undefined:structuredClone(snapshot);
    const world=worldState===undefined?undefined:structuredClone(worldState);
    return mutateStoredCharacterLibrary(chatId,({library})=>({
        library:(()=>{const next=withEvidenceFloor(rewindCharacterBundle(library,state),currentNarrativeCount());next.state.rosterRewindHold=true;next.state.revision++;return normalizeCharacterLibrary(next);})(),...(world===undefined?{}:{worldState:world}),ambientRiskRestore:ambientRiskSnapshot??null
    }),validate);
}
