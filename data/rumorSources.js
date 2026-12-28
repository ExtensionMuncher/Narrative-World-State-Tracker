import * as snapshotStorage from './storage.js?v=1.4.6';
// Narrow read-only interface for the dedicated rumor request. Only
// the data-side projector sees notebook objects; no raw chat/HI is returned.
import { getChatData, isRumorExposureDurable, captureRumorPermissionValidity, readStoredAmbientRisk, isAmbientRiskPromptCurrent } from './storage.js?v=1.4.6';
import { getSettingContext, getSettingContextProfiles } from './worldState.js?v=1.4.6';
import { captureChatScope, isChatScopeActive } from '../utils.js?v=1.4.6';
import { getRumorControls } from './rumorMill.js?v=1.4.6';
import { makePrivateProjectionFilter } from './rumorPrivacy.js?v=1.4.6';
import { projectRumorRecords } from './rumorProjection.js?v=1.4.6';
export async function captureRumorSources(chatId) {
    const scope=captureChatScope();
    if (!scope || scope.chatId!==String(chatId)) throw new Error('Active chat changed.');
    const keys=['worldState','communities','notebook','events','settingContext','settingContextProfiles','rumorMill','rumorControls'];
    const snapshots=Object.fromEntries(keys.map(k=>[k,getChatData(chatId,k)]));
    const serialized=Object.fromEntries(keys.map(k=>[k,JSON.stringify(snapshots[k])]));
    const authorizationCurrent=captureRumorPermissionValidity(chatId);
    const sourcesCurrent=()=>isChatScopeActive(scope)&&keys.every(k=>JSON.stringify(getChatData(chatId,k))===serialized[k]);
    const controls=typeof structuredClone==='function'?structuredClone(getRumorControls(chatId)):JSON.parse(JSON.stringify(getRumorControls(chatId)));
    // Uncertain native permission state cannot authorize fresh disclosures.
    if(!isRumorExposureDurable(chatId))controls.secretPermissions={};
    // Do not turn an unavailable ART record into a failure of ordinary gossip.
    let art=null;
    const pending=()=>(snapshotStorage.hasPendingStorySnapshot?snapshotStorage.hasPendingStorySnapshot(chatId):Object.values(getChatData(chatId,'snapshots')||{}).some(x=>x?.pendingDayAdvance||x?.pendingTimeSkip));
    if(isAmbientRiskPromptCurrent(chatId)&&!pending())try{art=readStoredAmbientRisk(chatId);}catch{}
    const artBaseline=JSON.stringify(art);
    const artCurrent=()=>{try{return isAmbientRiskPromptCurrent(chatId)&&!pending()&&JSON.stringify(readStoredAmbientRisk(chatId))===artBaseline;}catch{return false;}};
    const result=await projectRumorRecords({
        profileId:getSettingContextProfiles(chatId).activeProfileId || 'setting_unconfigured',
        setting:getSettingContext(chatId), world:snapshots.worldState,
        communities:snapshots.communities, notebook:snapshots.notebook,
        events:snapshots.events, art, day:snapshots.worldState?.currentDay?.elapsedStoryDays
    },controls);
    // A valid grant can also authorize dependent rumor context even when
    // its hint is not among the offered excerpts. Bind both to the same fence.
    const usesAuthorization=Boolean(result.validSecretDependencies?.length);
    const isCurrent=({requiresAuthorization=usesAuthorization,forCommit=false}={})=>
        sourcesCurrent()&&(!result.records.some(r=>r.kind==='art')||artCurrent())&&(!requiresAuthorization||(authorizationCurrent()&&
            (forCommit||isRumorExposureDurable(chatId))));
    // Native semantic persistence temporarily marks its own exposure ledger
    // pending. Only the native commit guard may use the narrower authorization
    // fence; capture, queued dispatch and model reply use full durability.
    if (!isCurrent()) throw new Error('Rumor sources changed during projection.');
    return { projection:result, isCurrent, safe:makePrivateProjectionFilter(snapshots.notebook) };
}

export async function getRumorSources(chatId) { return (await captureRumorSources(chatId)).projection; }
