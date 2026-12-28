import * as snapshotStorage from '../data/storage.js?v=1.4.7';
import { maintainCommunityIdentities } from '../data/communityMembership.js?v=1.4.7';
// Isolated extension to the existing World/Community cadence call.
import { readStoredCharacterLibrary, mutateStoredCharacterLibrary, getChatData } from '../data/storage.js?v=1.4.7';
import { projectLegacyIdentitySources, IDENTITY_SOURCE_KEYS } from '../data/characterLibraryPersistence.js?v=1.4.7';
import { makePrivateProjectionFilter } from '../data/rumorPrivacy.js?v=1.4.7';
import { getActiveStoryOperation, getStoryOperationEpoch } from '../lib/storyOperationLock.js?v=1.4.7';
import { profilePrompt, PROFILE_INSTRUCTIONS, prepareEvidence, applyCharacterProposals } from './characterLibraryProposals.js?v=1.4.7';
const snapshotText=x=>JSON.stringify(x);
const identitySources=chatId=>Object.fromEntries(IDENTITY_SOURCE_KEYS.map(k=>[k,getChatData(chatId,k)]));
export function currentEvidenceFloor(day,snapshots,warmupFloor,stateFloor=null){
    if(!Number.isSafeInteger(day)||day<0)return null;
    const rows=Object.values(snapshots??{});
    if(rows.some(s=>s?.pendingDayAdvance||s?.pendingTimeSkip))return null;
    const boundaries=rows.filter(s=>s?.worldStateSnapshot?.currentDay?.elapsedStoryDays<day&&Number.isSafeInteger(s.characterNarrativeCount)&&s.characterNarrativeCount>=0);
    // Legacy advanced chats lack a trustworthy day boundary; hold rather than
    // date old narrative as today. A new timeline boundary records the count.
    if(day>0&&!boundaries.length&&!Number.isSafeInteger(stateFloor))return null;
    return Math.max(warmupFloor??0,stateFloor??0,0,...boundaries.map(s=>s.characterNarrativeCount));
}
export async function captureCharacterCadence(chatId,{day,messages,rangeStart,rangeEnd,currentCount,warmupFloor,validate,rumorGuard}){
    try{
        if(rangeEnd!==currentCount||getActiveStoryOperation(chatId)||!validate())return null;
        const {initialized,library}=readStoredCharacterLibrary(chatId);
        if(!initialized||!library.controls.automatic)return null;
        const epoch=getStoryOperationEpoch(chatId);
        const sources=identitySources(chatId),sourceBaseline=snapshotText(sources),libraryBaseline=snapshotText(library);
        const view=snapshotStorage.captureStorySnapshotView?.(chatId,['pendingDayAdvance','pendingTimeSkip','worldStateSnapshot','characterNarrativeCount']);
        const snapshots=view?.rows??getChatData(chatId,'snapshots'),snapshotBaseline=view?null:snapshotText(snapshots);
        const floor=currentEvidenceFloor(day,snapshots,warmupFloor,library.state.evidenceFloor);
        if(floor===null||floor>=rangeEnd)return null;
        const table=await prepareEvidence(messages,rangeStart,floor);
        const refs=Object.keys(table);
        if(!refs.length)return null;
        const projection=projectLegacyIdentitySources(sources);
        const filter=makePrivateProjectionFilter(sources.notebook);
        const rumor=text=>rumorGuard.inspect({text,kind:'fact'}).ok;
        const profiles=profilePrompt(library,projection,messages,t=>filter(t)&&rumor(t));
        const valid=()=>validate()&&!getActiveStoryOperation(chatId)&&getStoryOperationEpoch(chatId)===epoch&&
            snapshotText(identitySources(chatId))===sourceBaseline&&(view?view.validate():snapshotText(getChatData(chatId,'snapshots'))===snapshotBaseline)&&
            snapshotText(readStoredCharacterLibrary(chatId).library)===libraryBaseline;
        if(!valid())return null;
        return {
            prompt:PROFILE_INSTRUCTIONS+'\nEligible narrative source IDs: '+refs.join(', ')+
                '\nRelevant existing profiles (do not use as evidence): '+JSON.stringify(profiles)+'\n',
            async apply(rows){
                if(rows===undefined)return {accepted:0,held:0};
                try{
                    if(!valid())return {accepted:0,held:1};
                    let outcome={accepted:0,held:0};
                    const result=await mutateStoredCharacterLibrary(chatId,({initialized,library},fresh)=>{
                        if(!initialized||!library.controls.automatic||snapshotText(library)!==libraryBaseline)return undefined;
                        const applied=applyCharacterProposals(library,rows,{day,projection:projectLegacyIdentitySources(fresh),table,
                            notebook:fresh.notebook,blacklist:fresh.aliasBlacklist??[],communities:fresh.communities??[],rumor,offeredIds:profiles.map(p=>p.id)});
                        outcome={accepted:applied.accepted,held:applied.held};
                        // Reconcile when current evidence registers a previously missing
                        // identity. Do not backfill arbitrary new profiles here.
                        const newIds=new Set(applied.library.state.profiles.filter(p=>p.provenance.individualAdmission&&!library.state.profiles.some(q=>q.characterId===p.characterId&&q.provenance.individualAdmission)).map(p=>p.characterId));
                        const reconciled=newIds.size&&!library.state.rosterRewindHold?maintainCommunityIdentities(applied.library,(fresh.communities??[]).filter(c=>!c.locked),projectLegacyIdentitySources(fresh),{day,upgrade:true,bindIds:newIds}):applied.library;
                        return applied.accepted?{library:reconciled,result:outcome}:undefined;
                    },valid);
                    return result.result??outcome;
                }catch{return {accepted:0,held:1};}
            }
        };
    }catch{return null;}
}
