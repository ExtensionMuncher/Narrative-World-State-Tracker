import {validateTypedWeather} from './weatherEvidence.js?v=1.4.7';
// CP04: bounded categorical committed observations; CP05 invokes its separate
// atmospheric producer at successful forward boundaries. No forecast/chat
// reads, wall clock, direct RNG, provider calls or extra persistence lane.
import { defaultNaturalHazardRuntime } from './naturalHazards.js?v=1.4.7';
import { advanceAtmosphericRuntime, validateAtmosphericRuntime, rebaseAtmosphericRuntime, atmosphericPhase, atmosphericDomainReady, ATMOSPHERIC_DEFS } from './atmosphericHazards.js?v=1.4.7';

import { advanceEnvironmentalRuntime,validateEnvironmentalRuntime,rebaseEnvironmentalRuntime,environmentalDomainReady,environmentalPhase,environmentalEvidence,ENVIRONMENTAL_DEFS } from './environmentalHazards.js?v=1.4.7';

import { advanceGeologicalRuntime,validateGeologicalRuntime,rebaseGeologicalRuntime,geologicalDomainReady,geologicalPhase,GEOLOGICAL_DEFS } from './geologicalHazards.js?v=1.4.7';

import {advanceHazardCascades,validateHazardCascades,rebaseHazardCascades,cascadeIncidents} from './hazardCascades.js?v=1.4.7';

export const OBSERVATION_LIMIT = 90;
export const OPPORTUNITY_LIMIT = 90;
export const OBSERVATION_REVISION = 1;
const P = ['unknown','dry','rain','heavy_rain','snow','heavy_snow','mixed'];
const T = ['unknown','cold','mild','hot'];
const W = ['unknown','calm','windy','strong'];
const copy = x => JSON.parse(JSON.stringify(x));
const integer = x => Number.isSafeInteger(x);
const unknown = () => ({precipitation:'unknown',temperature:'unknown',wind:'unknown'});
const safeDay = d => integer(d);
const dayKey = (r,d) => JSON.stringify(['nwst-hazard-day',OBSERVATION_REVISION,r.timelineOrigin,d-r.originElapsedDay]);

// Intentionally exact categorical tokens, never substring match ("no rain",
// "chance of rain", "rain tomorrow", etc.). Only committed Current Day text
// may be supplied by the adapter; a forecast entry is never passed here.
const acceptedWeather = Object.freeze({
    'clear':{precipitation:'dry'}, 'sunny':{precipitation:'dry'},
    'mostly sunny':{precipitation:'dry'}, 'dry':{precipitation:'dry'},
    'light rain':{precipitation:'rain'}, 'rain':{precipitation:'rain'},
    'moderate rain':{precipitation:'rain'}, 'heavy rain':{precipitation:'heavy_rain'},
    'torrential rain':{precipitation:'heavy_rain'}, 'snow':{precipitation:'snow',temperature:'cold'},
    'light snow':{precipitation:'snow',temperature:'cold'}, 'heavy snow':{precipitation:'heavy_snow',temperature:'cold'},
    'rain and snow':{precipitation:'mixed'}, 'hot':{temperature:'hot'},
    'cold':{temperature:'cold'}, 'mild':{temperature:'mild'},
    'windy':{wind:'windy'}, 'strong winds':{wind:'strong'}, 'calm':{wind:'calm'}
});
const activeSignals = Object.freeze({
    torrential_rain:{precipitation:'heavy_rain'}, prolonged_heavy_rain:{precipitation:'heavy_rain'},
    tropical_cyclone:{precipitation:'heavy_rain',wind:'strong'},
    severe_thunderstorm:{precipitation:'rain',wind:'strong'},
    heavy_snow:{precipitation:'heavy_snow',temperature:'cold'},
    blizzard:{precipitation:'heavy_snow',temperature:'cold',wind:'strong'},
    snow_squall:{precipitation:'snow',temperature:'cold'},
    ice_storm:{precipitation:'mixed',temperature:'cold'},
    cold_wave:{temperature:'cold'}, heat_wave:{temperature:'hot'},
    windstorm:{wind:'strong'}, dust_storm:{wind:'strong'}
});

function categoricalWeather(value) {
    const text=typeof value==='string'?value.trim().toLowerCase().replace(/\s+/g,' ').replace(/[.!]$/,''):'';
    return Object.hasOwn(acceptedWeather,text)?acceptedWeather[text]:null;
}
export function makeCommittedWeatherMarker(runtime,id,elapsedDay,text,typed) {
    if(!validateObservationRuntime(runtime,id)||!runtime.observing||runtime.cursor!==elapsedDay)return null;
    if(arguments.length>=5){
        const fields=validateTypedWeather(typed);
        return fields&&typeof text==='string'&&text.trim()?{profileId:id,elapsedDay,dayKey:dayKey(runtime,elapsedDay),...fields,evidenceRevision:2,weatherText:text}:null;
    }
    const fields=categoricalWeather(text);
    return fields?{profileId:id,elapsedDay,dayKey:dayKey(runtime,elapsedDay),...unknown(),...fields}:null;
}
// Accept old exact-label markers only when the stored envelope matches the
// historical binding; never manufacture evidence for a previously unmarked day.
export function validateCommittedWeatherMarker(runtime,id,day){
    const stored=day?.hazardWeatherObservation;
    if(!stored||typeof stored!=='object')return null;
    const typed=stored.evidenceRevision===2;
    if(typed&&stored.weatherText!==day.weatherToday)return null;
    if(!typed&&Object.hasOwn(stored,'evidenceRevision'))return null;
    const marker=typed?makeCommittedWeatherMarker(runtime,id,day.elapsedStoryDays,day.weatherToday,{precipitation:stored.precipitation,temperature:stored.temperature,wind:stored.wind}):makeCommittedWeatherMarker(runtime,id,day.elapsedStoryDays,day.weatherToday);
    return marker&&Object.keys(marker).length===Object.keys(stored).length&&Object.keys(marker).every(k=>Object.hasOwn(stored,k)&&stored[k]===marker[k])?marker:null;
}
export function committedWeatherSignal(day, activeSystem, active, runtime, id) {
    const fields=unknown(), sourceByField={precipitation:'unknown',temperature:'unknown',wind:'unknown'};
    const ordinary=validateCommittedWeatherMarker(runtime,id,day);
    if(ordinary)for(const k of Object.keys(fields))if(ordinary[k]!=='unknown'){fields[k]=ordinary[k];sourceByField[k]='committed_current_day';}
    const severe=active&&Object.hasOwn(activeSignals,activeSystem?.type)?activeSignals[activeSystem.type]:null;
    if(severe)for(const [k,v] of Object.entries(severe)){fields[k]=v;sourceByField[k]='active_v1';}
    // A valid explicit all-unknown envelope carries no observed signal.
    // Establish provenance from actual known fields, not marker presence.
    const hasOrdinary=Object.values(sourceByField).includes('committed_current_day');
    return {...fields,sourceByField,provenance:severe?'active_v1':hasOrdinary?'committed_current_day':'unknown',certainty:severe?'authoritative_proxy':hasOrdinary?'categorical_proxy':'unknown'};
}

// A record's evidence fields and reason must agree, not merely belong to
// independent enums. Contradictory imported gaps must stay opaque/inert.
function consistentObservationProvenance(o) {
    const sources=['precipitation','temperature','wind'].map(k=>o.sourceByField?.[k]);
    const known=sources.some(x=>x!=='unknown');
    if(!known)return o.provenance==='unknown'&&o.certainty==='unknown'&&o.reason!=='committed_boundary';
    if(o.reason!=='committed_boundary')return false;
    return sources.includes('active_v1')
        ?o.provenance==='active_v1'&&o.certainty==='authoritative_proxy'
        :o.provenance==='committed_current_day'&&o.certainty==='categorical_proxy';
}

export function validateObservationRuntime(r,profileId) {
    if(!r||r.schemaVersion!==1||r.observationRevision!==OBSERVATION_REVISION||r.timelineOrigin!==JSON.stringify(['profile',profileId])||
        !safeDay(r.originElapsedDay)||!safeDay(r.cursor)||!safeDay(r.cursor-r.originElapsedDay)||r.cursor<r.originElapsedDay||typeof r.observing!=='boolean'||
        !Array.isArray(r.observations)||r.observations.length!==Math.min(OBSERVATION_LIMIT,r.cursor-r.originElapsedDay)||!Array.isArray(r.opportunities)||r.opportunities.length>OPPORTUNITY_LIMIT||
        !validateAtmosphericRuntime(r,profileId,OPPORTUNITY_LIMIT)||!validateEnvironmentalRuntime(r,profileId,OPPORTUNITY_LIMIT)||!validateGeologicalRuntime(r,profileId,OPPORTUNITY_LIMIT)||!validateHazardCascades(r,profileId,OPPORTUNITY_LIMIT))return false;
    const validKey=(v,upper)=>v&&v.profileId===profileId&&safeDay(v.elapsedDay)&&v.elapsedDay>=r.originElapsedDay&&v.elapsedDay<=upper&&v.dayKey===dayKey(r,v.elapsedDay);
    if(!r.observations.every((o,i,a)=>validKey(o,r.cursor-1)&&(!i||o.elapsedDay===a[i-1].elapsedDay+1)&&P.includes(o.precipitation)&&T.includes(o.temperature)&&W.includes(o.wind)&&['committed_boundary','unrecognized_current_day','unverified_region_or_warmup','inactive_region','unobserved_gap'].includes(o.reason)&&['precipitation','temperature','wind'].every(k=>o[k]==='unknown'?o.sourceByField?.[k]==='unknown':['active_v1','committed_current_day'].includes(o.sourceByField?.[k]))&&
        consistentObservationProvenance(o)))return false;
    if(r.observations.length&&r.observations.at(-1).elapsedDay!==r.cursor-1)return false;
    // Verify retained environmental evidence against CP04 closed-day data,
    // where its entire rolling window is still available. Older bounded
    // evidence remains a historical snapshot, never fabricated on read.
    if(r.environmental){
        const checked=new Map(),first=r.observations[0]?.elapsedDay;
        const evidenceAt=day=>{
            if(first>Math.max(r.originElapsedDay,day-30))return null;
            if(!checked.has(day)){
                const rows=r.observations.filter(o=>o.elapsedDay<day);
                const earlier={observations:rows};
                checked.set(day,environmentalEvidence(earlier,accumulateClosedRows(earlier),day));
            }
            return checked.get(day);
        };
        for(const row of r.environmental.opportunities){
            const evidence=evidenceAt(row.elapsedDay);
            if(evidence&&Object.keys(evidence).some(k=>evidence[k]!==row.evidence[k]))return false;
        }
        for(const x of [...r.environmental.active,...r.environmental.history]){
            if(x.resolvedElapsedDay===null)continue;
            const evidence=evidenceAt(x.resolvedElapsedDay);
            if(evidence&&evidence[ENVIRONMENTAL_DEFS[x.hazardId].proxy]!==x.resolutionValue)return false;
        }
    }
    if(r.geological){
        const checked=new Map(),first=r.observations[0]?.elapsedDay;
        for(const row of r.geological.opportunities){
            if(first>Math.max(r.originElapsedDay,row.elapsedDay-30))continue;
            if(!checked.has(row.elapsedDay))checked.set(row.elapsedDay,accumulateClosedRows({observations:r.observations.filter(o=>o.elapsedDay<row.elapsedDay)}));
            const a=checked.get(row.elapsedDay);
            if(row.evidence.saturation!==a.saturation.value||row.evidence.dryness!==a.dryness.value)return false;
        }
    }
    if(r.cascades){
        const checked=new Map(),first=r.observations[0]?.elapsedDay;
        for(const row of r.cascades.rows){
            if(first>Math.max(r.originElapsedDay,row.elapsedDay-30))continue;
            if(!checked.has(row.elapsedDay))checked.set(row.elapsedDay,accumulateClosedRows({observations:r.observations.filter(o=>o.elapsedDay<row.elapsedDay)}));
            const a=checked.get(row.elapsedDay);
            if(['dryness','saturation','snowLoad'].some(k=>row.evidence[k]!==a[k].value))return false;
        }
    }
    return r.opportunities.every((o,i,a)=>validKey(o,r.cursor)&&o.elapsedDay>r.originElapsedDay&&o.kind==='landing'&&o.outcome==='not_evaluated'&&(!i||a[i-1].elapsedDay<o.elapsedDay));
}
function newRuntime(id,from) {
    return {...defaultNaturalHazardRuntime(),observationRevision:OBSERVATION_REVISION,timelineOrigin:JSON.stringify(['profile',id]),originElapsedDay:from,cursor:from,observing:false};
}
function observation(r,id,day,signal=null,reason='unobserved_gap') {
    return {profileId:id,dayKey:dayKey(r,day),elapsedDay:day,...(signal||{...unknown(),sourceByField:{precipitation:'unknown',temperature:'unknown',wind:'unknown'},provenance:'unknown',certainty:'unknown'}),reason:signal?.provenance!=='unknown'&&signal?'committed_boundary':reason};
}

// Runtime envelopes are installed only by explicit successful forward
// chronology. Unsupported/corrupt runtime is preserved, never coerced.
export function prepareObservationAdvance(previous,next,{fromElapsedDay,targetElapsedDay,priorDay,isActiveSystem,ownerId=null}) {
    if(!safeDay(fromElapsedDay)||fromElapsedDay<0||!safeDay(targetElapsedDay)||targetElapsedDay<=fromElapsedDay)return false;
    let changed=false;
    for(const p of next.profiles) {
        const old=previous.profiles.find(x=>x.id===p.id);
        if(!old||previous.profiles.filter(x=>x.id===p.id).length!==1)continue;
        const selected=previous.enabled===true&&previous.activeProfileId===p.id;
        const existing=old.naturalHazardRuntime;
        if(existing!==undefined&&!validateObservationRuntime(existing,p.id))continue;
        if(existing===undefined&&!selected)continue;
        const r=existing===undefined?newRuntime(p.id,fromElapsedDay):copy(existing);
        if(r.cursor>=targetElapsedDay||r.cursor>fromElapsedDay)continue;
        const continuous=selected&&r.observing&&r.cursor===fromElapsedDay&&priorDay?.elapsedStoryDays===fromElapsedDay;
        const start=Math.max(r.cursor,targetElapsedDay-OBSERVATION_LIMIT);
        const added=[];
        for(let d=start;d<targetElapsedDay;d++){
            if(d===fromElapsedDay&&continuous){
                added.push(observation(r,p.id,d,committedWeatherSignal(priorDay,old.activeSystem,isActiveSystem(old.activeSystem,d),r,p.id),'unrecognized_current_day'));
            } else added.push(observation(r,p.id,d,null,d===fromElapsedDay?(selected?'unverified_region_or_warmup':'inactive_region'):'unobserved_gap'));
        }
        r.observations=[...r.observations,...added].slice(-OBSERVATION_LIMIT);
        r.cursor=targetElapsedDay;
        r.observing=selected;
        // This is the boundary cursor, NOT a simulated per-hazard no-event.
        // Future producers will record their actual independent outcomes.
        if(selected)r.opportunities=[...r.opportunities,{profileId:p.id,elapsedDay:targetElapsedDay,dayKey:dayKey(r,targetElapsedDay),kind:'landing',outcome:'not_evaluated'}].slice(-OPPORTUNITY_LIMIT);
        advanceAtmosphericRuntime(r,p,targetElapsedDay,ownerId,selected);
        const accumulation=accumulateClosedRows(r);
        advanceEnvironmentalRuntime(r,p,targetElapsedDay,ownerId,selected,accumulation);
        advanceGeologicalRuntime(r,p,targetElapsedDay,ownerId,selected,accumulation);
        advanceHazardCascades(r,p,targetElapsedDay,ownerId,selected,accumulation);
        p.naturalHazardRuntime=r;
        changed=true;
    }
    return changed;
}

// Stop trusting the Current Day prose after a region/master change until a
// new boundary establishes region continuity. No past observations erased.
export function invalidateObservationContinuity(previous,next) {
    if(previous?.activeProfileId===next.activeProfileId&&!!previous?.enabled===!!next.enabled)return;
    for(const p of next.profiles||[])if(validateObservationRuntime(p.naturalHazardRuntime,p.id))p.naturalHazardRuntime.observing=false;
}
export function rebaseObservationRuntime(r,id,delta) {
    if(!validateObservationRuntime(r,id)||!integer(delta))return r;
    const next=copy(r);
    next.originElapsedDay+=delta;next.cursor+=delta;
    for(const row of [...next.observations,...next.opportunities])row.elapsedDay+=delta;
    rebaseAtmosphericRuntime(next,delta);
    rebaseEnvironmentalRuntime(next,delta);
    rebaseGeologicalRuntime(next,delta);
    rebaseHazardCascades(next,delta);
    if(!validateObservationRuntime(next,id))throw Error('Hazard observation rebase exceeds valid chronology.');
    return next;
}

// Dimensionless narrative proxies, never measured rainfall/snow depth or
// hazard triggers. Unknowns interrupt the contiguous sample window.
export function observationAccumulation(r,id) {
    const empty={ready:false,known:0,value:null};
    if(!validateObservationRuntime(r,id))return {saturation:empty,dryness:empty,snowLoad:empty};
    return accumulateClosedRows(r);
}
function accumulateClosedRows(r){
    const rolling=(window,min,project)=>{
        let value=0,known=0;
        for(const o of r.observations.slice(-window)){
            const n=project(o);
            if(n===null){value=0;known=0;continue;}
            value=Math.min(100,Math.max(0,value+n));known++;
        }
        return {ready:known>=min,known,value:known>=min?value:null};
    };
    const wet=o=>({dry:-12,rain:18,heavy_rain:36,snow:4,heavy_snow:8,mixed:10})[o.precipitation]??null;
    const dry=o=>({dry:8,rain:-18,heavy_rain:-32,snow:-4,heavy_snow:-8,mixed:-10})[o.precipitation]??null;
    const snow=o=>o.temperature==='hot'?-24:o.temperature==='mild'?-12:
        o.precipitation==='unknown'||o.temperature==='unknown'?null:o.precipitation==='heavy_snow'?28:o.precipitation==='snow'?12:o.precipitation==='mixed'?2:0;
    return {saturation:rolling(14,3,wet),dryness:rolling(30,7,dry),snowLoad:rolling(30,3,snow)};
}

export function observationSummary(profile,currentElapsedDay) {
    if(!profile)return 'No active Weather Profile.';
    const r=profile.naturalHazardRuntime;
    if(r===undefined)return 'Not started — observations begin on a successful story-day advance.';
    if(!validateObservationRuntime(r,profile.id)||r.cursor!==currentElapsedDay)return 'Observation timeline unavailable or out of date.';
    const known=r.observations.filter(o=>o.provenance!=='unknown').length;
    const a=observationAccumulation(r,profile.id);
    return `${r.observations.length} closed days · ${known} with observed signals · ${r.observations.length-known} unknown. `+
        `Saturation: ${a.saturation.ready?'ready':'warming up'} · Dryness: ${a.dryness.ready?'ready':'warming up'} · Snow load: ${a.snowLoad.ready?'ready':'warming up'}.`;
}

// A profile-only bundle is configuration, not an authorized timeline import.
// Supported CP04 runtime is retained only with its matching saved world day.
// Opaque unsupported runtime remains preserved and unused.
export function reconcileImportedObservationRuntime(state, importedWorld, currentElapsedDay) {
    for(const p of (Array.isArray(state?.profiles)?state.profiles:[])){
        if(!p||typeof p!=='object')continue;
        const r=p.naturalHazardRuntime;
        if(validateObservationRuntime(r,p.id)&&(!importedWorld||r.cursor!==currentElapsedDay))delete p.naturalHazardRuntime;
    }
}

// UI only: no event generation, no forecast or narrative injection.
export function atmosphericProjection(profile,day,masterEnabled=true){
    const r=profile?.naturalHazardRuntime;
    if(!profile||!validateObservationRuntime(r,profile.id)||r.cursor!==day)return {active:[],history:[],status:r?'Atmospheric timeline unavailable or out of date.':'No atmospheric history yet.'};
    const item=x=>({...x,label:ATMOSPHERIC_DEFS[x.hazardId].label,phase:atmosphericPhase(x,day)});
    const configured=atmosphericDomainReady(profile);
    const rows=r.hazardOpportunities||[];
    const today=rows.filter(x=>x.elapsedDay===day);
    return {active:r.active.map(item),history:r.history.map(item),status:(!masterEnabled?'New atmospheric formation paused: Severe Weather disabled.':configured?'Atmospheric generation enabled.':'New atmospheric formation disabled or frequency not selected.')+
        (today.length?' Landing: '+today.filter(x=>x.outcome==='formed').length+' formed, '+today.filter(x=>x.outcome==='no_event').length+' no event, '+today.filter(x=>x.outcome==='blocked').length+' ineligible.':' No atmospheric opportunities recorded for this landing.')};
}

export function environmentalProjection(profile,day,masterEnabled=true){
 const r=profile?.naturalHazardRuntime;
 if(!profile||!validateObservationRuntime(r,profile.id)||r.cursor!==day)return {active:[],history:[],status:r?'Environmental timeline unavailable or out of date.':'No environmental history yet.'};
 const item=x=>({...x,label:x.variant==='surge'?'Surge Flood':x.variant?({flash:'Flash Flood',river:'River Flood',urban:'Urban Flood',coastal_rain:'Coastal Rain Flood'}[x.variant]):ENVIRONMENTAL_DEFS[x.hazardId].label,phase:environmentalPhase(x,day)});
 const rows=r.environmental?.opportunities.filter(x=>x.elapsedDay===day)||[];
 return {active:[...(r.environmental?.active||[]),...cascadeIncidents(r).filter(x=>x.hazardId!=='tsunami'&&x.recoveryEndElapsedDay>=day)].map(item),history:[...(r.environmental?.history||[]),...cascadeIncidents(r).filter(x=>x.hazardId!=='tsunami'&&x.recoveryEndElapsedDay<day)].sort((a,b)=>a.startElapsedDay-b.startElapsedDay||a.instanceId.localeCompare(b.instanceId)).slice(-90).map(item),status:(!masterEnabled?'New environmental formation paused: Severe Weather disabled.':environmentalDomainReady(profile)?'Environmental generation enabled.':'New environmental formation disabled or frequency not selected.')+(rows.length?' Landing: '+rows.filter(x=>x.outcome==='formed').length+' formed, '+rows.filter(x=>x.outcome==='no_event').length+' no event, '+rows.filter(x=>x.outcome==='blocked').length+' ineligible.':' No environmental opportunities recorded for this landing.')};
}

export function geologicalProjection(profile,day,masterEnabled=true){
 const r=profile?.naturalHazardRuntime;
 if(!profile||!validateObservationRuntime(r,profile.id)||r.cursor!==day)return {active:[],history:[],status:r?'Geological timeline unavailable or out of date.':'No geological history yet.'};
 const item=x=>({...x,label:GEOLOGICAL_DEFS[x.hazardId].label,phase:geologicalPhase(x,day)});
 const rows=r.geological?.opportunities.filter(x=>x.elapsedDay===day)||[];
 return {active:[...(r.geological?.active||[]),...cascadeIncidents(r).filter(x=>x.hazardId==='tsunami'&&x.recoveryEndElapsedDay>=day)].map(item),history:[...(r.geological?.history||[]),...cascadeIncidents(r).filter(x=>x.hazardId==='tsunami'&&x.recoveryEndElapsedDay<day)].sort((a,b)=>a.startElapsedDay-b.startElapsedDay||a.instanceId.localeCompare(b.instanceId)).slice(-90).map(item),status:(!masterEnabled?'New geological formation paused: Severe Weather disabled.':geologicalDomainReady(profile)?'Geological generation enabled.':'New geological formation disabled or frequency not selected.')+(rows.length?' Landing: '+rows.filter(x=>x.outcome==='formed').length+' formed, '+rows.filter(x=>x.outcome==='no_event').length+' no event, '+rows.filter(x=>x.outcome==='blocked').length+' ineligible.':' No geological opportunities recorded for this landing.')};
}

// CP08 internal canonical projection. No raw ledger or opaque key is rendered
// into model/UI text. Caller must supply the current committed selected day.
const weatherFacing=new Set([...Object.keys(ATMOSPHERIC_DEFS),'fire_weather','drought','wildfire_smoke','extreme_air_pollution','volcanic_ashfall']);
const hazardLabel=(h,variant)=>{
 if(h==='flood'&&variant)return {flash:'Flash Flood',river:'River Flood',urban:'Urban Flood',coastal_rain:'Coastal Rain Flood',surge:'Surge Flood'}[variant]||'Flooding';
 return ATMOSPHERIC_DEFS[h]?.label||ENVIRONMENTAL_DEFS[h]?.label||GEOLOGICAL_DEFS[h]?.label||'Hazard';
};
export function canonicalHazardProjection(profile,day){
 const r=profile?.naturalHazardRuntime;
 if(!profile||!validateObservationRuntime(r,profile.id)||r.cursor!==day)return [];
 const direct=[...r.active,...r.history,...(r.environmental?.active||[]),...(r.environmental?.history||[]),...(r.geological?.active||[]),...(r.geological?.history||[]),...cascadeIncidents(r)];
 const map=new Map(direct.map(x=>[x.instanceId,x]));
 const result=direct.filter(x=>x.startElapsedDay<=day&&x.recoveryEndElapsedDay>=day&&x.warningPhase==='observed').map(x=>{
  const parentId=x.parentId??x.parentIds?.[0]??(x.hazardId==='wildfire_smoke'?r.environmental?.opportunities.find(o=>o.opportunityId===x.instanceId)?.fireId:null);
  const parent=map.get(parentId);
  return {id:x.instanceId,hazardId:x.hazardId,label:hazardLabel(x.hazardId,x.variant),severity:x.severity,phase:x.endElapsedDay>=day?'active':'recovery',start:x.startElapsedDay,end:x.endElapsedDay,recoveryEnd:x.recoveryEndElapsedDay,parentId:parentId??null,parentLabel:parent?hazardLabel(parent.hazardId,parent.variant):null,visibility:'observed',authority:'committed',weatherFacing:weatherFacing.has(x.hazardId)};
 });
 const rank={extreme:4,severe:3,moderate:2,minor:1};
 return [...new Map(result.map(x=>[x.id,x])).values()].sort((a,b)=>Number(b.phase==='active')-Number(a.phase==='active')||rank[b.severity]-rank[a.severity]||a.label.localeCompare(b.label)||a.id.localeCompare(b.id));
}
// Explicit conservative byte ceilings bound just the new hazard contribution;
// not a replacement for the global token budget audit/allocator in CP09.
export const HAZARD_NARRATIVE_BYTE_LIMITS=Object.freeze({'token-budget':480,combined:800,atmospheric:1400});
function rowText(x,day,compact=false){
 const timing=x.phase==='recovery'?'ended; recovery through story day '+x.recoveryEnd:
 x.start===x.end?'observed today (day bucket, not continuous)':'active through story day '+x.end;
 return x.severity+' '+x.label+' — '+timing+(x.parentLabel&&!compact?' (from '+x.parentLabel+')':'')+'.';
}
export function formatHazardNarrative(rows,day,mode='combined',enabled=false){
 if(!rows.length)return enabled?'Natural hazard authority: no confirmed V2 incident is supplied for this profile/day. Do not independently create or predict one; ordinary weather remains flexible.':'';
 const max=HAZARD_NARRATIVE_BYTE_LIMITS[mode]??HAZARD_NARRATIVE_BYTE_LIMITS.combined;
 const head='Confirmed natural hazard incidents/conditions (authoritative; prose cannot create or move incidents):';
 const tail='Additional confirmed hazards omitted for budget; do not infer absence.';
 const size=s=>new TextEncoder().encode(s).length;
 let text=head,shown=0;
 for(const x of rows){const line=rowText(x,day,mode==='token-budget');
  // Rows arrive in priority order: stop at the first miss so a shorter,
  // lower-ranked incident is never listed while a higher-ranked one is omitted.
  if(size(text+'\n'+line+'\n'+tail)>max)break;
  text+='\n'+line;shown++;
 }
 if(shown<rows.length)text+='\n'+tail;
 return text;
}
export function formatHazardForecast(rows,day,enabled=false){
 const relevant=rows.filter(x=>x.weatherFacing);
 if(!relevant.length)return enabled?'Natural hazard authority: ordinary forecast is advisory; do not assert a new V2 hazard occurrence. Geological events are not weather forecasts.':'';
 return ['=== COMMITTED HAZARDS — WEATHER AUTHORITY ===',...relevant.map(x=>rowText(x,day)),
 'Honor confirmed current conditions and known recovery. Weather descriptions are advisory, not an occurrence engine. Never create, erase, reschedule or predict a new hazard. Geological events are not weather forecasts.'].join('\n');
}
export function forecastHazardLabels(rows,day,offset){
 return rows.filter(x=>x.weatherFacing&&!(x.hazardId==='volcanic_ashfall'&&offset>0)&&day+offset<=x.recoveryEnd).map(x=>x.label+(day+offset>x.end?' (recovery)':offset>0?' (known continuation)':' (confirmed)'));
}
