import * as snapshotStorage from './storage.js?v=1.4.6';
import {establishRiskObservability} from './ambientRiskObservability.js?v=1.4.6';
import {captureNarrationSource,narrateIncidentWithLLM,notifyPCEventPopup} from './ambientRiskNarrative.js?v=1.4.6';
// Host boundary only. Pure evaluator receives narrow projections; native queue
// owns persistence and guards. No transcript/provider reads or independent save.
import {captureChatScope,isChatScopeActive} from '../utils.js?v=1.4.6';
import {getActiveStoryOperation,getStoryOperationEpoch} from '../lib/storyOperationLock.js?v=1.4.6';
import {getChatData,setChatData,readStoredAmbientRisk,mutateStoredAmbientRisk,readStoredCharacterLibrary,readStoredRiskCommunities} from './storage.js?v=1.4.6';
import {projectRiskCharacters,listCharacterProfiles} from './characterLibrary.js?v=1.4.6';
import {createControls,normalizeControls,normalizeState} from './ambientRiskSchema.js?v=1.4.6';
import {applyIncidentDecision,effectiveRiskControls} from './ambientRiskActions.js?v=1.4.6';
import {decideThreat,resolveThreats} from './ambientRiskThreats.js?v=1.4.6';
import {elapsed,prepareRiskAdvance,reconfigureRisk,suppressState} from './ambientRiskTimeline.js?v=1.4.6';
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const pending=s=>Object.values(s).some(x=>x?.pendingDayAdvance||x?.pendingTimeSkip);
// Same active-ID resolution as getSettingContextProfiles, without importing
// the world-state host module into the ART storage dependency graph.
const settingProfile=chatId=>{
    const stored=getChatData(chatId,'settingContextProfiles');
    const ids=(Array.isArray(stored?.profiles)?stored.profiles:[]).filter(p=>p&&typeof p==='object'&&!Array.isArray(p)).map((p,i)=>String(p.id||'setting_profile_'+(i+1)));
    return ids.includes(stored?.activeProfileId)?stored.activeProfileId:ids[0]||(String(getChatData(chatId,'settingContext')||'').trim()?'setting_legacy_default':'setting_unconfigured');
};

function scopeGuard(chatId,kind=null){
    const scope=captureChatScope(),epoch=getStoryOperationEpoch(chatId);
    if(!scope||scope.chatId!==String(chatId))throw Error('ART chat changed.');
    return ()=>isChatScopeActive(scope)&&getStoryOperationEpoch(chatId)===epoch&&(kind?getActiveStoryOperation(chatId)?.kind===kind:!getActiveStoryOperation(chatId));
}
function newSeed(){
    if(!globalThis.crypto?.getRandomValues)throw Error('ART seed generation unavailable.');
    return Array.from(globalThis.crypto.getRandomValues(new Uint8Array(16)),b=>b.toString(16).padStart(2,'0')).join('');
}
// Public stable view: never expose a new story day with a previous ART cursor.
export function readAmbientRiskView(chatId){
    const valid=scopeGuard(chatId);
    if(!valid()||(snapshotStorage.hasPendingStorySnapshot?snapshotStorage.hasPendingStorySnapshot(chatId):pending(getChatData(chatId,'snapshots'))))throw Error('ART story operation or recovery pending.');
    const bundle=readStoredAmbientRisk(chatId);
    if(bundle&&bundle.state.cursor!==elapsed(getChatData(chatId,'worldState')))throw Error('ART timeline mismatch.');
    return bundle;
}
// CP3 will call this explicit settings operation. No implicit activation on load.
export function configureAmbientRisk(chatId,patch,expectedRevision=null,validate=null){
    const valid=scopeGuard(chatId),copy=structuredClone(patch);
    if(!copy||typeof copy!=='object'||Array.isArray(copy)||Object.keys(copy).some(k=>!['enabled','llmNarrationEnabled','masterChance','scopeWeights','categories','activePreset','presetProfiles','presetLabels','retiredCategories','allowBackgroundPermanentInjury','allowBackgroundDeath','allowPermanentInjury','allowDeath','pcOffscreen','recentDays','recentMultiplier','characterExclusions','skipCap'].includes(k)))throw Error('Invalid ART settings edit.');
    return mutateStoredAmbientRisk(chatId,(previous,{worldState,snapshots})=>{
        if(pending(snapshots))throw Error('Recover pending story operation first.');
        if((previous?.controls.revision??null)!==expectedRevision)throw Error('ART settings changed; refresh.');
        const controls=normalizeControls({...(previous?.controls??createControls(newSeed())),...copy});
        return {bundle:reconfigureRisk(previous,controls,elapsed(worldState))};
    },()=>valid()&&(!validate||validate()===true));
}
export function removeAmbientIncident(chatId,occurrenceKey,expectedRevision){
    const valid=scopeGuard(chatId);
    return mutateStoredAmbientRisk(chatId,(previous,{snapshots})=>{
        if(pending(snapshots)||!previous||previous.controls.revision!==expectedRevision)throw Error('ART incident changed or recovery pending.');
        if(!previous.state.incidents.some(r=>r.occurrenceKey===occurrenceKey))throw Error('Unknown ART incident.');
        const controls=normalizeControls({...previous.controls,revision:previous.controls.revision+1,suppressed:[...new Set([...previous.controls.suppressed,occurrenceKey])]});
        return {bundle:{controls,state:suppressState(previous.state,controls)}};
    },valid);
}
// Disclosure is an explicit author decision, not an ART outcome or RNG change.
export function setAmbientRiskRumorDisclosure(chatId,expected,visibility,text,expectedRevision,expectedDay,expectedProfile,validate=null){
    const valid=scopeGuard(chatId),row=structuredClone(expected);
    const profile=()=>settingProfile(chatId);
    const guard=()=>valid()&&profile()===expectedProfile&&(!validate||validate()===true);
    return mutateStoredAmbientRisk(chatId,(previous,{worldState,snapshots})=>{
        if(!guard()||pending(snapshots)||!previous||previous.controls.revision!==expectedRevision||elapsed(worldState)!==expectedDay)throw Error('ART incident or setting changed; refresh.');
        const current=previous.state.incidents.find(r=>r.id===row.id);
        if(!current||!same(current,row)||current.status!=='accepted'||current.deliveryState!=='offscreen'||previous.controls.suppressed.includes(row.id))throw Error('Incident is not eligible for observable evidence.');
        if((current.settingProfileId||current.rumorDisclosure?.profileId||expectedProfile)!==expectedProfile)throw Error('Incident belongs to another setting profile.');
        if(!['concealed','public','indirect'].includes(visibility))throw Error('Invalid rumor visibility.');
        const next={...current,rumorAutomatic:false};
        delete next.rumorDisclosure;
        // Bind even a legacy incident to the explicitly selected setting.
        next.settingProfileId=expectedProfile;
        if(visibility!=='concealed')next.rumorDisclosure={profileId:expectedProfile,day:expectedDay,visibility,text};
        return {bundle:{controls:normalizeControls({...previous.controls,revision:previous.controls.revision+1,rumorOverrides:[...new Set([...(previous.controls.rumorOverrides??[]),row.id])]}),state:normalizeState({...previous.state,incidents:previous.state.incidents.map(r=>r.id===row.id?next:r)})}};
    },guard);
}
// Only ART snapshot category references, never narrative/chat text. Invoked
// on a requested preset deletion so rewind history also retains its policy.
export function readHistoricalRiskCategoryIds(chatId){
    const ids=new Set();
    for(const snapshot of Object.values(snapshotStorage.getStorySnapshotHeaders?snapshotStorage.getStorySnapshotHeaders(chatId,['ambientRiskStateSnapshot']):getChatData(chatId,'snapshots')??{})){
        const state=snapshot?.ambientRiskStateSnapshot;
        for(const row of [...(Array.isArray(state?.incidents)?state.incidents:[]),...(Array.isArray(state?.threats)?state.threats:[])])if(typeof row.categoryId==='string')ids.add(row.categoryId);
    }
    return [...ids];
}
// Narrow stable UI projection; names are presentation only.
export function readAmbientRiskPanel(chatId){
    const bundle=readAmbientRiskView(chatId),day=elapsed(getChatData(chatId,'worldState'));
    const library=readStoredCharacterLibrary(chatId).library;
    return {bundle,day,settingProfileId:settingProfile(chatId),effectiveControls:bundle?effectiveRiskControls(bundle.controls,library.controls.redirects):null,characters:projectRiskCharacters(library,day),redirects:library.controls.redirects,profiles:listCharacterProfiles(library,{day}).map(p=>({characterId:p.characterId,displayName:p.displayName,aliases:p.aliases.map(a=>a.name)})),communities:readStoredRiskCommunities(chatId)};
}
export function decideAmbientIncident(chatId,expected,action,expectedRevision,expectedDay,validate=null){
    const valid=scopeGuard(chatId),row=structuredClone(expected);
    let projection=null;
    const project=()=>{const library=readStoredCharacterLibrary(chatId).library;return [projectRiskCharacters(library,expectedDay),readStoredRiskCommunities(chatId),library.controls.redirects];};
    const guard=()=>valid()&&(!validate||validate()===true)&&(!projection||same(projection,project()));
    return mutateStoredAmbientRisk(chatId,(previous,{worldState,snapshots})=>{
        if(pending(snapshots)||!previous||previous.controls.revision!==expectedRevision||elapsed(worldState)!==expectedDay)throw Error('ART incident changed or recovery pending.');
        projection=project();
        const bundle=applyIncidentDecision(previous,row,action,...projection);
        // Only new automatic records can acquire evidence as a result of approval.
        if(row.rumorAutomatic===true&&row.settingProfileId===settingProfile(chatId)&&['accept','downgrade'].includes(action)){
            bundle.state=normalizeState({...bundle.state,incidents:bundle.state.incidents.map(r=>r.id===row.id?establishRiskObservability(r,bundle.controls,row.settingProfileId,expectedDay):r)});
        }
        return {bundle};
    },guard);
}
// The pre-boundary CL state is the temporal source. A projection only varies at
// automatic-record admission and Targeted interval boundaries, so cache by
// interval during long skips without projecting future evidence.
function projectedDays(library,start){
    const cuts=new Set([start]);
    for(const row of library.state.profiles)if(row.lastMeaningfulUpdateDay!==null)cuts.add(row.lastMeaningfulUpdateDay);
    for(const row of [...library.state.targeted,...library.controls.targeted]){cuts.add(row.startDay);cuts.add(row.endDay);}
    const ordered=[...cuts].filter(d=>d>start).sort((a,b)=>a-b);
    let i=0,cache=null,last=start-1;
    return day=>{
        if(day<last)throw Error('ART projection day moved backwards.');
        if(cache===null||day>=ordered[i]){
            while(i<ordered.length&&day>=ordered[i])i++;
            cache=projectRiskCharacters(library,day);
        }
        last=day;return cache;
    };
}
export async function commitAmbientRiskBoundary(chatId,key,mode,{rollback=false}={}){
    const marker=mode==='daily'?'pendingDayAdvance':'pendingTimeSkip';
    const snapshots=getChatData(chatId,'snapshots'),snapshot=snapshots[key];
    if(!snapshot||snapshot[marker]!==true)throw Error('ART story boundary is missing or not pending.');
    const risk=readStoredAmbientRisk(chatId);
    if(!risk||rollback){
        // Recovery has already restored the pre-operation world/ART pair.
        if(risk&&risk.state.cursor!==elapsed(getChatData(chatId,'worldState')))throw Error('ART rollback timeline mismatch.');
        const valid=scopeGuard(chatId,getActiveStoryOperation(chatId)?.kind??null);
        await setChatData(chatId,'snapshots',{...snapshots,[key]:{...snapshot,[marker]:false}},()=>valid()&&same(getChatData(chatId,'snapshots'),snapshots)&&same(readStoredAmbientRisk(chatId),risk));
        return true;
    }
    const validScope=scopeGuard(chatId,mode==='daily'?'Day Advancement':'Time Skip');
    const world=getChatData(chatId,'worldState'),target=elapsed(world),start=elapsed(snapshot.worldStateSnapshot);
    const settingProfileId=settingProfile(chatId);
    if(risk.state.cursor!==start||!same(snapshot.ambientRiskStateSnapshot,risk.state))throw Error('ART pre-boundary state changed.');
    const library=risk.controls.enabled?readStoredCharacterLibrary(chatId).library:null;
    if(library&&!same(snapshot.characterLibraryStateSnapshot,library.state))throw Error('ART character timeline changed during story operation.');
    const communities=library?readStoredRiskCommunities(chatId):[];
    const valid=()=>validScope()&&(settingProfile(chatId))===settingProfileId&&same(getChatData(chatId,'worldState'),world)&&same(getChatData(chatId,'snapshots'),snapshots)&&same(readStoredAmbientRisk(chatId),risk)&&
        (!library||same(readStoredCharacterLibrary(chatId).library,library)&&same(readStoredRiskCommunities(chatId),communities));
    const evaluationBundle=library?{...risk,controls:effectiveRiskControls(risk.controls,library.controls.redirects)}:risk;
    const prepared=await prepareRiskAdvance(evaluationBundle,target,{mode,projectionForDay:library?projectedDays(library,start+1):()=>[],communities,valid});
    // Retain the deterministic prepared state unchanged, so optional
    // enrichment can be discarded independently of the day's incident roll.
    const enriched=new Map();
    let source=null;
    if(risk.controls.llmNarrationEnabled&&valid())try{
        const [{getSettingContext,getSettingContextProfiles},{getConnectionProfile},{getProfileById,generateWithProfileDetailed}]=await Promise.all([import('./worldState.js?v=1.4.6'),import('../settings.js?v=1.4.6'),import('../llm/connections.js?v=1.4.6')]);
        if(valid()){
            const readSource=()=>{
                const activeProfileId=getSettingContextProfiles(chatId).activeProfileId;
                const setting=getSettingContext(chatId)||'';
                const override=getConnectionProfile('ambientRiskNarrationLLM');
                const selected=override&&override!=='__planning__'?override:getConnectionProfile('planningLLM');
                const profile=getProfileById(selected);
                const s=SillyTavern.getContext()?.extensionSettings?.nwst||{};
                const soft=s.noThinkProfiles&&typeof s.noThinkProfiles==='object'?!!s.noThinkProfiles[profile?.id]:!!s.noThink;
                const hard=s.noThinkHardProfiles&&typeof s.noThinkHardProfiles==='object'?!!s.noThinkHardProfiles[profile?.id]:!!s.noThinkHard;
                return {activeProfileId,setting,override,selected,profile,soft,hard};
            };
            source=captureNarrationSource(readSource);
            const {profile,setting}=source.value;
            const validNarration=()=>valid()&&source.current();
            if(profile&&validNarration())for(const r of prepared.state.incidents){
                if(r.elapsedDay<=start)continue;
                if(!validNarration())break;
                const result=await narrateIncidentWithLLM(r,setting,messages=>generateWithProfileDetailed(profile,messages,{maxTokens:120,validateBeforeSend:validNarration}),validNarration);
                if(result!==r&&result.scenarioHint!==r.scenarioHint)enriched.set(r.id,result);
            }
        }
    }
    catch(error){enriched.clear();source=null;console.warn("ART narration unavailable",error);}
    const staleNarration=()=>Object.assign(Error('ART narration source changed before the native snapshot.'),{code:'NWST_ART_NARRATION_STALE'});
    const commit=useEnrichment=>mutateStoredAmbientRisk(chatId,(previous,current)=>{
        if(!same(previous,risk)||!same(current.snapshots,snapshots)||!same(current.worldState,world))throw Error('ART story boundary changed.');
        const state={...prepared.state,incidents:prepared.state.incidents.map(r=>{const incident=useEnrichment?(enriched.get(r.id)??r):r;return r.elapsedDay>start?establishRiskObservability(incident,prepared.controls,settingProfileId,Math.max(incident.elapsedDay,incident.deliveryDay??incident.elapsedDay)):incident;})};
        return {bundle:{state,controls:risk.controls},snapshots:{...current.snapshots,[key]:{...snapshot,[marker]:false}}};
    },()=>{
        if(!valid())return false;
        // Called both at queue head and immediately before taking the owned
        // native snapshot. A tagged cancellation here is definitely pre-write.
        if(useEnrichment&&!source.current())throw staleNarration();
        return true;
    });
    const useEnrichment=enriched.size>0&&source?.current()===true;
    let committed;
    try{committed=await commit(useEnrichment);}
    catch(error){
        // Never retry a rejected/uncertain native candidate. Only this explicit
        // pre-snapshot cancellation permits a deterministic-only commit.
        if(!useEnrichment||error?.code!=='NWST_ART_NARRATION_STALE'||!valid())throw error;
        committed=await commit(false);
    }
    // Notify only after the owned receipt confirmed exactly which records
    // persisted. No notifications during roll, retry, recovery or redraw.
    // Acknowledgment is deliberately detached from the story/save lock.
    if(validScope()&&committed){
        const popupScope=captureChatScope(),popupEpoch=getStoryOperationEpoch(chatId);
        const playerEvents=committed.state.incidents.filter(r=>r.elapsedDay>start&&r.scope==='pc'&&r.status==='accepted'&&r.dismissedAtDay===undefined);
        if(playerEvents.length)void (async()=>{
            for(const r of playerEvents){
                if(!isChatScopeActive(popupScope)||getStoryOperationEpoch(chatId)!==popupEpoch)break;
                await notifyPCEventPopup(r,{targetLabel:r.targetId?'Player character':'Player proximity',day:committed.state.cursor});
            }
        })().catch(error=>console.warn('[NWST ART] Player-event acknowledgment unavailable:',error));
    }
    return true;
}

export function decideAmbientThreat(chatId,expected,action,expectedRevision,expectedDay,validate=null){
    const valid=scopeGuard(chatId),row=structuredClone(expected);
    return mutateStoredAmbientRisk(chatId,(previous,{worldState,snapshots})=>{
        if(pending(snapshots)||!previous||previous.controls.revision!==expectedRevision||elapsed(worldState)!==expectedDay)throw Error('ART threat changed or recovery pending.');
        return {bundle:decideThreat(previous,row,action)};
    },()=>valid()&&(!validate||validate()===true));
}
export function commitAmbientThreatResolutions(chatId,expected,ids,validate){
    const valid=scopeGuard(chatId);
    return mutateStoredAmbientRisk(chatId,(previous,{worldState,snapshots})=>{
        if(pending(snapshots)||!same(previous,expected)||elapsed(worldState)!==expected.state.cursor||!previous.controls.enabled)throw Error('ART resolution evidence changed.');
        return {bundle:resolveThreats(previous,ids)};
    },()=>valid()&&validate()===true);
}
