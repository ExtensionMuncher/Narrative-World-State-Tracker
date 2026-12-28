// CP05 narrative-only conditional atmospheric producers. No LLM, forecast,
// conversation, clock, ART or V1 RNG dependencies. Rates are provisional
// per eligible landing-day / parent, not real-world meteorological statistics.
import { NATURAL_HAZARD_DEFS, isValidAssessment, naturalHazardRandom } from './naturalHazards.js?v=1.4.6';

export const ATMOSPHERIC_REVISION=1;
export const ATMOSPHERIC_OPPORTUNITY_LIMIT=256;
export const ATMOSPHERIC_HISTORY_LIMIT=90;
export const ATMOSPHERIC_ACTIVE_LIMIT=32;
const spec={
    hail:{label:'Hail',base:0.18,hours:[1,3],recovery:[0,1]},
    tornado:{label:'Tornado',base:0.025,hours:[1,2],recovery:[1,4]},
    storm_surge:{label:'Storm Surge',base:0.12,hours:[4,18],recovery:[1,3]},
    downburst:{label:'Downburst / Microburst',base:0.12,hours:[1,2],recovery:[0,2]},
    dry_lightning:{label:'Dry Lightning',base:0.045,hours:[1,4],recovery:[0,0]},
    derecho:{label:'Derecho',base:0.018,hours:[3,12],recovery:[1,3]},
    freezing_fog:{label:'Freezing Fog',base:0.12,hours:[2,12],recovery:[0,1]},
    thundersnow:{label:'Thundersnow',base:0.035,hours:[1,5],recovery:[0,1]}
};
export const ATMOSPHERIC_IDS=Object.freeze(Object.keys(spec));
export const ATMOSPHERIC_DEFS=Object.freeze(Object.fromEntries(ATMOSPHERIC_IDS.map(id=>[id,Object.freeze({...spec[id],hours:Object.freeze(spec[id].hours),recovery:Object.freeze(spec[id].recovery)})])));
const frequency={rare:0.4,occasional:1,active:1.7};
const level={very_low:0.25,low:0.55,neutral:1,elevated:1.35,high:1.75};
const intensity={moderate:0.7,severe:1,extreme:1.35};
const own=(o,k)=>Object.hasOwn(o,k);
const integer=Number.isSafeInteger;
const text=v=>typeof v==='string'&&v.length>0&&v.length<=1024;
const token=v=>String(v||'').trim().toLowerCase().replace(/[\s/-]+/g,'_');
const tags=p=>new Set([...([p.climate,p.terrain,p.characteristics].flatMap(a=>Array.isArray(a)?a:[]))].map(token));
const dayKey=(r,d)=>JSON.stringify(['nwst-hazard-day',1,r.timelineOrigin,d-r.originElapsedDay]);
const parentKey=(r,p)=>JSON.stringify([p.id,p.type,p.startsElapsedDay-r.originElapsedDay]);
const opportunityId=(r,day,id,key)=>JSON.stringify(['atmospheric',ATMOSPHERIC_REVISION,dayKey(r,day),id,key]);
const reasons=['unassessed','unsuitable','parent_intensity','coastal_exposure','dry_surface_evidence','convective_evidence','freezing_moisture_evidence','existing_incident','capacity'];
const domainConfig=p=>p?.naturalHazards?.schemaVersion===1?p.naturalHazards.domains?.atmospheric:null;
export function atmosphericDomainReady(p){
    const d=domainConfig(p);return d?.enabled===true&&own(frequency,d.frequency);
}

function parentRemaining(p,day){
    if(!p||!text(p.id)||!text(p.type)||!integer(p.startsElapsedDay)||!Number.isFinite(p.durationHours)||p.durationHours<=0||!own(intensity,p.severity)||!['rng','override'].includes(p.source)||day<p.startsElapsedDay)return 0;
    return Math.min(24,Math.max(0,p.durationHours-(day-p.startsElapsedDay)*24));
}
function eligibility(p,id,parent,r,day){
    const a=p.naturalHazards?.assessments?.[id];
    if(!isValidAssessment(a)||a.definitionRevision!==NATURAL_HAZARD_DEFS[id].definitionRevision||!['assessed','unsuitable'].includes(a.status))return 'unassessed';
    if(a.status==='unsuitable'||a.level===0)return 'unsuitable';
    const t=tags(p), has=(...a)=>a.some(x=>t.has(x));
    const prior=r.observations.at(-1);
    const priorKnown=prior?.elapsedDay===day-1&&prior.provenance!=='unknown';
    if(['tornado','storm_surge','derecho','thundersnow'].includes(id)&&parent.severity==='moderate')return 'parent_intensity';
    if(id==='storm_surge'&&!has('coastal','island'))return 'coastal_exposure';
    // A dry strike is local outside the rain core; a dry prior day and dry
    // regional climate are required. Never infer dryness from heat/unknown.
    if(id==='dry_lightning'&&(!has('arid','semiarid','semi_arid','desert','steppe')||!priorKnown||prior.precipitation!=='dry'))return 'dry_surface_evidence';
    // A generic windstorm is not proof of organized convection.
    if(id==='derecho'&&parent.type==='windstorm'&&!has('convective','convective_storms','severe_convection'))return 'convective_evidence';
    if(id==='freezing_fog'){
        const cold=parent.type==='cold_wave'||(priorKnown&&prior.temperature==='cold');
        const moisture=parent.type==='hazardous_fog'||has('humid','maritime','coastal','river_adjacent','valley','lowland','fog_prone');
        if(!cold||!moisture)return 'freezing_moisture_evidence';
    }
    if(r.active.some(x=>x.hazardId===id))return 'existing_incident';
    if(r.active.length>=ATMOSPHERIC_ACTIVE_LIMIT)return 'capacity';
    return null;
}
export function atmosphericPhase(instance,day){
    if(day<instance.startElapsedDay)return 'upcoming';
    if(day<=instance.endElapsedDay)return 'active';
    return day<=instance.recoveryEndElapsedDay?'recovery':'expired';
}
function age(r,day){
    const ended=r.active.filter(x=>atmosphericPhase(x,day)==='expired');
    r.active=r.active.filter(x=>atmosphericPhase(x,day)!=='expired');
    if(ended.length)r.history=[...r.history,...ended].sort((a,b)=>a.recoveryEndElapsedDay-b.recoveryEndElapsedDay||a.instanceId.localeCompare(b.instanceId)).slice(-ATMOSPHERIC_HISTORY_LIMIT);
}
function severity(rand,parent){
    const x=rand();
    return x<(parent.severity==='extreme'?0.08:0.03)?'extreme':x<0.28?'severe':x<0.70?'moderate':'minor';
}
const range=(r,rand)=>r[0]+Math.floor(rand()*(r[1]-r[0]+1));

// Called once by the already-guarded positive chronology adapter after closing
// observations. Dormant regions age existing incidents but never roll.
export function advanceAtmosphericRuntime(r,p,day,ownerId,selected){
    if(r.atmosphericRevision===ATMOSPHERIC_REVISION)age(r,day);
    if(!selected||!atmosphericDomainReady(p)||typeof ownerId!=='string'||!ownerId)return;
    const parent=p.activeSystem, remaining=parentRemaining(parent,day);
    if(remaining<=0)return;
    const ids=ATMOSPHERIC_IDS.filter(id=>NATURAL_HAZARD_DEFS[id].parents.includes(parent.type));
    if(!ids.length)return;
    if(r.atmosphericRevision===undefined){r.atmosphericRevision=ATMOSPHERIC_REVISION;r.hazardOpportunities=[];}
    const key=parentKey(r,parent);
    for(const id of ids){
        const oid=opportunityId(r,day,id,key);
        if(r.hazardOpportunities.some(x=>x.opportunityId===oid))continue;
        const reason=eligibility(p,id,parent,r,day);
        const row={opportunityId:oid,profileId:p.id,dayKey:dayKey(r,day),elapsedDay:day,hazardId:id,parentId:parent.id,parentType:parent.type,parentKey:key,parentStartElapsedDay:parent.startsElapsedDay,outcome:'blocked',reason,probability:null,roll:null};
        if(!reason){
            const rand=naturalHazardRandom({ownerId,profileId:p.id,timelineKey:row.dayKey,hazardId:id,kind:'atmospheric_formation',parentId:key});
            const def=ATMOSPHERIC_DEFS[id];
            row.probability=Math.min(0.75,def.base*frequency[domainConfig(p).frequency]*level[p.naturalHazards.assessments[id].level]*intensity[parent.severity]);
            row.roll=rand();
            row.outcome=row.roll<row.probability?'formed':'no_event';
            if(row.outcome==='formed'){
                const localSeverity=severity(rand,parent);
                const durationHours=Math.min(remaining,range(def.hours,rand));
                const recoveryDays=range(def.recovery,rand);
                // Day bucket represents known presence, not invented exact hour.
                const endElapsedDay=day+Math.ceil(durationHours/24)-1;
                r.active.push({instanceId:oid,profileId:p.id,hazardId:id,parentIds:[parent.id],parentType:parent.type,parentKey:key,parentStartElapsedDay:parent.startsElapsedDay,generatedElapsedDay:day,startElapsedDay:day,endElapsedDay,recoveryEndElapsedDay:endElapsedDay+recoveryDays,durationHours,recoveryDays,severity:localSeverity,source:'rng',algorithmRevision:ATMOSPHERIC_REVISION,warningPhase:'observed'});
            }
        }
        r.hazardOpportunities.push(row);
    }
    r.hazardOpportunities=r.hazardOpportunities.slice(-ATMOSPHERIC_OPPORTUNITY_LIMIT);
}

// CP04 records have empty active/history and no atmospheric extension. Imported
// unknown revisions and inconsistent lineage are left opaque, never coerced.
export function validateAtmosphericRuntime(r,id,landingLimit=90){
    if(!Array.isArray(r.active)||!Array.isArray(r.history))return false;
    if(r.atmosphericRevision===undefined)return r.active.length===0&&r.history.length===0&&r.hazardOpportunities===undefined;
    if(r.atmosphericRevision!==ATMOSPHERIC_REVISION||!Array.isArray(r.hazardOpportunities)||r.hazardOpportunities.length>ATMOSPHERIC_OPPORTUNITY_LIMIT||r.active.length>ATMOSPHERIC_ACTIVE_LIMIT||r.history.length>ATMOSPHERIC_HISTORY_LIMIT)return false;
    const lineage=(x,day,parentId)=>text(parentId)&&ATMOSPHERIC_IDS.includes(x.hazardId)&&NATURAL_HAZARD_DEFS[x.hazardId].parents.includes(x.parentType)&&integer(x.parentStartElapsedDay)&&x.parentStartElapsedDay<=day&&x.parentKey===JSON.stringify([parentId,x.parentType,x.parentStartElapsedDay-r.originElapsedDay]);
    const validRow=x=>x&&x.profileId===id&&integer(x.elapsedDay)&&x.elapsedDay>r.originElapsedDay&&x.elapsedDay<=r.cursor&&x.dayKey===dayKey(r,x.elapsedDay)&&lineage(x,x.elapsedDay,x.parentId)&&x.opportunityId===opportunityId(r,x.elapsedDay,x.hazardId,x.parentKey)&&(
        x.outcome==='blocked'?reasons.includes(x.reason)&&x.probability===null&&x.roll===null:
        ['formed','no_event'].includes(x.outcome)&&x.reason===null&&Number.isFinite(x.probability)&&x.probability>0&&x.probability<=0.75&&Number.isFinite(x.roll)&&x.roll>=0&&x.roll<1&&(x.outcome==='formed')===(x.roll<x.probability));
    if(!r.hazardOpportunities.every((x,i,a)=>validRow(x)&&(!i||a[i-1].elapsedDay<=x.elapsedDay))||new Set(r.hazardOpportunities.map(x=>x.opportunityId)).size!==r.hazardOpportunities.length)return false;
    const validIncident=(x,historical)=>x&&x.profileId===id&&Array.isArray(x.parentIds)&&x.parentIds.length===1&&integer(x.generatedElapsedDay)&&x.generatedElapsedDay>r.originElapsedDay&&x.generatedElapsedDay<=r.cursor&&x.startElapsedDay===x.generatedElapsedDay&&lineage(x,x.generatedElapsedDay,x.parentIds[0])&&
        x.instanceId===opportunityId(r,x.generatedElapsedDay,x.hazardId,x.parentKey)&&Number.isFinite(x.durationHours)&&x.durationHours>0&&x.durationHours<=ATMOSPHERIC_DEFS[x.hazardId].hours[1]&&integer(x.recoveryDays)&&x.recoveryDays>=ATMOSPHERIC_DEFS[x.hazardId].recovery[0]&&x.recoveryDays<=ATMOSPHERIC_DEFS[x.hazardId].recovery[1]&&
        x.endElapsedDay===x.startElapsedDay+Math.ceil(x.durationHours/24)-1&&x.recoveryEndElapsedDay===x.endElapsedDay+x.recoveryDays&&integer(x.recoveryEndElapsedDay)&&
        ['minor','moderate','severe','extreme'].includes(x.severity)&&x.source==='rng'&&x.algorithmRevision===ATMOSPHERIC_REVISION&&x.warningPhase==='observed'&&
        (historical?x.recoveryEndElapsedDay<r.cursor:x.recoveryEndElapsedDay>=r.cursor);
    if(!r.active.every(x=>validIncident(x,false))||!r.history.every(x=>validIncident(x,true)))return false;
    const all=[...r.active,...r.history];
    if(new Set(all.map(x=>x.instanceId)).size!==all.length||new Set(r.active.map(x=>x.hazardId)).size!==r.active.length)return false;
    // Every retained row must belong to a selected story landing. A row
    // can predate the retained landing list only after that list filled.
    if(!Array.isArray(r.opportunities)||!r.opportunities.length&&r.hazardOpportunities.length)return false;
    const landings=new Set(r.opportunities.map(x=>x?.elapsedDay));
    const firstLanding=r.opportunities[0]?.elapsedDay;
    const parentsByDay=new Map();
    for(const x of r.hazardOpportunities){
        if(!landings.has(x.elapsedDay)&&!(r.opportunities.length===landingLimit&&x.elapsedDay<firstLanding))return false;
        if(parentsByDay.has(x.elapsedDay)&&parentsByDay.get(x.elapsedDay)!==x.parentKey)return false;
        parentsByDay.set(x.elapsedDay,x.parentKey);
    }
    // Formed outcomes and incidents must pair unless the independent bounded
    // history/opportunity cap can actually have evicted the older record.
    // A recovery that cannot yet have finished cannot be missing.
    const outcomes=new Map(r.hazardOpportunities.map(x=>[x.opportunityId,x.outcome]));
    const incidentIds=new Set(all.map(x=>x.instanceId));
    const earliestRowDay=r.hazardOpportunities[0]?.elapsedDay;
    const earliestHistoryEnd=r.history.length?Math.min(...r.history.map(x=>x.recoveryEndElapsedDay)):null;
    const couldEvictIncident=x=>{
        const earliestEnd=x.elapsedDay+ATMOSPHERIC_DEFS[x.hazardId].recovery[0];
        return r.history.length===ATMOSPHERIC_HISTORY_LIMIT&&earliestEnd<r.cursor&&earliestEnd<=earliestHistoryEnd;
    };
    const couldEvictOutcome=x=>r.hazardOpportunities.length===ATMOSPHERIC_OPPORTUNITY_LIMIT&&x.generatedElapsedDay<=earliestRowDay;
    return r.active.every(x=>outcomes.get(x.instanceId)==='formed')&&
        r.hazardOpportunities.every(x=>x.outcome!=='formed'||incidentIds.has(x.opportunityId)||couldEvictIncident(x))&&
        all.every(x=>outcomes.has(x.instanceId)?outcomes.get(x.instanceId)==='formed':couldEvictOutcome(x));
}
export function rebaseAtmosphericRuntime(r,delta){
    if(r.atmosphericRevision!==ATMOSPHERIC_REVISION)return;
    for(const x of r.hazardOpportunities){x.elapsedDay+=delta;x.parentStartElapsedDay+=delta;}
    for(const x of [...r.active,...r.history])for(const k of ['generatedElapsedDay','startElapsedDay','endElapsedDay','recoveryEndElapsedDay','parentStartElapsedDay'])x[k]+=delta;
}
