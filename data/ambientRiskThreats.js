import {hazardOwnedRiskCategory,hazardOwnedRiskRecord} from './hazardOwnership.js?v=1.4.6';
import {presetEvent} from './ambientRiskPresets.js?v=1.4.6';
// Deterministic fictional ambient conditions; no narrative or provider access.
import {CATEGORY_TYPES,THREAT_LIMITS,normalizeState,normalizeControls} from './ambientRiskSchema.js?v=1.4.6';
import {randomUnit,weightedChoice,idOrder} from './ambientRiskRandom.js?v=1.4.6';
const orgTypes=new Set(['organization','school','business','faction']);
const live=t=>t.status==='active'||t.status==='dormant';
const rank={end:1,close:2,remove:3};
export const THREAT_COOLDOWN=7, THREAT_RETURN_CHANCE=.025;
const draw=(c,d,p,...a)=>randomUnit(c.seed,d,'threat-'+p,...a);
export const threatLabel=t=>CATEGORY_TYPES[t.type].label+' — '+(t.template.kind==='cluster'?'recurring condition':'recurring source');
export function mergeThreatDecisions(a=[],b=[]){
    const rows=new Map();
    for(const x of [...a,...b]){const old=rows.get(x.id);if(!old||rank[x.action]>rank[old.action]||rank[x.action]===rank[old.action]&&x.day>old.day)rows.set(x.id,x);}
    return [...rows.values()];
}
function retain(rows){
    const terminal=rows.filter(t=>!live(t)).sort((a,b)=>b.closedDay-a.closedDay||idOrder(a.id,b.id)).slice(0,THREAT_LIMITS.terminal);
    return [...rows.filter(live),...terminal].sort((a,b)=>idOrder(a.id,b.id));
}
const inactive=(t,day,status=t.template.lifecycleType==='resolutionDependent'?'dormant':'expired')=>({...t,status,closedDay:Math.max(t.startDay,day)});
function applyDecision(t,decisions,day){
    const d=decisions.get(t.id);if(!d)return t;
    if(d.action==='remove')return t.status==='removed'?t:inactive(t,Math.min(day,d.day),'removed');
    if(d.action==='close')return ['removed','resolved'].includes(t.status)?t:inactive(t,Math.min(day,d.day),'resolved');
    if(t.status==='active'&&t.startDay<=d.day)return inactive(t,Math.min(day,d.day,t.endDay));
    return t;
}
export function applyThreatDecisions(state,controls){
    if(!state.threats)return state;
    const decisions=new Map((controls.threatDecisions??[]).map(x=>[x.id,x]));
    return {...state,threats:retain(state.threats.map(t=>applyDecision(t,decisions,state.cursor)))};
}
const orgEligible=(id,communities)=>communities.some(g=>g.communityId===id&&!g.excluded&&orgTypes.has(g.type));
function categoryFor(t,c){return c.categories.find(x=>x.categoryId===t.categoryId&&x.type===t.type&&x.enabled&&!x.excluded&&x.weight>0&&!hazardOwnedRiskCategory(x));}
function eligible(t,c,communities){
    const cat=categoryFor(t,c);
    return !t.hazardOwnedOrigin&&!!cat&&(!t.organizationId||cat.scopes.includes('organization')&&orgEligible(t.organizationId,communities));
}
function room(rows,categoryId){const a=rows.filter(t=>t.status==='active');return a.length<THREAT_LIMITS.active&&!a.some(t=>t.categoryId===categoryId);}
export function advanceThreats(state,controls,day,communities=[],resurface=true){
    if(!state.threats)return state;
    const decisions=new Map((controls.threatDecisions??[]).map(x=>[x.id,x]));
    let rows=state.threats.map(t=>{
        t=applyDecision(t,decisions,day);
        return t.status==='active'&&t.endDay<=day?inactive(t,t.endDay):t;
    });
    if(controls.enabled&&resurface){
        for(const t of [...rows].sort((a,b)=>idOrder(a.id,b.id))){
            const d=decisions.get(t.id);
            if(t.status!=='dormant'||day-Math.max(t.closedDay,d?.day??0)<THREAT_COOLDOWN||!room(rows,t.categoryId)||!eligible(t,controls,communities))continue;
            const template=categoryFor(t,controls).threatTemplates?.find(x=>x.templateId===t.template.templateId&&x.enabled&&!x.needsReview);
            if(!template||draw(controls,day,'return',t.id)>=THREAT_RETURN_CHANCE)continue;
            rows=rows.map(x=>x.id===t.id?{...x,status:'active',startDay:day,endDay:day+x.template.durationDays,closedDay:null}:x);
        }
    }
    return {...state,threats:retain(rows)};
}
export function threatMultiplier(category,threats=[],communities=[]){
    const orgs=communities.filter(g=>!g.excluded&&orgTypes.has(g.type));
    // A scoped organization's condition never raises unrelated targets' odds.
    // Its category modifier is safe only when the entire category pool is that organization.
    return Math.max(1,...threats.filter(t=>!t.hazardOwnedOrigin&&t.status==='active'&&t.categoryId===category.categoryId&&t.type===category.type&&
        (!t.organizationId||category.scopes.length===1&&category.scopes[0]==='organization'&&orgs.length===1&&orgs[0].communityId===t.organizationId)).map(t=>t.template.multiplier));
}
export function organizationThreatMultiplier(category,id,threats=[],fluctuation=1){
    const multiplier=Math.max(1,...threats.filter(t=>!t.hazardOwnedOrigin&&t.status==='active'&&t.categoryId===category.categoryId&&t.type===category.type&&t.organizationId===id).map(t=>t.template.multiplier));
    return Math.min(3,fluctuation*multiplier)/fluctuation;
}
export function linkOrStartThreat(state,controls,incident,communities=[],{allowStart=true,allowLink=true}={}){
    if(hazardOwnedRiskRecord(incident,presetEvent(incident.presetEvent,incident.type))||!controls.enabled||incident.status!=='accepted'||incident.outcomeClass==='none'||incident.outcomeClass==='unresolved'||incident.threatId)return {state,incident};
    const cat=controls.categories.find(c=>c.categoryId===incident.categoryId&&c.type===incident.type&&c.enabled&&!c.excluded&&c.weight>0&&!hazardOwnedRiskCategory(c)&&c.scopes.includes(incident.scope));
    if(!cat||incident.scope==='organization'&&!orgEligible(incident.targetId,communities))return {state,incident};
    const rows=state.threats??[],day=state.cursor;
    const compatible=rows.filter(t=>!t.hazardOwnedOrigin&&t.status==='active'&&t.categoryId===cat.categoryId&&t.type===cat.type&&t.startDay<=day&&day<t.endDay&&incident.elapsedDay>=Number(t.originIncidentId.split('_')[2])&&t.linkedIncidentIds.length<THREAT_LIMITS.links&&
        (t.organizationId?t.organizationId===incident.targetId&&incident.scope==='organization':incident.scope!=='organization'));
    const candidate=allowLink?weightedChoice([null,...compatible],t=>t?t.template.multiplier:1,draw(controls,incident.elapsedDay,'link',incident.id)):null;
    if(candidate){
        return {state:{...state,threats:rows.map(t=>t.id===candidate.id?{...t,linkedIncidentIds:[...t.linkedIncidentIds,incident.id]}:t)},incident:{...incident,threatId:candidate.id}};
    }
    if(!allowStart||!room(rows,cat.categoryId))return {state,incident};
    const id=incident.id.replace(/^art1_/,'pt1_');
    const decision=(controls.threatDecisions??[]).find(d=>d.id===id);
    if(rows.some(t=>t.id===id)||decision?.action==='remove')return {state,incident};
    const unresolved=rows.filter(t=>live(t)&&t.template.lifecycleType==='resolutionDependent').length;
    const templates=(cat.threatTemplates??[]).filter(t=>t.enabled&&!t.needsReview&&(t.lifecycleType==='selfLimiting'||unresolved<THREAT_LIMITS.dormant)&&draw(controls,incident.elapsedDay,'start',t.templateId)<t.startChance);
    const template=weightedChoice(templates,()=>1,draw(controls,incident.elapsedDay,'template',cat.categoryId));
    if(!template)return {state,incident};
    const t={id,originIncidentId:incident.id,categoryId:cat.categoryId,type:cat.type,template:{...template},organizationId:incident.scope==='organization'?incident.targetId:null,startDay:day,endDay:day+template.durationDays,status:'active',closedDay:null,linkedIncidentIds:[incident.id]};
    return {state:{...state,threats:retain([...rows,applyDecision(t,new Map(decision?[[id,decision]]:[]),day)])},incident:{...incident,threatId:id}};
}
export function decideThreat(bundle,expected,action){
    const state=normalizeState(bundle.state),controls=normalizeControls(bundle.controls),t=state.threats?.find(x=>x.id===expected.id);
    if(!t||JSON.stringify(t)!==JSON.stringify(expected)||!['end','close','remove'].includes(action)||action==='end'&&t.status!=='active'||action==='close'&&!live(t)||action==='remove'&&t.status==='removed')throw Error('ART threat changed or action unavailable.');
    const next=normalizeControls({...controls,revision:controls.revision+1,threatDecisions:mergeThreatDecisions(controls.threatDecisions,[{id:t.id,action,day:state.cursor}])});
    return {controls:next,state:normalizeState(applyThreatDecisions(state,next))};
}
export function resolveThreats(bundle,ids){
    const state=normalizeState(bundle.state),controls=normalizeControls(bundle.controls);
    const selected=new Set(ids);
    return {controls,state:normalizeState({...state,threats:retain((state.threats??[]).map(t=>selected.has(t.id)&&live(t)&&t.template.lifecycleType==='resolutionDependent'?inactive(t,state.cursor,'resolved'):t))})};
}
