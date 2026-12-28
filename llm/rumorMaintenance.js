// Isolated planning request. No chat extraction or downstream consumers.
import { captureChatScope, isChatScopeActive } from '../utils.js?v=1.4.7';
import { isEnabled, isPaused, getConnectionProfile } from '../settings.js?v=1.4.7';
import { getStoryOperationEpoch, getActiveStoryOperation } from '../lib/storyOperationLock.js?v=1.4.7';
import { getRumorControls, getRumorState, getRumorDay, getRumorProfile, maintainRumorDecay, mutateRumors, getRumorJobEpoch, invalidateRumorJobs } from '../data/rumorMill.js?v=1.4.7';
import { captureRumorSources } from '../data/rumorSources.js?v=1.4.7';
import { resolveProfile, generateWithProfileDetailed } from './connections.js?v=1.4.7';
import { buildRumorRequest, applyRumorResponse } from './rumorEngine.js?v=1.4.7';

const inFlight=new Set();
const progress=new WeakMap();
const updateProgress=(scope,status,profileId)=>{
    if(!scope?.metadataRef)return;
    progress.set(scope.metadataRef,{...status,profileId});
    if(isChatScopeActive(scope)) {
        try{globalThis.window?.nwstRefreshRumorMill?.();}catch{}
    }
};
export function getRumorMaintenanceStatus(scope=captureChatScope()){
    const p=scope?.metadataRef?progress.get(scope.metadataRef):null;
    return p&&isChatScopeActive(scope)&&p.profileId===getRumorProfile(scope.chatId)?p:null;
}
export function cancelRumorMaintenance(scope=captureChatScope()){
    if(!isChatScopeActive(scope)||!['queued','requesting'].includes(getRumorMaintenanceStatus(scope)?.status))return false;
    invalidateRumorJobs(scope);
    updateProgress(scope,{status:'cancelling'},getRumorProfile(scope.chatId));
    return true;
}

export async function runRumorMaintenance(chatId,{manual=false,batch=false,scope=captureChatScope(),expectedEpoch=getStoryOperationEpoch(chatId)}={}){
    const id=String(chatId);
    const epoch=expectedEpoch, jobEpoch=getRumorJobEpoch(scope);
    const active=()=>!!scope&&scope.chatId===id&&isChatScopeActive(scope)&&isEnabled()&&!isPaused()&&
        !getActiveStoryOperation(id)&&getStoryOperationEpoch(id)===epoch&&getRumorJobEpoch(scope)===jobEpoch;
    if(!active()) return {status:'inactive'};
    const controls=getRumorControls(id);
    if(!controls.enabled||(!manual&&!batch&&!controls.automatic)) return {status:'disabled'};
    if(inFlight.has(id))return {status:'busy'};
    const progressProfile=getRumorProfile(id);
    inFlight.add(id);
    updateProgress(scope,{status:'queued'},progressProfile);
    let outcome;
    try{
        outcome=await execute();
        if(getRumorMaintenanceStatus(scope)?.status==='cancelling'&&!['changed','quiet','save-uncertain'].includes(outcome.status))
            outcome={status:'cancelled'};
        return outcome;
    }finally{
        inFlight.delete(id);
        updateProgress(scope,outcome||{status:'failed'},progressProfile);
    }
    async function execute(){
    let phase='preparing';
    try{
        const decay=await maintainRumorDecay(id,{validate:active});
        if(!active())return {status:'stale'};
        if(decay.blocked && getRumorState(id).rumors.some(r=>r.profileId===getRumorProfile(id)&&r.lastEvaluatedDay>getRumorDay(id))) return {status:'chronology'};
        const source=await captureRumorSources(id);
        const day=getRumorDay(id), profileId=getRumorProfile(id);
        const request=buildRumorRequest(getRumorState(id),getRumorControls(id),source.projection,day,manual,source.safe,{batch});
        if(!request)return {status:'not-eligible'};
        const profile=resolveProfile('planningLLM');
        if(!profile)return {status:'missing-profile'};
        const configuration=JSON.stringify(profile);
        const configuredProfile=getConnectionProfile('planningLLM');
        const thinkConfig=()=>{const s=globalThis.SillyTavern?.getContext()?.extensionSettings?.nwst||{};return JSON.stringify([s.noThink,s.noThinkHard,s.noThinkProfiles,s.noThinkHardProfiles]);};
        const thinking=thinkConfig();
        const requiresAuthorization=Boolean(request.contract.secretDependencies?.length);
        const valid=(forCommit=false)=>active()&&source.isCurrent({requiresAuthorization,forCommit:forCommit===true})&&getRumorDay(id)===day&&getRumorProfile(id)===profileId&&
            getConnectionProfile('planningLLM')===configuredProfile&&JSON.stringify(resolveProfile('planningLLM'))===configuration&&thinkConfig()===thinking;
        if(!valid())return {status:'stale'};
        updateProgress(scope,{status:'requesting'},progressProfile);
        phase='request';
        const result=await generateWithProfileDetailed(profile,request.messages,{maxTokens:4096,validateBeforeSend:()=>valid()});
        if(!valid())return {status:'stale'};
        if(result.error||!result.content?.trim()||result.reasoningExhausted)return {status:'provider-error'};
        phase='saving';
        const applied=await mutateRumors(id,(state,controls)=>{
            phase='validating response';
            const outcome=applyRumorResponse(state,controls,request,result.content,{safe:source.safe,idFactory:()=>globalThis.crypto.randomUUID()});
            Object.assign(state,outcome.state);
            phase='saving';
            return outcome.count;
        },{validate:()=>valid(true)});
        return {status:applied?'changed':'quiet',count:applied};
    }catch(error){
        // Never emit source text/provider output to logs or canonical state.
        if(error?.code==='NWST_PERSISTENCE_UNCERTAIN')return {status:'save-uncertain'};
        if(error?.code==='NWST_RUMOR_CAPACITY')return {status:'capacity'};
        if(error?.code==='NWST_CHAT_CHANGED'||!active())return {status:'stale'};
        // Contract reasons are static strings authored by the validator, never
        // an exception's raw message or a fragment of the provider reply.
        const detail=error?.code==='NWST_RUMOR_RESPONSE_INVALID'
            ? 'Model output rejected: '+error.reason+'. No generated changes saved.'
            :error?.code==='NWST_RUMOR_PRIVATE_OUTPUT'
            ? 'Model output rejected by private-text checks. No generated changes saved.'
            :error?.code==='NWST_PERSISTENCE_FAILED'
            ? 'SillyTavern rejected the save. No generated changes saved.'
            :phase==='validating response'
            ? 'Model output could not be applied. No generated changes saved.'
            :phase==='saving'
            ? 'Rumor save could not complete; refresh and inspect saved state.'
            :phase==='request'
            ? 'Planning request could not complete.'
            :'Rumor request preparation failed; check current chat and sources.';
        console.warn('[NWST Rumor Mill] '+detail);
        return {status:'failed',detail};
    }
    }
}
