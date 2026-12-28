// CP08: deterministic, bounded cross-domain opportunities. Same landing only;
// no model, chat, forecast, V1 RNG or storage writer.
import {NATURAL_HAZARD_DEFS,isValidAssessment,naturalHazardRandom} from './naturalHazards.js?v=1.4.7';
export const CASCADE_LIMIT=384;
const rules=[
 ['dry_lightning','wildfire',.18,3,4],
 ['storm_surge','flood',.38,2,3],
 ['earthquake','avalanche',.12,1,2],
 ['earthquake','landslide',.16,1,4],
 ['volcanic_eruption','landslide',.12,1,4],
 ['volcanic_eruption','debris_flow',.16,1,3],
 ['landslide','debris_flow',.22,1,3],
 ['landslide','tsunami',.06,1,5],
 ['wildfire','wildfire_smoke',.48,2,1]
];
export const CASCADE_RULES=Object.freeze(Object.fromEntries(rules.map(([from,to,base,days,recovery])=>[from+'>'+to,Object.freeze({from,to,base,days,recovery})])));
const freq={rare:.4,occasional:1,active:1.7},levels={very_low:.25,low:.55,neutral:1,elevated:1.35,high:1.75},bands=['minor','moderate','severe','extreme'];
const int=Number.isSafeInteger, own=Object.hasOwn;
const dayKey=(r,d)=>JSON.stringify(['nwst-hazard-day',1,r.timelineOrigin,d-r.originElapsedDay]);
const key=(r,d,rule,parent)=>JSON.stringify(['cascade',1,dayKey(r,d),rule,parent]);
const token=x=>String(x||'').trim().toLowerCase().replace(/[\s/-]+/g,'_');
const domainOf=h=>own(NATURAL_HAZARD_DEFS,h)?NATURAL_HAZARD_DEFS[h].domain:null;
const evidence=(p,a)=>{const t=new Set([p.climate,p.terrain,p.characteristics].flatMap(x=>Array.isArray(x)?x:[]).map(token)),has=(...v)=>v.some(x=>t.has(x));return{
 vegetation:has('forested','forest','woodland','grassland','brush','shrubland','steppe','wildland','vegetated'),
 slope:has('mountainous','foothills','steep','steep_slopes','high_elevation','alpine'),
 sediment:has('loose_sediment','erosion_prone','burn_scar','unstable_soil','debris_prone'),
 coastal:has('coastal','island'),displacement:has('coastal_landslide','submarine_landslide','tsunami_prone_slope','water_displacement'),
 dryness:a.dryness.value,saturation:a.saturation.value,snowLoad:a.snowLoad.value
};};
const evKeys=['vegetation','slope','sediment','coastal','displacement','dryness','saturation','snowLoad'];
const evValid=e=>e&&Object.keys(e).length===8&&evKeys.slice(0,5).every(k=>typeof e[k]==='boolean')&&evKeys.slice(5).every(k=>e[k]===null||int(e[k])&&e[k]>=0&&e[k]<=100);
const intensity=p=>bands.indexOf(p.sourceBand??p.severity);
function gate(rule,p,e){
 switch(rule){
 case 'dry_lightning>wildfire':return !e.vegetation?'terrain':e.dryness===null||e.dryness<64?'evidence':null;
 case 'storm_surge>flood':return !e.coastal?'terrain':null;
 case 'earthquake>avalanche':return !e.slope?'terrain':intensity(p)<1?'intensity':e.snowLoad===null||e.snowLoad<56?'evidence':null;
 case 'earthquake>landslide':case 'volcanic_eruption>landslide':return !e.slope?'terrain':intensity(p)<1?'intensity':null;
 case 'volcanic_eruption>debris_flow':case 'landslide>debris_flow':return !e.slope||!e.sediment?'terrain':e.saturation===null||e.saturation<54?'evidence':null;
 case 'landslide>tsunami':return !e.coastal||!e.displacement?'terrain':intensity(p)<2?'intensity':null;
 case 'wildfire>wildfire_smoke':return null;
 default:return 'parent';
 }
}
export function cascadeIncidents(r){
 return (Array.isArray(r?.cascades?.rows)?r.cascades.rows:[]).filter(x=>x?.outcome==='formed'&&typeof x.rule==='string'&&own(CASCADE_RULES,x.rule)&&int(x.elapsedDay)&&x.formation&&int(x.formation.days)&&int(x.formation.recovery)).map(x=>({
 instanceId:x.opportunityId,profileId:x.profileId,hazardId:CASCADE_RULES[x.rule]?.to,parentId:x.parent?.id,
 startElapsedDay:x.elapsedDay,generatedElapsedDay:x.elapsedDay,endElapsedDay:x.elapsedDay+x.formation.days-1,
 recoveryEndElapsedDay:x.elapsedDay+x.formation.days-1+x.formation.recovery,severity:x.formation.severity,
 source:'cascade',warningPhase:'observed',variant:x.rule==='storm_surge>flood'?'surge':null
 }));
}
export const cascadeBlocks=(r,id,day)=>cascadeIncidents(r).some(x=>x.hazardId===id&&x.startElapsedDay<day&&x.recoveryEndElapsedDay>=day);
function direct(r){return [...(r.active||[]),...(r.history||[]),...(r.environmental?.active||[]),...(r.environmental?.history||[]),...(r.geological?.active||[]),...(r.geological?.history||[])];}
function snapshot(x){return {id:x.instanceId,hazardId:x.hazardId,day:x.startElapsedDay,end:x.endElapsedDay,recoveryEnd:x.recoveryEndElapsedDay,severity:x.severity,sourceBand:x.sourceBand??null,domain:x.source==='cascade'?'cascade':domainOf(x.hazardId)};}
const rate=(rule,f,l)=>Math.min(.75,CASCADE_RULES[rule].base*freq[f]*levels[l]);
function assessment(p,id){const a=p.naturalHazards?.assessments?.[id];return isValidAssessment(a)&&a.definitionRevision===NATURAL_HAZARD_DEFS[id].definitionRevision?a.status==='assessed'?a.level:a.status==='unsuitable'?0:null:null;}
export function advanceHazardCascades(r,p,day,owner,selected,a){
 if(!selected||typeof owner!=='string'||!owner)return;
 const roots=direct(r).filter(x=>x.startElapsedDay===day),e=evidence(p,a);
 const process=(source,rule)=>{
  const def=CASCADE_RULES[rule],parent=snapshot(source),id=def.to,target=p.naturalHazards?.schemaVersion===1?p.naturalHazards.domains?.[domainOf(id)]:null;
  const enabled=target?.enabled===true&&typeof target.frequency==='string'&&own(freq,target.frequency);
  if(!enabled)return;
  const f=target.frequency,l=assessment(p,id),oid=key(r,day,rule,parent.id);
  if(r.cascades?.rows.some(x=>x.opportunityId===oid))return;
  const overlap=[...direct(r),...cascadeIncidents(r)].some(x=>x.hazardId===id&&x.startElapsedDay<=day&&x.recoveryEndElapsedDay>=day);
  const reason=!enabled?'domain_disabled':l===null?'unassessed':l===0?'unsuitable':overlap?'existing_incident':gate(rule,parent,e);
  r.cascades??={revision:1,rows:[]};
  const row={opportunityId:oid,profileId:p.id,elapsedDay:day,dayKey:dayKey(r,day),rule,parent,evidence:e,frequency:f,assessment:l,reason,outcome:'blocked',probability:null,roll:null,formation:null};
  if(!reason){
   const rand=naturalHazardRandom({ownerId:owner,profileId:p.id,timelineKey:row.dayKey,hazardId:id,kind:'cascade:'+rule,parentId:parent.id});
   row.probability=rate(rule,f,l);row.roll=rand();row.outcome=row.roll<row.probability?'formed':'no_event';
   if(row.outcome==='formed')row.formation={days:def.days,recovery:def.recovery,severity:bands[Math.min(intensity(parent),rand()<.08?3:rand()<.35?2:1)]};
  }
  r.cascades.rows.push(row);
 };
 // Only newly recorded source incidents. Direct wildfire smoke already has
 // its own CP06 rule. Cascade-derived wildfire can cause same-day smoke.
 const apply=(sources,second)=>{for(const rule of Object.keys(CASCADE_RULES)){
  const def=CASCADE_RULES[rule];
  if(!second&&rule==='wildfire>wildfire_smoke')continue;
  if(second&&!['wildfire>wildfire_smoke','landslide>debris_flow','landslide>tsunami'].includes(rule))continue;
  for(const source of sources.filter(x=>x.hazardId===def.from).sort((a,b)=>a.instanceId.localeCompare(b.instanceId)))process(source,rule);
 }};
 apply(roots,false);apply(cascadeIncidents(r).filter(x=>x.startElapsedDay===day&&['landslide','wildfire'].includes(x.hazardId)),true);
 if(r.cascades)while(r.cascades.rows.length>CASCADE_LIMIT){const d=r.cascades.rows[0].elapsedDay;r.cascades.rows=r.cascades.rows.filter(x=>x.elapsedDay!==d);r.cascades.evictedThrough=d;}
}
const directRows=(r,domain)=>domain==='atmospheric'?r.hazardOpportunities||[]:domain==='environmental'?r.environmental?.opportunities||[]:r.geological?.opportunities||[];
const directHistory=(r,domain)=>domain==='atmospheric'?r.history||[]:domain==='environmental'?r.environmental?.history||[]:r.geological?.history||[];
const caps={atmospheric:256,environmental:512,geological:384};
// A bounded eviction explains absence of a known direct incident, not an
// arbitrary replacement identity or impossible source/duration snapshot.
function validEvictedParent(r,p){
 try{
  const tuple=JSON.parse(p.id),h=p.hazardId,d=p.day;
  if(!Array.isArray(tuple)||tuple.length!==5||p.id!==JSON.stringify([p.domain,1,dayKey(r,d),h,tuple[4]]))return false;
  if(p.domain==='geological'){
   if(tuple[4]!==null||!['earthquake','volcanic_eruption'].includes(h)||!bands.includes(p.sourceBand)||intensity(p)<bands.indexOf(p.severity)||intensity(p)-bands.indexOf(p.severity)>1)return false;
   return h==='earthquake'?p.end===d&&p.recoveryEnd-d>=1&&p.recoveryEnd-d<=5:p.end-d>=1&&p.end-d<=7&&p.recoveryEnd-p.end>=3&&p.recoveryEnd-p.end<=7;
  }
  if(p.sourceBand!==null)return false;
  if(p.domain==='environmental'&&h==='landslide'){
   if(tuple[4]!==null){
    const v=JSON.parse(tuple[4]);
    if(!Array.isArray(v)||v.length!==3||typeof v[0]!=='string'||!v[0]||!['torrential_rain','prolonged_heavy_rain','tropical_cyclone'].includes(v[1])||!int(v[2])||v[2]>d-r.originElapsedDay||tuple[4]!==JSON.stringify(v))return false;
   }
   return p.end===d&&p.recoveryEnd===d+4;
  }
  if(p.domain==='atmospheric'&&['dry_lightning','storm_surge'].includes(h)){
   const v=JSON.parse(tuple[4]);
   if(!Array.isArray(v)||v.length!==3||typeof v[0]!=='string'||!v[0]||!NATURAL_HAZARD_DEFS[h].parents.includes(v[1])||!int(v[2])||v[2]>d-r.originElapsedDay||tuple[4]!==JSON.stringify(v))return false;
   return p.end===d&&(h==='dry_lightning'?p.recoveryEnd===d:p.recoveryEnd-d>=1&&p.recoveryEnd-d<=3);
  }
  return false;
 }catch{return false;}
}
export function validateHazardCascades(r,id,landingLimit=90){
 if(r.cascades===undefined)return true;
 const c=r.cascades;
 if(!c||c.revision!==1||!Array.isArray(c.rows)||!c.rows.length||c.rows.length>CASCADE_LIMIT)return false;
 const landing=d=>int(d)&&d>r.originElapsedDay&&d<=r.cursor&&(r.opportunities.some(x=>x?.elapsedDay===d)||r.opportunities.length===landingLimit&&d<r.opportunities[0]?.elapsedDay);
 if(c.evictedThrough!==undefined&&(!int(c.evictedThrough)||c.evictedThrough>=c.rows[0]?.elapsedDay||c.evictedThrough<=r.originElapsedDay||c.rows.length<CASCADE_LIMIT-20))return false;
 const known=direct(r),seen=new Set(),prior=[],rows=c.rows;
 for(const x of rows){
  if(!x||typeof x.rule!=='string'||!own(CASCADE_RULES,x.rule)||x.profileId!==id||!landing(x.elapsedDay)||x.dayKey!==dayKey(r,x.elapsedDay)||!evValid(x.evidence)||!(x.frequency===null||typeof x.frequency==='string'&&own(freq,x.frequency))||!(x.assessment===null||x.assessment===0||typeof x.assessment==='string'&&own(levels,x.assessment))||!x.parent)return false;
  const def=CASCADE_RULES[x.rule],p=x.parent;
  if(x.rule==='wildfire>wildfire_smoke'&&p.domain!=='cascade'||p.domain==='cascade'&&!['wildfire>wildfire_smoke','landslide>debris_flow','landslide>tsunami'].includes(x.rule))return false;
  if(typeof p.id!=='string'||!p.id||p.hazardId!==def.from||p.day!==x.elapsedDay||!int(p.end)||!int(p.recoveryEnd)||p.end<p.day||p.recoveryEnd<p.end||!bands.includes(p.severity)||!(p.sourceBand===null||bands.includes(p.sourceBand))||!['atmospheric','environmental','geological','cascade'].includes(p.domain)||x.opportunityId!==key(r,x.elapsedDay,x.rule,p.id)||seen.has(x.opportunityId)||prior.length&&prior.at(-1).elapsedDay>x.elapsedDay)return false;
  seen.add(x.opportunityId);
  const actual=known.find(y=>y.instanceId===p.id)||cascadeIncidents({cascades:{rows:prior}}).find(y=>y.instanceId===p.id);
  if(actual){const snap=snapshot(actual);if(Object.keys(snap).some(k=>snap[k]!==p[k]))return false;}
  else {
   if(p.domain==='cascade'||p.domain!==domainOf(p.hazardId)||!validEvictedParent(r,p))return false;
   const dr=directRows(r,p.domain),hist=directHistory(r,p.domain),receipt=dr.find(y=>y.opportunityId===p.id);
   if(receipt){
    if(receipt.outcome!=='formed'||receipt.hazardId!==p.hazardId||receipt.elapsedDay!==p.day||hist.length!==90||p.recoveryEnd>=r.cursor||p.recoveryEnd>Math.min(...hist.map(y=>y.recoveryEndElapsedDay)))return false;
    if(receipt.formation&&(receipt.formation.severity!==p.severity||(receipt.formation.sourceBand??null)!==p.sourceBand||p.end!==p.day+Math.ceil(receipt.formation.durationHours/24)-1||p.recoveryEnd!==p.end+receipt.formation.recoveryDays))return false;
   }else if(dr.length!==caps[p.domain]||hist.length!==90||p.day>dr[0].elapsedDay||p.recoveryEnd>=r.cursor||p.recoveryEnd>Math.min(...hist.map(y=>y.recoveryEndElapsedDay)))return false;
  }
  const overlap=[...known,...cascadeIncidents({cascades:{rows:prior}})].some(y=>y.hazardId===def.to&&y.startElapsedDay<=x.elapsedDay&&y.recoveryEndElapsedDay>=x.elapsedDay);
  const expected=x.frequency===null?'domain_disabled':x.assessment===null?'unassessed':x.assessment===0?'unsuitable':overlap?'existing_incident':gate(x.rule,p,x.evidence);
  if(x.outcome==='blocked'){
   if(x.probability!==null||x.roll!==null||x.formation!==null||!x.reason||x.reason!==expected){
    // Direct history may legitimately age out; only accept an old overlap
    // block when both direct or cascade retention can explain missing data.
    const domain=domainOf(def.to),dr=directRows(r,domain),hist=directHistory(r,domain);
    // Existing-incident admission precedes terrain/intensity/evidence, so
    // an evicted overlapping incident may expose ANY lower-priority gate,
    // not just a currently eligible row. Never excuse unassessed or zero.
    const day=x.elapsedDay,earliestEnd=Math.min(...hist.map(y=>y.recoveryEndElapsedDay));
    const maxSpan={wildfire:9,flood:6,avalanche:2,landslide:4,debris_flow:3,tsunami:7,wildfire_smoke:3}[def.to];
    const rowCouldOverlap=dr.some(y=>y.hazardId===def.to&&y.outcome==='formed'&&!known.some(z=>z.instanceId===y.opportunityId)&&y.elapsedDay<=day&&day<=y.elapsedDay+maxSpan);
    const directEvicted=hist.length===90&&day<=earliestEnd&&(rowCouldOverlap||dr.length===caps[domain]&&day<=dr[0].elapsedDay+maxSpan);
    const cascadeSpan=Math.max(...Object.values(CASCADE_RULES).filter(y=>y.to===def.to).map(y=>y.days-1+y.recovery));
    const cascadeEvicted=int(c.evictedThrough)&&day<=c.evictedThrough+cascadeSpan;
    if(x.reason!=='existing_incident'||!own(freq,x.frequency)||!own(levels,x.assessment)||overlap||x.probability!==null||x.roll!==null||x.formation!==null||!(directEvicted||cascadeEvicted))return false;
   }
  }else{
   if(expected!==null||!['formed','no_event'].includes(x.outcome)||x.reason!==null||x.probability!==rate(x.rule,x.frequency,x.assessment)||!Number.isFinite(x.roll)||x.roll<0||x.roll>=1||(x.outcome==='formed')!==(x.roll<x.probability))return false;
   if(x.outcome==='formed'){if(!x.formation||x.formation.days!==def.days||x.formation.recovery!==def.recovery||!bands.includes(x.formation.severity)||bands.indexOf(x.formation.severity)>intensity(p))return false;}
   else if(x.formation!==null)return false;
  }
  prior.push(x);
 }
 const derived=cascadeIncidents(r);
 for(const x of derived)if(known.some(y=>y.hazardId===x.hazardId&&y.startElapsedDay<=x.recoveryEndElapsedDay&&y.recoveryEndElapsedDay>=x.startElapsedDay))return false;
 return true;
}
export function rebaseHazardCascades(r,delta){if(int(r.cascades?.evictedThrough))r.cascades.evictedThrough+=delta;for(const x of r.cascades?.rows||[]){x.elapsedDay+=delta;x.parent.day+=delta;x.parent.end+=delta;x.parent.recoveryEnd+=delta;}}
