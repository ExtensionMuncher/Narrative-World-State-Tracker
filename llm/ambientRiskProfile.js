// CP4: exactly one explicitly initiated Planning request. The controller
// returns an ephemeral validated preview + authorization closure, never writes.
import {captureChatScope,isChatScopeActive,chatScopeKey} from '../utils.js?v=1.4.7';
import {getStoryOperationEpoch,getActiveStoryOperation} from '../lib/storyOperationLock.js?v=1.4.7';
import {buildRiskProfileRequest,parseRiskProfileResponse,prepareGeneratedRiskProfile,buildRiskExpansionRequest,parseRiskExpansionResponse,PROFILE_LIMITS} from './ambientRiskProfileContract.js?v=1.4.7';
const ready=(status,extra={})=>({status,...extra});
const inFlight=new Set();
const snapshot=x=>JSON.stringify(x);
// Last returned text per integrity-bound chat, setting and originating
// preset. Session memory only; never injected, exported, saved or auto-applied.
const recoverable=new Map(),RECOVERY_LIMIT=16;
// ST assigns persistent metadata integrity IDs to individual and group chats.
// If absent, use the concrete instance key rather than guessing from filenames.
const recoveryKey=(scope,setting,preset)=>JSON.stringify([scope?.metadataIntegrity
    ?[scope.ownerType,scope.ownerId,scope.chatId,scope.metadataIntegrity]
    :[chatScopeKey(scope)],setting?.id,preset??null]);
function remember(scope,setting,preset,text){
    if(typeof text!=='string'||!text.trim()||new TextEncoder().encode(text).length>PROFILE_LIMITS.responseBytes)return false;
    const key=recoveryKey(scope,setting,preset);
    recoverable.delete(key);recoverable.set(key,{setting:snapshot(setting),text});
    while(recoverable.size>RECOVERY_LIMIT)recoverable.delete(recoverable.keys().next().value);
    return true;
}
export function getRiskRecoveryText(scope,setting,preset){
    const entry=recoverable.get(recoveryKey(scope,setting,preset));
    return entry&&entry.setting===snapshot(setting)?entry.text:'';
}
export async function getRecoverableRiskResponse(scope,preset){
    const unavailable={text:'',isCurrent:()=>false};
    if(!isChatScopeActive(scope))return unavailable;
    const {getSettingContextProfiles,getSettingContext}=await import('../data/worldState.js?v=1.4.7');
    if(!isChatScopeActive(scope))return unavailable;
    const read=()=>({id:getSettingContextProfiles(scope.chatId).activeProfileId,content:getSettingContext(scope.chatId)});
    const source=read();
    return {text:getRiskRecoveryText(scope,source,preset),isCurrent:()=>isChatScopeActive(scope)&&snapshot(read())===snapshot(source)};
}
function safeProviderDetails(result){
    const finish=String(result?.finishReason??'').toLowerCase();
    const known=/^(?:length|stop|end_turn|max_tokens|max_output_tokens|max_output|token_limit|content_filter|tool_calls|eos_token|complete|completed)$/;
    const metadata={finishReason:known.test(finish)?finish:finish?'other':'unavailable'};
    for(const k of ['completionTokens','reasoningTokens'])if(Number.isSafeInteger(result?.[k])&&result[k]>=0)metadata[k]=result[k];
    const wire=result?.rawResponse,wireStatus=Number(wire?.status??wire?.statusCode??0);
    const wireError=!!wire?.error||!!wire?.data?.error||(Number.isFinite(wireStatus)&&wireStatus>=400&&wireStatus<=599);
    if(wireStatus>=400&&wireStatus<=599)metadata.httpStatus=wireStatus;
    const reason=result?.reasoningExhausted?'reasoning-budget-exhausted':wireError?'provider-or-connection-error':wire!=null&&!String(result?.content??'').trim()?'empty-response':result?.error?'provider-or-connection-error':'empty-response';
    return {reason,...metadata};
}
export function createRiskProfileRunner(deps){
    return async function generate(chatId,{note='',signal=null,validate=()=>true,scope=deps.capture(),expansion=null,preset=null}={}){
        const id=String(chatId),epoch=deps.epoch(id),mode=expansion?(expansion.extreme?'extreme':'more'):'initial';
        const activeReason=()=>{try{
            if(!scope||scope.chatId!==id||!deps.active(scope))return 'chat changed';
            if(signal?.aborted)return 'cancelled by author';
            if(deps.operation(id)||deps.epoch(id)!==epoch)return 'story operation or chronology changed';
            if(validate()!==true)return 'editor or catalogue changed';
            return '';
        }catch{return 'editor unavailable';}};
        const active=()=>!activeReason();
        const trace=(status,reason,extra={})=>console.warn('[NWST ART profile] '+status+':',{mode,reason,...extra});
        const stopped=(reason,recoverableResponse=false)=>{
            const status=signal?.aborted?'cancelled':'stale';
            trace(status,reason||activeReason()||'source changed',{recoverable:recoverableResponse});
            return ready(status,{reason:reason||activeReason()||'source changed',recoverable:recoverableResponse});
        };
        if(!active())return stopped(activeReason());
        const key=JSON.stringify([scope.ownerType,scope.ownerId,id]);
        if(inFlight.has(key)){trace('busy','another profile request is already running');return ready('busy');}
        inFlight.add(key);
        let retained=false;
        try{
            const setting=deps.setting(id);
            if(!setting?.content?.trim()){trace('missing-setting','active Setting Context is empty');return ready('missing-setting');}
            const config=deps.planning();
            if(!config?.profile?.id){trace('missing-profile','Planning profile is unavailable');return ready('missing-profile');}
            const initial=[setting,deps.risk(id),deps.day(id),config].map(snapshot);
            const currentReason=()=>{try{
                const a=activeReason();if(a)return a;
                const now=[deps.setting(id),deps.risk(id),deps.day(id),deps.planning()].map(snapshot);
                const labels=['Setting Context changed','ART state or saved settings changed','story day changed','Planning connection changed'];
                return labels.find((_,i)=>now[i]!==initial[i])??'';
            }catch{return 'ART state or story recovery unavailable';}};
            const isCurrent=()=>!currentReason();
            const messages=expansion?buildRiskExpansionRequest(setting.content,note,expansion.categories,expansion.count,expansion.extreme):buildRiskProfileRequest(setting.content,note);
            if(!isCurrent())return stopped(currentReason());
            const result=await deps.send(config.profile,messages,{maxTokens:8192,validateBeforeSend:isCurrent});
            // Preserve the response BEFORE checking freshness. Never expose
            // another chat's text in the current UI or console after a switch.
            retained=remember(scope,setting,preset,result?.content);
            if(typeof result?.content==='string'&&result.content.trim()&&deps.active(scope)){
                if(new TextEncoder().encode(result.content).length<=PROFILE_LIMITS.responseBytes*2)console.info('[NWST ART profile] Model response:',result.content);
                else trace('response oversized','response exceeds diagnostic display bound',{chars:result.content.length});
            }
            if(!isCurrent())return stopped(currentReason(),retained);
            if(!result||result.error||result.reasoningExhausted||!result.content?.trim()){
                const diagnostic=safeProviderDetails(result);
                trace('provider-error',diagnostic.reason,diagnostic);
                return ready('provider-error',{diagnostic,recoverable:retained});
            }
            let profile;
            try{profile=expansion?parseRiskExpansionResponse(result.content,expansion.categories,expansion.count,expansion.extreme):prepareGeneratedRiskProfile(parseRiskProfileResponse(result.content));}
            catch(error){const reason=error?.code==='NWST_ART_PROFILE_INVALID'?error.reason:'invalid response';console.warn('[NWST ART profile] Rejected:',reason);return ready('invalid-output',{reason,recoverable:retained});}
            console.info('[NWST ART profile] Accepted:',expansion?profile.additions:profile.categories.map(c=>({type:c.type,eventNames:c.eventNames})),profile.warnings??[]);
            if(!isCurrent())return stopped(currentReason(),retained);
            return ready('ready',{profile,isCurrent,recoverable:retained});
        }catch(error){
            if(!active())return stopped(activeReason(),retained);
            const status=error?.code==='NWST_ART_PROFILE_INVALID'?'invalid-input':'error';
            const reason=error?.code==='NWST_ART_PROFILE_INVALID'?error.reason:'profile operation failed';
            trace(status,reason,{recoverable:retained});
            return ready(status,{reason,recoverable:retained});
        }finally{inFlight.delete(key);}
    };
}
// Lazy host adapter: importing the editor or rendering a panel does not load
// the provider path or initiate a request. Use the exact existing 
// ConnectionManager seam, including its synchronous queued-dispatch guard.
export async function generateAmbientRiskProfile(chatId,options={}){
    const scope=options.scope??captureChatScope(),epoch=getStoryOperationEpoch(String(chatId));
    const [{getSettingContextProfiles,getSettingContext,getCurrentDay},{getConnectionProfile},{getProfileById,generateWithProfileDetailed},{readAmbientRiskView}]=await Promise.all([
        import('../data/worldState.js?v=1.4.7'),import('../settings.js?v=1.4.7'),import('./connections.js?v=1.4.7'),import('../data/ambientRiskStorage.js?v=1.4.7')
    ]);
    const deps={
        capture:captureChatScope,active:isChatScopeActive,epoch:getStoryOperationEpoch,operation:getActiveStoryOperation,
        setting:id=>{const lib=getSettingContextProfiles(id);return {id:lib.activeProfileId,content:getSettingContext(id)};},
        risk:readAmbientRiskView,day:id=>getCurrentDay(id)?.elapsedStoryDays??0,
        planning:()=>{const configured=getConnectionProfile('planningLLM');const profile=configured?getProfileById(configured):null;const s=globalThis.SillyTavern?.getContext()?.extensionSettings?.nwst??{};return {configured,profile,thinking:[s.noThink,s.noThinkHard,s.noThinkProfiles,s.noThinkHardProfiles]};},
        send:generateWithProfileDetailed
    };
    // No fallback connection and no new profile. User-facing missing-profile
    // status is rendered by the caller (resolveProfile is not needed to toast).
    return createRiskProfileRunner(deps)(chatId,{...options,scope,validate:()=>getStoryOperationEpoch(String(chatId))===epoch&&(!options.validate||options.validate()===true)});
}
