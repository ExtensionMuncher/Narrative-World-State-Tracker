// Existing readers only: no chat access and no provider calls.
import { createRumorGuard } from './rumorGuard.js?v=1.4.6';
import { getChatData } from '../data/storage.js?v=1.4.6';
import { getSettingContextProfiles } from '../data/worldState.js?v=1.4.6';
import { getNotebook } from '../data/notebook.js?v=1.4.6';
import { captureChatScope, isChatScopeActive, nwstToast } from '../utils.js?v=1.4.6';
import { getStoryOperationEpoch } from '../lib/storyOperationLock.js?v=1.4.6';

export function captureRumorReader(chatId, {historical=false,genericPrompt=false,allowCompanion=false,sources={},validateContext=()=>true}={}) {
    const scope=captureChatScope(), epoch=getStoryOperationEpoch(chatId);
    if(scope?.chatId!==String(chatId))throw new Error('Rumor reader no longer owns the active chat.');
    const controls=getChatData(chatId,'rumorControls');
    const profiles=getSettingContextProfiles(chatId);
    const profileId=profiles.activeProfileId||'setting_unconfigured';
    const baseline=JSON.stringify(controls);
    const profileBaseline=JSON.stringify(profiles);
    const guard=createRumorGuard({controls,profileId,notebook:getNotebook(chatId),historical,sources});
    const validate=()=>scope?.chatId===String(chatId)&&isChatScopeActive(scope)
        &&epoch===getStoryOperationEpoch(chatId)
        &&JSON.stringify(getSettingContextProfiles(chatId))===profileBaseline
        &&JSON.stringify(getChatData(chatId,'rumorControls'))===baseline&&validateContext()===true;
    let held=0;
    return {
        active:guard.active, validate,
        assert(){if(!validate())throw new Error('Rumor reader context changed; retry the operation.');},
        prompt(context,options={}){return guard.prompt(context,{historical:historical||genericPrompt||options.historical===true,allowCompanion:allowCompanion&&options.allowCompanion!==false});},
        inspect(args){return guard.inspect(args);},
        allow(text,kind='fact',before=''){
            if(!guard.inspect({text,before,kind}).ok){held++;return false;}
            return true;
        },
        report(){if(held)nwstToast('Rumor integrity: held '+held+' related update(s) without independent evidence.','warning');}
    };
}

// Structured records can distribute one allegation across title, description,
// members or knowledge fields. Inspect the complete proposed record.
export function recordText(value) {
    if(typeof value==='string')return value;
    if(Array.isArray(value))return value.map(recordText).join(' ');
    if(value&&typeof value==='object')return Object.values(value).map(recordText).join(' ');
    return '';
}
export const socialField=field=>['offscreenPressure','currentToneAtmosphere'].includes(field)?'social':'fact';
export function protectReplacement(reader, incoming, before, kind='fact') {
    if(incoming===before)return incoming;
    return reader.allow(incoming,kind,before)?incoming:before;
}
// Batch seed may replace an entire section; preserve protected old rows,
// but don't freeze independent new rows in that same section.
export function protectNotebookSeed(reader, candidate, previous) {
    if(!reader.active)return candidate;
    for(const section of ['core','mystery']){
        const old=previous?.[section]||{}, raw=candidate[section];
        const input=raw&&typeof raw==='object'&&!Array.isArray(raw)?raw:{};
        const next={};
        for(const field of Object.keys(old)){
            const prior=Array.isArray(old[field])?old[field]:[];
            const proposed=Array.isArray(input[field])?input[field]:typeof input[field]==='string'?[input[field]]:[];
            const retained=prior.filter(b=>!proposed.includes(b)&&!reader.allow(b,'destructive'));
            if(field==='currentToneAtmosphere'&&retained.length){next[field]=retained;continue;}
            next[field]=[...new Set([...retained,...proposed.filter(b=>typeof b==='string'&&(prior.includes(b)||reader.allow(b,socialField(field))))])];
        }
        candidate[section]=next;
    }
    return candidate;
}
