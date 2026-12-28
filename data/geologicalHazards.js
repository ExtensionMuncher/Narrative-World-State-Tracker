// CP07 fictional deterministic geology. No forecast, real-world hazard
// prediction, clock, conversation, model, ART, or V1 weather RNG access.
import {cascadeBlocks} from './hazardCascades.js?v=1.4.7';
import { NATURAL_HAZARD_DEFS,isValidAssessment,naturalHazardRandom } from './naturalHazards.js?v=1.4.7';
export const GEOLOGICAL_REVISION=1;
export const GEOLOGICAL_OPPORTUNITY_LIMIT=384;
export const GEOLOGICAL_HISTORY_LIMIT=90;
const spec={
 earthquake:{label:'Earthquake',base:.014,hours:[1,1],recovery:[1,5]},
 volcanic_eruption:{label:'Volcanic Eruption',base:.0025,hours:[48,192],recovery:[3,7]},
 sinkhole:{label:'Sinkhole',base:.008,hours:[1,1],recovery:[2,6]},
 aftershock:{label:'Aftershock',base:.32,hours:[1,1],recovery:[0,0]},
 tsunami:{label:'Tsunami',base:.15,hours:[1,12],recovery:[3,7]},
 volcanic_ashfall:{label:'Volcanic Ashfall',base:.38,hours:[6,48],recovery:[1,3]}
};
export const GEOLOGICAL_IDS=Object.freeze(Object.keys(spec));
export const GEOLOGICAL_DEFS=Object.freeze(Object.fromEntries(GEOLOGICAL_IDS.map(id=>[id,Object.freeze({...spec[id],hours:Object.freeze(spec[id].hours),recovery:Object.freeze(spec[id].recovery)})])));
const rootIds=['earthquake','volcanic_eruption','sinkhole'],bands=['minor','moderate','severe','extreme'];
const freq={rare:.4,occasional:1,active:1.7},levels={very_low:.25,low:.55,neutral:1,elevated:1.35,high:1.75};
const own=Object.hasOwn,int=Number.isSafeInteger;
const text=v=>typeof v==='string'&&v.length>0&&v.length<=4096;
const token=v=>String(v||'').trim().toLowerCase().replace(/[\s/-]+/g,'_');
const conf=p=>p?.naturalHazards?.schemaVersion===1?p.naturalHazards.domains?.geological:null;
export function geologicalDomainReady(p){const d=conf(p);return d?.enabled===true&&typeof d.frequency==='string'&&own(freq,d.frequency);}
const dayKey=(r,d)=>JSON.stringify(['nwst-hazard-day',1,r.timelineOrigin,d-r.originElapsedDay]);
const oid=(r,d,h,parent)=>JSON.stringify(['geological',1,dayKey(r,d),h,parent]);
export function geologicalPhase(x,day){return day<x.startElapsedDay?'upcoming':day<=x.endElapsedDay?'active':day<=x.recoveryEndElapsedDay?'recovery':'expired';}
const range=(a,rand)=>a[0]+Math.floor(rand()*(a[1]-a[0]+1));
export function geologicalEvidence(p,a){
 const ts=new Set([p.climate,p.terrain,p.characteristics].flatMap(v=>Array.isArray(v)?v:[]).map(token)), has=(...v)=>v.some(x=>ts.has(x));
 return {coastal:has('coastal','island'),offshore:has('offshore_seismic','offshore_fault','subduction_zone','offshore_earthquakes'),submarine:has('submarine_volcano','submarine_volcanic','offshore_volcano'),volcanic:has('volcanic','volcanic_region','volcanic_island','volcano','active_volcano','submarine_volcano','submarine_volcanic','offshore_volcano'),karst:has('karst','limestone','sinkhole_prone','subsidence_prone','unstable_ground','mining','groundwater_sensitive'),saturation:a.saturation.value,dryness:a.dryness.value};
}
const evidenceKeys=['coastal','offshore','submarine','volcanic','karst','saturation','dryness'];
const validEvidence=e=>e&&Object.keys(e).length===evidenceKeys.length&&evidenceKeys.slice(0,5).every(k=>typeof e[k]==='boolean')&&['saturation','dryness'].every(k=>e[k]===null||int(e[k])&&e[k]>=0&&e[k]<=100);
const band=x=>bands.indexOf(x);
const parentSnapshot=x=>({id:x.instanceId,hazardId:x.hazardId,day:x.startElapsedDay,end:x.endElapsedDay,sourceBand:x.sourceBand,sourceKind:x.sourceKind});
function gate(h,e,parent,day){
 if(h==='volcanic_eruption'&&!e.volcanic)return 'terrain';
 if(h==='sinkhole'){
  if(!e.karst)return 'terrain';
  if(!(e.saturation!==null&&e.saturation>=54||e.dryness!==null&&e.dryness>=64))return 'evidence';
 }
 if(h==='aftershock'){
  if(parent?.hazardId!=='earthquake'||band(parent.sourceBand)<1||day<=parent.day||day>parent.day+7)return 'parent';
 }
 if(h==='tsunami'){
  if(!parent||!['earthquake','volcanic_eruption'].includes(parent.hazardId)||parent.day!==day||band(parent.sourceBand)<2||!['offshore','submarine'].includes(parent.sourceKind))return 'parent';
  if(!e.coastal)return 'terrain';
 }
 if(h==='volcanic_ashfall'){
  if(parent?.hazardId!=='volcanic_eruption'||day<parent.day||day>parent.end||parent.sourceKind==='submarine')return 'parent';
  if(!e.volcanic)return 'terrain';
 }
 return null;
}
const probability=(id,f,l,parent,day)=>Math.min(.75,spec[id].base*freq[f]*levels[l]*(id==='aftershock'?(8-(day-parent.day))/7:1));
const reasons=['unassessed','unsuitable','terrain','evidence','parent','existing_incident','parent_limit'];
const cap=id=>id==='aftershock'?3:id==='volcanic_ashfall'?2:1;
function sourceBand(h,rand){
 const x=rand();
 if(h==='earthquake')return x<.005?'extreme':x<.04?'severe':x<.18?'moderate':'minor';
 return x<.025?'extreme':x<.15?'severe':x<.50?'moderate':'minor';
}
function form(h,e,parent,rand){
 const source=rootIds.includes(h)&&h!=='sinkhole'?sourceBand(h,rand):null;
 const kind=h==='earthquake'?(e.coastal&&e.offshore&&rand()<.35?'offshore':'land'):h==='volcanic_eruption'?(e.coastal&&e.submarine&&rand()<.20?'submarine':'land'):null;
 const x=rand();
 const severity=source?(kind==='offshore'||kind==='submarine'?bands[Math.max(0,band(source)-1)]:source):
  h==='aftershock'?bands[Math.min(band(parent.sourceBand)-1,x<.02?2:x<.22?1:0)]:
  h==='tsunami'?bands[Math.min(band(parent.sourceBand),x<.08?3:x<.35?2:x<.80?1:0)]:
  h==='volcanic_ashfall'?bands[Math.min(band(parent.sourceBand),x<.08?3:x<.35?2:x<.80?1:0)]:
  x<.03?'extreme':x<.18?'severe':x<.58?'moderate':'minor';
 // Quake/collapse/aftershock duration 1h is a coarse day-bucket marker,
 // not a claim that shaking lasts one hour.
 const hours=h==='volcanic_eruption'?24*range([2,8],rand):range(spec[h].hours,rand);
 return {sourceBand:source,sourceKind:kind,severity,durationHours:hours,recoveryDays:range(spec[h].recovery,rand)};
}
function age(g,day){
 const ended=g.active.filter(x=>geologicalPhase(x,day)==='expired');
 g.active=g.active.filter(x=>geologicalPhase(x,day)!=='expired');
 g.history=[...g.history,...ended].sort((a,b)=>a.recoveryEndElapsedDay-b.recoveryEndElapsedDay||a.instanceId.localeCompare(b.instanceId)).slice(-GEOLOGICAL_HISTORY_LIMIT);
}
function pickParent(g,h,day){
 const all=[...g.active,...g.history];
 const pool=all.filter(x=>{
  if(h==='aftershock')return x.hazardId==='earthquake'&&band(x.sourceBand)>=1&&day>x.startElapsedDay&&day<=x.startElapsedDay+7;
  if(h==='tsunami')return ['earthquake','volcanic_eruption'].includes(x.hazardId)&&x.startElapsedDay===day&&band(x.sourceBand)>=2&&['offshore','submarine'].includes(x.sourceKind);
  if(h==='volcanic_ashfall')return x.hazardId==='volcanic_eruption'&&x.sourceKind==='land'&&geologicalPhase(x,day)==='active';
  return false;
 }).sort((a,b)=>b.startElapsedDay-a.startElapsedDay||band(b.sourceBand)-band(a.sourceBand)||a.instanceId.localeCompare(b.instanceId));
 return pool.length?parentSnapshot(pool[0]):null;
}
export function advanceGeologicalRuntime(r,p,day,ownerId,selected,a){
 if(r.geological)age(r.geological,day);
 if(!selected||!geologicalDomainReady(p)||!text(ownerId))return;
 r.geological??={revision:1,opportunities:[],active:[],history:[]};
 const g=r.geological,e=geologicalEvidence(p,a),frequency=conf(p).frequency;
 // Root rows before children; same-day tsunami/ashfall may see actual
 // newly formed roots. Aftershock always requires later selected landing.
 for(const id of GEOLOGICAL_IDS){
  if(g.opportunities.some(x=>x.elapsedDay===day&&x.hazardId===id))continue;
  const parent=pickParent(g,id,day),parentId=parent?.id??null;
  const rec=p.naturalHazards.assessments?.[id];
  const assessment=isValidAssessment(rec)&&rec.definitionRevision===NATURAL_HAZARD_DEFS[id].definitionRevision?(rec.status==='assessed'?rec.level:rec.status==='unsuitable'?0:null):null;
  const reason=assessment===null?'unassessed':assessment===0?'unsuitable':(g.active.some(x=>x.hazardId===id)||cascadeBlocks(r,id,day))?'existing_incident':gate(id,e,parent,day)??(parent&&g.opportunities.filter(x=>x.hazardId===id&&x.parent?.id===parentId&&x.outcome==='formed').length>=cap(id)?'parent_limit':null);
  const key=oid(r,day,id,parentId);
  const row={opportunityId:key,profileId:p.id,hazardId:id,elapsedDay:day,dayKey:dayKey(r,day),parent,evidence:e,frequency,assessment,outcome:'blocked',reason,probability:null,roll:null,formation:null};
  if(!reason){
   const rand=naturalHazardRandom({ownerId,profileId:p.id,timelineKey:row.dayKey,hazardId:id,kind:'geological_formation',parentId});
   row.probability=probability(id,frequency,assessment,parent,day);row.roll=rand();row.outcome=row.roll<row.probability?'formed':'no_event';
   if(row.outcome==='formed'){
    const f=form(id,e,parent,rand);row.formation=f;
    const end=day+Math.ceil(f.durationHours/24)-1;
    g.active.push({instanceId:key,profileId:p.id,hazardId:id,parentId,generatedElapsedDay:day,startElapsedDay:day,endElapsedDay:end,recoveryEndElapsedDay:end+f.recoveryDays,...f,source:'rng',algorithmRevision:1,warningPhase:'observed'});
   }
  }
  g.opportunities.push(row);
 }
 g.opportunities=g.opportunities.slice(-GEOLOGICAL_OPPORTUNITY_LIMIT);
}
const fields=['sourceBand','sourceKind','severity','durationHours','recoveryDays'];
const equalFormation=(a,b)=>fields.every(k=>a[k]===b[k]);
function validFormation(h,f,e=null,parent=null){
 if(!GEOLOGICAL_IDS.includes(h)||!f||!bands.includes(f.severity)||!int(f.durationHours)||f.durationHours<spec[h].hours[0]||f.durationHours>spec[h].hours[1]||h==='volcanic_eruption'&&f.durationHours%24!==0||!int(f.recoveryDays)||f.recoveryDays<spec[h].recovery[0]||f.recoveryDays>spec[h].recovery[1])return false;
 if(h==='earthquake'||h==='volcanic_eruption'){
  if(!bands.includes(f.sourceBand)||!(h==='earthquake'?['land','offshore']:['land','submarine']).includes(f.sourceKind))return false;
  if(e&&(f.sourceKind==='offshore'&&!(e.coastal&&e.offshore)||f.sourceKind==='submarine'&&!(e.coastal&&e.submarine)))return false;
  return f.severity===bands[Math.max(0,band(f.sourceBand)-(f.sourceKind==='land'?0:1))];
 }
 if(f.sourceBand!==null||f.sourceKind!==null)return false;
 return !parent||h==='aftershock'&&band(f.severity)<band(parent.sourceBand)||['tsunami','volcanic_ashfall'].includes(h)&&band(f.severity)<=band(parent.sourceBand);
}
export function validateGeologicalRuntime(r,id,landingLimit=90){
 const g=r.geological;
 if(g===undefined)return true;
 if(!g||g.revision!==1||!Array.isArray(g.active)||!Array.isArray(g.history)||!Array.isArray(g.opportunities)||g.active.length>GEOLOGICAL_IDS.length||g.history.length>GEOLOGICAL_HISTORY_LIMIT||g.opportunities.length>GEOLOGICAL_OPPORTUNITY_LIMIT||!g.opportunities.length||!Array.isArray(r.opportunities))return false;
 const landings=new Set(r.opportunities.map(x=>x?.elapsedDay)),first=r.opportunities[0]?.elapsedDay;
 const landing=d=>int(d)&&d>r.originElapsedDay&&d<=r.cursor&&(landings.has(d)||r.opportunities.length===landingLimit&&d<first);
 const rootIdentity=(child,parentId,childDay)=>{
  if(!text(parentId))return null;
  try{
   const tuple=JSON.parse(parentId),key=JSON.parse(tuple[2]);
   const d=r.originElapsedDay+key[3],h=tuple[3];
   if(!landing(d)||parentId!==oid(r,d,h,null))return null;
   if(child==='aftershock'&&(h!=='earthquake'||childDay<=d||childDay>d+7))return null;
   if(child==='tsunami'&&(!['earthquake','volcanic_eruption'].includes(h)||childDay!==d))return null;
   if(child==='volcanic_ashfall'&&(h!=='volcanic_eruption'||childDay<d||childDay>d+7))return null;
   return {day:d,hazardId:h};
  }catch{return null;}
 };
 const rows=g.opportunities,all=[...g.active,...g.history],outcomes=new Map(),incidents=new Map(),byDay=new Map(),childCounts=new Map();
 const validParent=(h,p,d)=>{
  if(p===null)return true;
  if(!p||rootIds.includes(h)||!['earthquake','volcanic_eruption'].includes(p.hazardId)||!landing(p.day)||p.day>d||!int(p.end)||p.end<p.day||p.end>p.day+7||p.id!==oid(r,p.day,p.hazardId,null)||!bands.includes(p.sourceBand)||!(p.hazardId==='earthquake'?['land','offshore']:['land','submarine']).includes(p.sourceKind))return false;
  return gate(h,{coastal:true,volcanic:true},p,d)!=='parent';
 };
 for(const x of rows){
  if(!x||x.profileId!==id||!GEOLOGICAL_IDS.includes(x.hazardId)||!landing(x.elapsedDay)||x.dayKey!==dayKey(r,x.elapsedDay)||!validParent(x.hazardId,x.parent,x.elapsedDay)||!validEvidence(x.evidence)||typeof x.frequency!=='string'||!own(freq,x.frequency)||!(x.assessment===null||x.assessment===0||typeof x.assessment==='string'&&own(levels,x.assessment))||x.opportunityId!==oid(r,x.elapsedDay,x.hazardId,x.parent?.id??null)||outcomes.has(x.opportunityId))return false;
  if(x.outcome==='blocked'){
   if(!reasons.includes(x.reason)||x.probability!==null||x.roll!==null||x.formation!==null||x.assessment===null&&x.reason!=='unassessed'||x.assessment===0&&x.reason!=='unsuitable'||own(levels,x.assessment)&&['unassessed','unsuitable'].includes(x.reason))return false;
  }else{
   if(!['formed','no_event'].includes(x.outcome)||x.reason!==null||!own(levels,x.assessment)||gate(x.hazardId,x.evidence,x.parent,x.elapsedDay)!==null||x.probability!==probability(x.hazardId,x.frequency,x.assessment,x.parent,x.elapsedDay)||!Number.isFinite(x.roll)||x.roll<0||x.roll>=1||(x.outcome==='formed')!==(x.roll<x.probability)|| (x.outcome==='formed'?!validFormation(x.hazardId,x.formation,x.evidence,x.parent):x.formation!==null))return false;
  }
  if(x.parent&&x.outcome==='formed'){
   const k=JSON.stringify([x.hazardId,x.parent.id]);childCounts.set(k,(childCounts.get(k)||0)+1);if(childCounts.get(k)>cap(x.hazardId))return false;
  }
  const group=byDay.get(x.elapsedDay)||[];
  if(group.some(y=>y.hazardId===x.hazardId||y.frequency!==x.frequency||evidenceKeys.some(k=>x.evidence[k]!==y.evidence[k])))return false;
  group.push(x);byDay.set(x.elapsedDay,group);outcomes.set(x.opportunityId,x);
 }
 if(!rows.every((x,i)=>!i||rows[i-1].elapsedDay<=x.elapsedDay))return false;
 for(const [day,group] of byDay)if(group.length!==GEOLOGICAL_IDS.length&&!(rows.length===GEOLOGICAL_OPPORTUNITY_LIMIT&&day===rows[0].elapsedDay))return false;
 for(const [list,historical] of [[g.active,false],[g.history,true]])for(const x of list){
  if(!x||x.profileId!==id||!GEOLOGICAL_IDS.includes(x.hazardId)||!landing(x.generatedElapsedDay)||x.startElapsedDay!==x.generatedElapsedDay||!(rootIds.includes(x.hazardId)?x.parentId===null:rootIdentity(x.hazardId,x.parentId,x.startElapsedDay))||x.instanceId!==oid(r,x.startElapsedDay,x.hazardId,x.parentId)||!validFormation(x.hazardId,x)||x.endElapsedDay!==x.startElapsedDay+Math.ceil(x.durationHours/24)-1||x.recoveryEndElapsedDay!==x.endElapsedDay+x.recoveryDays||!int(x.recoveryEndElapsedDay)||x.source!=='rng'||x.algorithmRevision!==1||x.warningPhase!=='observed'||(historical?x.recoveryEndElapsedDay>=r.cursor:x.recoveryEndElapsedDay<r.cursor)||incidents.has(x.instanceId))return false;
  incidents.set(x.instanceId,x);
 }
 if(new Set(g.active.map(x=>x.hazardId)).size!==g.active.length)return false;
 const earliestRow=rows[0].elapsedDay,earliestEnd=Math.min(...g.history.map(x=>x.recoveryEndElapsedDay));
 const canEvictIncident=(day,f)=>g.history.length===GEOLOGICAL_HISTORY_LIMIT&&day+Math.ceil(f.durationHours/24)-1+f.recoveryDays<r.cursor&&day+Math.ceil(f.durationHours/24)-1+f.recoveryDays<=earliestEnd;
 for(const row of rows){
  if(row.parent){
   const p=row.parent,actual=incidents.get(p.id),pr=outcomes.get(p.id);
   if(actual){const snap=parentSnapshot(actual);if(Object.keys(snap).some(k=>snap[k]!==p[k]))return false;}
   else if(pr){if(pr.outcome!=='formed'||pr.hazardId!==p.hazardId||pr.elapsedDay!==p.day||pr.formation.sourceBand!==p.sourceBand||pr.formation.sourceKind!==p.sourceKind||p.end!==p.day+Math.ceil(pr.formation.durationHours/24)-1||!canEvictIncident(p.day,pr.formation))return false;}
   else if(g.history.length!==GEOLOGICAL_HISTORY_LIMIT||rows.length!==GEOLOGICAL_OPPORTUNITY_LIMIT||p.day>earliestRow||p.end>=r.cursor||p.end>earliestEnd)return false;
  }
  if(row.outcome==='formed'&&!incidents.has(row.opportunityId)&&!canEvictIncident(row.elapsedDay,row.formation))return false;
 }
 // Check the same eligibility order against the union of retained incidents
 // and formed row receipts. A row may outlive its completed history record.
 // Only genuine bounded eviction can make preceding coverage uncertain.
 const known=new Map(incidents);
 for(const row of rows)if(row.outcome==='formed'&&!known.has(row.opportunityId)){
  const f=row.formation,end=row.elapsedDay+Math.ceil(f.durationHours/24)-1;
  known.set(row.opportunityId,{instanceId:row.opportunityId,hazardId:row.hazardId,parentId:row.parent?.id??null,startElapsedDay:row.elapsedDay,endElapsedDay:end,recoveryEndElapsedDay:end+f.recoveryDays,...f});
 }
 const recorded=[...known.values()];
 for(const row of rows){
  const h=row.hazardId,d=row.elapsedDay,p=row.parent,eligible=own(levels,row.assessment);
  // Parent selection is evaluated even for unassessed/blocked rows. Include
  // a cap-evicted parent snapshot only after the lineage checks above.
  const pool=recorded.filter(x=>x.startElapsedDay<=d);
  if(p&&!known.has(p.id))pool.push({instanceId:p.id,hazardId:p.hazardId,startElapsedDay:p.day,endElapsedDay:p.end,sourceBand:p.sourceBand,sourceKind:p.sourceKind});
  if((pickParent({active:pool,history:[]},h,d)?.id??null)!==(p?.id??null))return false;
  if(!eligible)continue;
  const existing=recorded.some(x=>x.hazardId===h&&x.startElapsedDay<d&&x.recoveryEndElapsedDay>=d)||cascadeBlocks(r,h,d);
  if(existing){if(row.outcome!=='blocked'||row.reason!=='existing_incident')return false;continue;}
  if(row.reason==='existing_incident'){
   const maxSpan=Math.ceil(spec[h].hours[1]/24)-1+spec[h].recovery[1];
   if(!(Number.isSafeInteger(r.cascades?.evictedThrough)&&d<=r.cascades.evictedThrough+12)&&(rows.length!==GEOLOGICAL_OPPORTUNITY_LIMIT||g.history.length!==GEOLOGICAL_HISTORY_LIMIT||d>earliestRow+maxSpan||d>earliestEnd))return false;
   continue;
  }
  const gateReason=gate(h,row.evidence,p,d);
  if(gateReason){if(row.outcome!=='blocked'||row.reason!==gateReason)return false;continue;}
  const priorChildren=p?recorded.filter(x=>x.hazardId===h&&x.parentId===p.id&&x.startElapsedDay<d).length:0;
  if(p&&priorChildren>=cap(h)){if(row.outcome!=='blocked'||row.reason!=='parent_limit')return false;continue;}
  if(row.outcome==='blocked'){
   if(row.reason!=='parent_limit'||!p||rows.length!==GEOLOGICAL_OPPORTUNITY_LIMIT||g.history.length!==GEOLOGICAL_HISTORY_LIMIT||p.day>earliestRow||p.day>earliestEnd)return false;
  }
 }
 // No overlapping active/recovery periods within a type, even in history.
 for(const id of GEOLOGICAL_IDS){
  const entries=all.filter(x=>x.hazardId===id).sort((a,b)=>a.startElapsedDay-b.startElapsedDay);
  if(entries.some((x,i)=>i&&entries[i-1].recoveryEndElapsedDay>=x.startElapsedDay))return false;
 }
 const historicalChildren=new Map();
 for(const x of all){
  if(x.parentId){
   const key=JSON.stringify([x.hazardId,x.parentId]);historicalChildren.set(key,(historicalChildren.get(key)||0)+1);
   if(historicalChildren.get(key)>cap(x.hazardId))return false;
   const root=incidents.get(x.parentId),rootRow=outcomes.get(x.parentId);
   if(root){
    const snap=parentSnapshot(root);
    if(gate(x.hazardId,{coastal:true,volcanic:true},snap,x.startElapsedDay)!==null||!validFormation(x.hazardId,x,null,snap))return false;
   }else if(rootRow){
    if(rootRow.outcome!=='formed')return false;
    const f=rootRow.formation,snap={id:rootRow.opportunityId,hazardId:rootRow.hazardId,day:rootRow.elapsedDay,end:rootRow.elapsedDay+Math.ceil(f.durationHours/24)-1,sourceBand:f.sourceBand,sourceKind:f.sourceKind};
    if(gate(x.hazardId,{coastal:true,volcanic:true},snap,x.startElapsedDay)!==null||!validFormation(x.hazardId,x,null,snap))return false;
   }else {
    const old=rootIdentity(x.hazardId,x.parentId,x.startElapsedDay);
    if(!old||g.history.length!==GEOLOGICAL_HISTORY_LIMIT||rows.length!==GEOLOGICAL_OPPORTUNITY_LIMIT||old.day>earliestRow||old.day>=r.cursor||old.day>earliestEnd)return false;
   }
  }
  const row=outcomes.get(x.instanceId);
  if(row){if(row.outcome!=='formed'||!equalFormation(row.formation,x))return false;}
  else if(g.active.includes(x)||rows.length!==GEOLOGICAL_OPPORTUNITY_LIMIT||x.generatedElapsedDay>earliestRow)return false;
 }
 return true;
}
export function rebaseGeologicalRuntime(r,delta){
 if(!r.geological)return;
 for(const x of r.geological.opportunities){x.elapsedDay+=delta;if(x.parent){x.parent.day+=delta;x.parent.end+=delta;}}
 for(const x of [...r.geological.active,...r.geological.history])for(const k of ['generatedElapsedDay','startElapsedDay','endElapsedDay','recoveryEndElapsedDay'])x[k]+=delta;
}
