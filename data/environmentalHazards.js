// CP06: categorical fictional environmental simulation. No clock, model,
// forecast, chat, ART, or V1 RNG access. CP08 owns cross-domain cascades.
import {cascadeBlocks} from './hazardCascades.js?v=1.4.6';
import { NATURAL_HAZARD_DEFS,isValidAssessment,naturalHazardRandom } from './naturalHazards.js?v=1.4.6';
export const ENVIRONMENTAL_REVISION=1;
export const ENVIRONMENTAL_OPPORTUNITY_LIMIT=512;
export const ENVIRONMENTAL_HISTORY_LIMIT=90;
const spec={
 fire_weather:{label:'Fire Weather',base:.22,days:[2,5],recovery:1,minimum:2,proxy:'dryness',enter:64,exit:32},
 drought:{label:'Drought',base:.09,days:[10,24],recovery:5,minimum:7,proxy:'dryness',enter:88,exit:48},
 wildfire:{label:'Wildfire',base:.035,days:[2,6],recovery:4},
 avalanche:{label:'Avalanche',base:.035,days:[1,1],recovery:2},
 flood:{label:'Flooding',base:.16,days:[1,4],recovery:3},
 landslide:{label:'Landslide',base:.045,days:[1,1],recovery:4},
 debris_flow:{label:'Mudslide / Debris Flow',base:.035,days:[1,1],recovery:3},
 wildfire_smoke:{label:'Wildfire Smoke',base:.48,days:[1,3],recovery:1},
 extreme_air_pollution:{label:'Extreme Air Pollution',base:.08,days:[1,4],recovery:1,minimum:1,proxy:'calm',enter:3,exit:0}
};
export const ENVIRONMENTAL_IDS=Object.freeze(Object.keys(spec));
export const ENVIRONMENTAL_DEFS=Object.freeze(Object.fromEntries(ENVIRONMENTAL_IDS.map(id=>[id,Object.freeze({...spec[id],days:Object.freeze(spec[id].days)})])));
const freq={rare:.4,occasional:1,active:1.7}, levels={very_low:.25,low:.55,neutral:1,elevated:1.35,high:1.75};
const own=Object.hasOwn, int=Number.isSafeInteger, text=v=>typeof v==='string'&&v.length>0&&v.length<=1024;
const dayKey=(r,d)=>JSON.stringify(['nwst-hazard-day',1,r.timelineOrigin,d-r.originElapsedDay]);
const oid=(r,d,id,parent)=>JSON.stringify(['environmental',1,dayKey(r,d),id,parent]);
const conf=p=>p?.naturalHazards?.schemaVersion===1?p.naturalHazards.domains?.environmental:null;
export function environmentalDomainReady(p){const c=conf(p);return c?.enabled===true&&own(freq,c.frequency);}
export function environmentalPhase(x,day){return day<=x.endElapsedDay?'active':day<=x.recoveryEndElapsedDay?'recovery':'expired';}
const token=v=>String(v||'').trim().toLowerCase().replace(/[\s/-]+/g,'_');
const tags=p=>new Set([p.climate,p.terrain,p.characteristics].flatMap(a=>Array.isArray(a)?a:[]).map(token));
const wetTypes=['torrential_rain','prolonged_heavy_rain','tropical_cyclone'];
const snowTypes=['heavy_snow','blizzard','snow_squall'];
const parentEvidence=(r,p,day)=>{
 if(!p||!text(p.id)||!int(p.startsElapsedDay)||!Number.isFinite(p.durationHours)||p.durationHours<=0||day<p.startsElapsedDay||(day-p.startsElapsedDay)*24>=p.durationHours||!['rng','override'].includes(p.source)||!['moderate','severe','extreme'].includes(p.severity)||![...wetTypes,...snowTypes,'heat_wave','windstorm'].includes(p.type))return null;
 return {id:p.id,type:p.type,start:p.startsElapsedDay,key:JSON.stringify([p.id,p.type,p.startsElapsedDay-r.originElapsedDay])};
};
// Shared CP04 accumulator receives already-validated closed rows, no reads.
export function environmentalEvidence(r,a,day){
 const prior=r.observations.at(-1), known=prior?.elapsedDay===day-1&&prior.provenance!=='unknown';
 let calm=0;
 for(const o of r.observations.slice(-7).reverse()){if(o.wind!=='calm')break;calm++;}
 return {dryness:a.dryness.value,saturation:a.saturation.value,snowLoad:a.snowLoad.value,calm:known&&prior.wind!=='unknown'?calm:null,precipitation:known?prior.precipitation:'unknown',temperature:known?prior.temperature:'unknown',wind:known?prior.wind:'unknown'};
}
// Shared evidence gate: retained imports may be checked without reading
// today's mutable assessment or geography. The producer also checks tags.
function evidenceReason(id,e,parent,fire){
 const rain=wetTypes.includes(parent?.type)||e.precipitation==='heavy_rain';
 const heat=parent?.type==='heat_wave'||e.temperature==='hot';
 const wind=parent?.type==='windstorm'||['windy','strong'].includes(e.wind);
 const snow=snowTypes.includes(parent?.type)||['snow','heavy_snow'].includes(e.precipitation);
 switch(id){
 case 'fire_weather':return e.dryness===null||e.dryness<64||!(heat||wind)?'evidence':null;
 case 'drought':return e.dryness===null||e.dryness<88?'evidence':null;
 case 'wildfire':return e.dryness===null||e.dryness<72||!(heat||wind)?'evidence':null;
 case 'avalanche':return e.snowLoad===null||e.snowLoad<56||!(snow||['mild','hot'].includes(e.temperature))?'evidence':null;
 case 'flood':return !(rain||(e.saturation!==null&&e.saturation>=72&&e.precipitation==='rain'))?'evidence':null;
 case 'landslide':return !(rain&&e.saturation!==null&&e.saturation>=54)?'evidence':null;
 case 'debris_flow':return !(rain&&e.saturation!==null&&e.saturation>=72)?'evidence':null;
 case 'wildfire_smoke':return !fire?'parent':null;
 case 'extreme_air_pollution':return e.calm===null||e.calm<3?'evidence':null;
 }
}
function eligibility(id,p,e,parent,fire){
 const t=tags(p),has=(...x)=>x.some(v=>t.has(v));
 const vegetation=has('forested','forest','woodland','grassland','brush','shrubland','steppe','wildland','vegetated');
 const slope=has('mountainous','foothills','steep','steep_slopes','high_elevation','alpine');
 const floodplain=has('river_adjacent','lowland','valley','coastal','urban','floodplain','flood_prone')||(has('island')&&parent?.type==='tropical_cyclone');
 if(['fire_weather','wildfire'].includes(id)&&!vegetation)return 'terrain';
 if(['avalanche','landslide','debris_flow'].includes(id)&&!slope)return 'terrain';
 if(id==='debris_flow'&&!has('loose_sediment','erosion_prone','burn_scar','unstable_soil','debris_prone'))return 'terrain';
 if(id==='flood'&&!floodplain)return 'terrain';
 if(id==='extreme_air_pollution'&&!has('urban','industrial','pollution_prone'))return 'terrain';
 return evidenceReason(id,e,parent,fire);
}
// Deterministic exposure subtype; not a separate roll. Coastal rain flooding
// does not assert storm surge. CP08 will own surge-linked flooding.
const floodVariants=['flash','river','urban','coastal_rain'];
function floodVariant(p,e,parent){
 const t=tags(p);
 if((t.has('coastal')||t.has('island'))&&parent?.type==='tropical_cyclone')return 'coastal_rain';
 if((t.has('river_adjacent')||t.has('floodplain'))&&e.saturation!==null&&e.saturation>=72)return 'river';
 if(t.has('urban'))return 'urban';
 return 'flash';
}
const reasons=['unassessed','unsuitable','terrain','evidence','parent','existing_incident'];
const evFields=['dryness','saturation','snowLoad','calm','precipitation','temperature','wind'];
const validEvidence=e=>e&&Object.keys(e).length===evFields.length&&['dryness','saturation','snowLoad'].every(k=>e[k]===null||int(e[k])&&e[k]>=0&&e[k]<=100)&&(e.calm===null||int(e.calm)&&e.calm>=0&&e.calm<=7)&&['unknown','dry','rain','heavy_rain','snow','heavy_snow','mixed'].includes(e.precipitation)&&['unknown','cold','mild','hot'].includes(e.temperature)&&['unknown','calm','windy','strong'].includes(e.wind)&&(e.calm===null)===(e.wind==='unknown')&&(e.wind==='calm'?e.calm>=1:e.calm===null||e.calm===0);
function age(r,day,selected,e){
 const env=r.environmental;
 for(const x of env.active){
  const def=ENVIRONMENTAL_DEFS[x.hazardId];
  // Hysteresis: only known closed-day evidence, not missing data, can end
  // a long condition early, after its minimum run. No offscreen extension.
  if(selected&&def.proxy&&day<=x.endElapsedDay&&day-x.startElapsedDay>=def.minimum&&e[def.proxy]!==null&&e[def.proxy]<=def.exit){
   x.endElapsedDay=day-1;x.recoveryEndElapsedDay=x.endElapsedDay+def.recovery;x.resolvedElapsedDay=day;x.resolutionValue=e[def.proxy];
  }
 }
 const ended=env.active.filter(x=>environmentalPhase(x,day)==='expired');
 env.active=env.active.filter(x=>environmentalPhase(x,day)!=='expired');
 env.history=[...env.history,...ended].sort((a,b)=>a.recoveryEndElapsedDay-b.recoveryEndElapsedDay||a.instanceId.localeCompare(b.instanceId)).slice(-ENVIRONMENTAL_HISTORY_LIMIT);
}
export function advanceEnvironmentalRuntime(r,p,day,ownerId,selected,a){
 const e=environmentalEvidence(r,a,day);
 const enabled=selected&&environmentalDomainReady(p)&&text(ownerId);
 if(r.environmental)age(r,day,enabled,e);
 if(!enabled)return;
 r.environmental??={revision:1,opportunities:[],active:[],history:[]};
 const env=r.environmental, parent=parentEvidence(r,p.activeSystem,day);
 for(const id of ENVIRONMENTAL_IDS){
  const fire=id==='wildfire_smoke'?env.active.find(x=>x.hazardId==='wildfire'&&environmentalPhase(x,day)==='active'):null;
  // Keep local smoke dependency explicit. All other cross-domain cascades
  // (including dry lightning and earthquake triggers) deferred to CP08.
  const relevant=id==='wildfire_smoke'?null:['flood','landslide','debris_flow'].includes(id)&&wetTypes.includes(parent?.type)||id==='avalanche'&&snowTypes.includes(parent?.type)||['wildfire','fire_weather'].includes(id)&&['heat_wave','windstorm'].includes(parent?.type)?parent:null;
  const parentKey=fire?.instanceId??relevant?.key??null;
  const key=oid(r,day,id,parentKey);
  if(env.opportunities.some(x=>x.elapsedDay===day&&x.hazardId===id))continue;
  const assessment=p.naturalHazards.assessments?.[id];
  const reason=!isValidAssessment(assessment)||assessment.definitionRevision!==NATURAL_HAZARD_DEFS[id].definitionRevision||!['assessed','unsuitable'].includes(assessment.status)?'unassessed':assessment.status==='unsuitable'?'unsuitable':(env.active.some(x=>x.hazardId===id)||cascadeBlocks(r,id,day))?'existing_incident':eligibility(id,p,e,relevant,fire);
  const variant=id==='flood'?floodVariant(p,e,relevant):null;
  const row={opportunityId:key,profileId:p.id,hazardId:id,variant,elapsedDay:day,dayKey:dayKey(r,day),parentKey,parent:relevant,fireId:fire?.instanceId??null,evidence:e,outcome:'blocked',reason,probability:null,roll:null};
  if(!reason){
   const rand=naturalHazardRandom({ownerId,profileId:p.id,timelineKey:row.dayKey,hazardId:id,kind:'environmental_formation',parentId:parentKey});
   const def=ENVIRONMENTAL_DEFS[id];
   row.probability=Math.min(.75,def.base*freq[conf(p).frequency]*levels[assessment.level]);row.roll=rand();row.outcome=row.roll<row.probability?'formed':'no_event';
   if(row.outcome==='formed'){
    const plannedDays=def.days[0]+Math.floor(rand()*(def.days[1]-def.days[0]+1)), severityRoll=rand();
    const end=day+plannedDays-1;
    env.active.push({instanceId:key,profileId:p.id,hazardId:id,variant,parentKey,generatedElapsedDay:day,startElapsedDay:day,plannedDays,endElapsedDay:end,recoveryEndElapsedDay:end+def.recovery,resolvedElapsedDay:null,resolutionValue:null,severity:severityRoll<.03?'extreme':severityRoll<.28?'severe':severityRoll<.70?'moderate':'minor',source:'rng',algorithmRevision:1,warningPhase:'observed'});
   }
  }
  env.opportunities.push(row);
 }
 env.opportunities=env.opportunities.slice(-ENVIRONMENTAL_OPPORTUNITY_LIMIT);
}
export function validateEnvironmentalRuntime(r,id,landingLimit=90){
 const env=r.environmental;
 if(env===undefined)return true;
 if(!env||env.revision!==1||!Array.isArray(env.active)||!Array.isArray(env.history)||!Array.isArray(env.opportunities)||env.active.length>ENVIRONMENTAL_IDS.length||env.history.length>ENVIRONMENTAL_HISTORY_LIMIT||env.opportunities.length>ENVIRONMENTAL_OPPORTUNITY_LIMIT||!env.opportunities.length)return false;
 const landings=new Set(r.opportunities.map(x=>x?.elapsedDay)), first=r.opportunities[0]?.elapsedDay;
 const landing=d=>int(d)&&d>r.originElapsedDay&&d<=r.cursor&&(landings.has(d)||r.opportunities.length===landingLimit&&d<first);
 const validParent=x=>{
  if(x.fireId!==null)return x.hazardId==='wildfire_smoke'&&x.parent===null&&text(x.fireId)&&x.parentKey===x.fireId;
  if(x.parent===null)return x.parentKey===null;
  const p=x.parent;
  const allowed=['flood','landslide','debris_flow'].includes(x.hazardId)?wetTypes:x.hazardId==='avalanche'?snowTypes:['wildfire','fire_weather'].includes(x.hazardId)?['heat_wave','windstorm']:[];
  return p&&text(p.id)&&allowed.includes(p.type)&&int(p.start)&&p.start<=x.elapsedDay&&p.key===JSON.stringify([p.id,p.type,p.start-r.originElapsedDay])&&x.parentKey===p.key;
 };
 const rows=env.opportunities;
 if(!rows.every((x,i)=>x&&x.profileId===id&&ENVIRONMENTAL_IDS.includes(x.hazardId)&&(x.hazardId==='flood'?floodVariants.includes(x.variant):x.variant===null)&&landing(x.elapsedDay)&&x.dayKey===dayKey(r,x.elapsedDay)&&validParent(x)&&validEvidence(x.evidence)&&x.opportunityId===oid(r,x.elapsedDay,x.hazardId,x.parentKey)&&(!i||rows[i-1].elapsedDay<=x.elapsedDay)&&(x.outcome==='blocked'?reasons.includes(x.reason)&&x.roll===null&&x.probability===null:['formed','no_event'].includes(x.outcome)&&x.reason===null&&Number.isFinite(x.probability)&&x.probability>0&&x.probability<=.75&&Number.isFinite(x.roll)&&x.roll>=0&&x.roll<1&&(x.outcome==='formed')===(x.roll<x.probability)&&(x.hazardId!=='wildfire_smoke'||x.fireId!==null))))return false;
 if(new Set(rows.map(x=>JSON.stringify([x.elapsedDay,x.hazardId]))).size!==rows.length)return false;
 // Shape and numerical evidence alone cannot authorize a nonblocked roll.
 // Do not re-evaluate historical terrain or assessment from today's profile.
 if(rows.some(x=>x.outcome!=='blocked'&&evidenceReason(x.hazardId,x.evidence,x.parent,x.fireId)!==null))return false;
 if(rows.some(x=>x.hazardId==='flood'&&((x.variant==='coastal_rain'&&x.parent?.type!=='tropical_cyclone')||(x.variant==='river'&&(x.evidence.saturation===null||x.evidence.saturation<72)))))return false;
 const byDay=new Map();
 for(const x of rows){
  const group=byDay.get(x.elapsedDay)||[];group.push(x);byDay.set(x.elapsedDay,group);
 }
 for(const [day,group] of byDay){
  if(group.length!==ENVIRONMENTAL_IDS.length&&!(rows.length===ENVIRONMENTAL_OPPORTUNITY_LIMIT&&day===rows[0].elapsedDay))return false;
  if(group.some(x=>evFields.some(k=>x.evidence[k]!==group[0].evidence[k])))return false;
  const parentKeys=new Set(group.filter(x=>x.parent!==null).map(x=>x.parentKey));
  if(parentKeys.size>1)return false;
 }

 const validIncident=(x,history)=>{
  if(!ENVIRONMENTAL_IDS.includes(x?.hazardId))return false;
  const d=ENVIRONMENTAL_DEFS[x.hazardId];
  if(!d||(x.hazardId==='flood'?!floodVariants.includes(x.variant):x.variant!==null)||x.profileId!==id||!landing(x.generatedElapsedDay)||x.startElapsedDay!==x.generatedElapsedDay||x.instanceId!==oid(r,x.startElapsedDay,x.hazardId,x.parentKey)||!int(x.plannedDays)||x.plannedDays<d.days[0]||x.plannedDays>d.days[1]||!int(x.endElapsedDay)||x.recoveryEndElapsedDay!==x.endElapsedDay+d.recovery||!int(x.recoveryEndElapsedDay)||!['minor','moderate','severe','extreme'].includes(x.severity)||x.source!=='rng'||x.warningPhase!=='observed'||x.algorithmRevision!==1||(history?x.recoveryEndElapsedDay>=r.cursor:x.recoveryEndElapsedDay<r.cursor))return false;
  if(x.resolvedElapsedDay===null)return x.resolutionValue===null&&x.endElapsedDay===x.startElapsedDay+x.plannedDays-1;
  const resolutionRows=byDay.get(x.resolvedElapsedDay);
  const observedResolution=resolutionRows?resolutionRows[0].evidence[d.proxy]===x.resolutionValue:
      rows.length===ENVIRONMENTAL_OPPORTUNITY_LIMIT&&x.resolvedElapsedDay<rows[0].elapsedDay;
  return d.proxy&&landing(x.resolvedElapsedDay)&&observedResolution&&x.resolvedElapsedDay>=x.startElapsedDay+d.minimum&&x.endElapsedDay===x.resolvedElapsedDay-1&&x.endElapsedDay<x.startElapsedDay+x.plannedDays-1&&int(x.resolutionValue)&&x.resolutionValue>=0&&x.resolutionValue<=d.exit;
 };
 if(!env.active.every(x=>validIncident(x,false))||!env.history.every(x=>validIncident(x,true)))return false;
 const all=[...env.active,...env.history], incidents=new Map(all.map(x=>[x.instanceId,x])), outcomes=new Map(rows.map(x=>[x.opportunityId,x]));
 if(incidents.size!==all.length||new Set(env.active.map(x=>x.hazardId)).size!==env.active.length)return false;
 const earliestEnd=Math.min(...env.history.map(x=>x.recoveryEndElapsedDay));
 const couldEvictIncident=x=>{const d=ENVIRONMENTAL_DEFS[x.hazardId],end=x.elapsedDay+Math.min(d.days[0],d.minimum??d.days[0])-1+d.recovery;return env.history.length===ENVIRONMENTAL_HISTORY_LIMIT&&end<r.cursor&&end<=earliestEnd;};
 const couldEvictOutcome=x=>rows.length===ENVIRONMENTAL_OPPORTUNITY_LIMIT&&x.generatedElapsedDay<=rows[0].elapsedDay;
 // Smoke requires a known wildfire lineage while retained, not just a label.
 for(const row of rows.filter(x=>x.fireId!==null)){
  const fire=incidents.get(row.fireId), fireRow=outcomes.get(row.fireId);
  if(fire){if(fire.hazardId!=='wildfire'||fire.startElapsedDay>row.elapsedDay||fire.endElapsedDay<row.elapsedDay)return false;}
  else if(fireRow){if(fireRow.hazardId!=='wildfire'||fireRow.outcome!=='formed'||fireRow.elapsedDay>row.elapsedDay||row.elapsedDay>=fireRow.elapsedDay+ENVIRONMENTAL_DEFS.wildfire.days[1]||!couldEvictIncident(fireRow))return false;}
  else if(rows.length!==ENVIRONMENTAL_OPPORTUNITY_LIMIT||env.history.length!==ENVIRONMENTAL_HISTORY_LIMIT||row.elapsedDay>rows[0].elapsedDay+ENVIRONMENTAL_DEFS.wildfire.days[1]-1)return false;
 }
 return env.active.every(x=>outcomes.get(x.instanceId)?.outcome==='formed')&&rows.every(x=>x.outcome!=='formed'||incidents.has(x.opportunityId)||couldEvictIncident(x))&&all.every(x=>outcomes.has(x.instanceId)?outcomes.get(x.instanceId).outcome==='formed'&&outcomes.get(x.instanceId).variant===x.variant:couldEvictOutcome(x));
}
export function rebaseEnvironmentalRuntime(r,delta){
 if(!r.environmental)return;
 for(const x of r.environmental.opportunities){x.elapsedDay+=delta;if(x.parent)x.parent.start+=delta;}
 for(const x of [...r.environmental.active,...r.environmental.history]){for(const k of ['generatedElapsedDay','startElapsedDay','endElapsedDay','recoveryEndElapsedDay'])x[k]+=delta;if(x.resolvedElapsedDay!==null)x.resolvedElapsedDay+=delta;}
}
