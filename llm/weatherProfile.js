// Explicit, user-invoked profile assessment only. Never rolls a hazard.
import { getChatId, nwstToast } from '../utils.js?v=1.4.6';
import { getSettingContext, getSettingContextProfiles } from '../data/worldState.js?v=1.4.6';
import { makeDefaultWeatherProfile, getWeatherProfilesState, saveWeatherProfilesState, normalizeWeatherProfilesState } from '../data/severeWeather.js?v=1.4.6';
import { captureWeatherAssessmentGuard, captureWeatherWriteGuard, mutateChatData } from '../data/storage.js?v=1.4.6';
import { ASSESSMENT_IDS, assessmentInput, missingAssessmentIds, requiresAssessment, setWeatherAssessment, validLevel, legacyId } from '../data/weatherAssessments.js?v=1.4.6';
import { resolveProfile, generateWithProfile } from './connections.js?v=1.4.6';

const GUIDE='Levels: very_low (exceptionally unlikely), low, neutral (ordinary or uncertain), elevated, high; numeric 0 only for demonstrably unsuitable geography or physical setting, never uncertainty. For the original 13 severe-weather classifications use the five text levels (the legacy engine has no zero multiplier). Assess regional susceptibility, not whether an event is happening now. Do not invent geography, seasons, infrastructure or specific event dates.';
const SYSTEM='Classify ONLY the requested natural hazard IDs using the supplied weather-relevant regional facts. '+GUIDE+' Return JSON only: {"profiles":[{"id":"exact profile id","assessments":[{"id":"requested hazard id","level":"neutral"}]}]}. Do not repeat IDs, add unrequested keys or rewrite the profile. Omit an assessment if unable to answer.';
function parseJson(response) {
    let raw=String(response??'').trim();
    const fence=raw.match(/^\x60\x60\x60(?:json)?\s*([\s\S]*?)\x60\x60\x60$/i);
    if(fence)raw=fence[1].trim();
    try{return JSON.parse(raw)}catch{throw Error('Weather Profile analyzer returned invalid JSON.')}
}
const plain=v=>v&&typeof v==='object'&&!Array.isArray(v);
const list=v=>Array.isArray(v)&&v.every(x=>typeof x==='string')?[...new Set(v.map(x=>x.trim()).filter(Boolean))].slice(0,12):null;
const assertGuard=guard=>{if(!guard())throw Error('Weather profile assessment is stale or chronology changed. Refresh and retry.');};
// Restrict context to explicitly weather/environment-related sentences. No chat,
// notebooks, character library, ART or rumor sources are accessed.
const relevant=/\b(weather|location|located|region|country|city|prefecture|province|town|village|climat\w*|terrain|geograph\w*|coast\w*|island\w*|mountain\w*|river\w*|lake\w*|ocean\w*|forest\w*|desert\w*|arid|humid|temperat\w*|tropic\w*|snow\w*|rain\w*|storm\w*|season\w*|winter|summer|spring|autumn|monsoon\w*|volcan\w*|seismic\w*|earthquake\w*|flood\w*|elevation|latitude|pollution|wildfire\w*|fog|wind\w*|drought|ice|heat|cold|dry|wet|valley|plains|inland|urban|rural|tectonic\w*)\b/i;
function weatherContext(chatId){
    const lib=getSettingContextProfiles(chatId),active=lib.profiles.find(p=>p.id===lib.activeProfileId);
    return {id:lib.activeProfileId,name:active?.name||'',facts:String(getSettingContext(chatId)||'').split(/\n+|(?<=[.!?])\s+/).filter(s=>relevant.test(s)).join('\n').slice(0,8000)};
}
function validateAssessments(rows, requests){
    if(!Array.isArray(rows)||!rows.length)throw Error('No usable hazard assessments returned.');
    const requested=new Map(requests.map(p=>[p.id,new Set(p.hazardIds)])),out=new Map();
    for(const row of rows){
        if(!plain(row)||!requested.has(row.id)||out.has(row.id)||!Array.isArray(row.assessments)||!row.assessments.length||Object.keys(row).some(k=>!['id','assessments'].includes(k)))throw Error('Unexpected, duplicate or empty profile assessment.');
        const values=new Map();out.set(row.id,values);
        for(const item of row.assessments){
            if(!plain(item)||!requested.get(row.id).has(item.id)||values.has(item.id)||!validLevel(item.level)||(legacyId(item.id)&&item.level===0)||Object.keys(item).some(k=>!['id','level'].includes(k)))throw Error('Unexpected, duplicate or invalid hazard assessment.');
            values.set(item.id,item.level);
        }
    }
    return out;
}
const pending=new Set();
export function planWeatherProfileReconciliation(state,profileIds=null){
    if(profileIds!==null&&!Array.isArray(profileIds))throw Error('Invalid Weather Profile selection.');
    const ids=profileIds===null?null:new Set(profileIds.map(String));
    if(ids&&ids.size===0)return [];
    const seen=new Set();
    for(const p of state.profiles){if(seen.has(p.id))throw Error('Duplicate Weather Profile IDs; repair before reconciliation.');seen.add(p.id);}
    const selected=state.profiles.filter(p=>!ids||ids.has(p.id));
    if(selected.some(p=>p.naturalHazards?.schemaVersion!==1))throw Error('Unsupported Weather Profile assessment schema.');
    return selected.map(p=>({id:p.id,...assessmentInput(p),hazardIds:missingAssessmentIds(p)})).filter(p=>p.hazardIds.length);
}
export async function analyzeSettingContextToWeatherProfile(chatId=getChatId(),{activate=true,silent=false}={}){
    if(!chatId)throw Error('No active chat detected.');
    const guard=captureWeatherAssessmentGuard(chatId);assertGuard(guard);
    const libraryGuard=captureWeatherWriteGuard(chatId);
    const state=getWeatherProfilesState(chatId), context=weatherContext(chatId);
    if(!context.facts.trim()&&!context.name.trim())throw Error('No weather-relevant Setting Context is available.');
    const current=()=>guard()&&JSON.stringify(weatherContext(chatId))===JSON.stringify(context);
    // A queued model request may wait after the UI preflight. Do not send stale
    // creation work or attach to an unrelated request promise.
    const sendValid=()=>current()&&libraryGuard();
    const llm=resolveProfile('planningLLM');if(!llm)throw Error('No Planning LLM connection profile configured.');
    assertGuard(sendValid);
    const response=await generateWithProfile(llm,[
        {role:'system',content:'Create a concise regional climate/terrain profile. Return JSON only: {"name":"region","climate":["tags"],"terrain":["tags"],"characteristics":["traits"],"notes":"weather-relevant summary","assessments":[{"id":"requested hazard id","level":"neutral"}]}. '+GUIDE+' Use only supplied facts. Do not summarize plot or people. Return only requested IDs, no duplicates.'},
        {role:'user',content:JSON.stringify({context,hazardIds:ASSESSMENT_IDS})}
    ],{maxTokens:2400,validateBeforeSend:sendValid});
    assertGuard(sendValid);
    const parsed=parseJson(response);
    if(!plain(parsed)||Object.keys(parsed).some(k=>!['name','climate','terrain','characteristics','notes','assessments'].includes(k))||typeof parsed.name!=='string'||!parsed.name.trim()||!list(parsed.climate)||!list(parsed.terrain)||!list(parsed.characteristics)||typeof parsed.notes!=='string')throw Error('Invalid weather profile structure.');
    const profile=makeDefaultWeatherProfile(parsed.name.trim());
    Object.assign(profile,{climate:list(parsed.climate),terrain:list(parsed.terrain),characteristics:list(parsed.characteristics),notes:parsed.notes.trim()});
    const assessments=validateAssessments([{id:profile.id,assessments:parsed.assessments}],[{id:profile.id,hazardIds:ASSESSMENT_IDS}]).get(profile.id);
    for(const [id,level] of assessments)setWeatherAssessment(profile,id,level,'llm');
    state.profiles.push(profile);if(activate)state.activeProfileId=profile.id;
    await saveWeatherProfilesState(chatId,state,current);
    assertGuard(current);
    if(!silent)nwstToast('Weather Profile created: '+profile.name,'success');
    return profile;
}
export async function analyzeRegionalHazardsForProfiles(chatId=getChatId(),{profileIds=null,silent=false}={}){
    if(!chatId)throw Error('No active chat detected.');
    const guard=captureWeatherAssessmentGuard(chatId);assertGuard(guard);
    const state=getWeatherProfilesState(chatId);
    const plan=planWeatherProfileReconciliation(state,profileIds);
    // A complete or explicitly empty selection resolves no connection and sends no request.
    if(!plan.length){if(!silent)nwstToast('Weather Profiles are up to date.','info');return [];}
    // Single flight for this actual chat guard, conservative across same filename.
    if(pending.has(chatId))throw Error('A Weather Profile reconciliation is already running.');
    pending.add(chatId);
    try{
        const llm=resolveProfile('planningLLM');if(!llm)throw Error('No Planning LLM connection profile configured.');
        const updated=new Set();
        // Bounded one-profile batches; partial valid responses are committed
        // individually, remaining fields are requested only on the next run.
        for(const target of plan){
            assertGuard(guard);
            const initial=state.profiles.find(p=>p.id===target.id);
            const fresh=getWeatherProfilesState(chatId).profiles.find(p=>p.id===target.id);
            if(!fresh||JSON.stringify(assessmentInput(fresh))!==JSON.stringify(assessmentInput(initial)))continue;
            const ids=target.hazardIds.filter(id=>requiresAssessment(fresh.naturalHazards.assessments[id],id)&&JSON.stringify(fresh.naturalHazards.assessments[id])===JSON.stringify(initial.naturalHazards.assessments[id]));
            if(!ids.length)continue;
            const cap=(v,n)=>String(v??'').slice(0,n);
            const tags=v=>Array.isArray(v)?v.slice(0,24).map(x=>cap(x,120)):[];
            const packet={id:target.id,name:cap(target.name,200),climate:tags(target.climate),terrain:tags(target.terrain),characteristics:tags(target.characteristics),notes:cap(target.notes,2400),hazardIds:ids};
            // Revalidate at actual dispatch, not just before enqueue. If the
            // captured packet became stale, reject/defer it without paying for
            // any obsolete field. After dispatch, the existing field-level
            // merge still preserves disjoint valid results.
            const sendValid=()=>{
                if(!guard())return false;
                const current=getWeatherProfilesState(chatId).profiles.find(p=>p.id===target.id);
                if(!current||current.naturalHazards?.schemaVersion!==1||JSON.stringify(assessmentInput(current))!==JSON.stringify(assessmentInput(initial)))return false;
                return ids.every(id=>requiresAssessment(current.naturalHazards.assessments[id],id)&&JSON.stringify(current.naturalHazards.assessments[id])===JSON.stringify(initial.naturalHazards.assessments[id]));
            };
            const response=await generateWithProfile(llm,[{role:'system',content:SYSTEM},{role:'user',content:JSON.stringify({profiles:[packet]})}],{maxTokens:Math.min(2400,200+ids.length*55),validateBeforeSend:sendValid});
            assertGuard(guard);
            if(!response&&!sendValid())throw Error('Weather Profile assessment changed before provider dispatch. Refresh and retry.');
            const parsed=parseJson(response);
            if(!plain(parsed)||Object.keys(parsed).some(k=>k!=='profiles'))throw Error('Invalid assessment envelope.');
            const values=validateAssessments(parsed.profiles,[packet]).get(target.id);
            let applied=0;
            await mutateChatData(chatId,'weatherProfiles',raw=>{
                const next=normalizeWeatherProfilesState(raw);
                const p=next.profiles.find(p=>p.id===target.id);
                if(!p||JSON.stringify(assessmentInput(p))!==JSON.stringify(assessmentInput(initial)))return undefined;
                for(const [id,level] of values){
                    if(JSON.stringify(p.naturalHazards.assessments[id])!==JSON.stringify(initial.naturalHazards.assessments[id]))continue;
                    if(setWeatherAssessment(p,id,level,'llm'))applied++;
                }
                return applied?next:undefined;
            },guard);
            if(applied)updated.add(target.id);
        }
        assertGuard(guard);
        const result=getWeatherProfilesState(chatId).profiles.filter(p=>updated.has(p.id));
        if(!silent)nwstToast(result.length?'Weather Profile assessments updated.':'No missing fields were changed.','info');
        return result;
    }finally{pending.delete(chatId);}
}
