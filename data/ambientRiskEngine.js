import {isNaturalHazardOwnedText,hazardOwnedRiskCategory} from './hazardOwnership.js?v=1.4.7';
// CP1: detached, deterministic daily candidate evaluator. Native storage,
// chronology transactions, skip reservoir, approval UI and PT simulation are
// intentionally not wired. Only narrow, day-valid input projections are read.
import { CATEGORY_TYPES, SCOPES, SEVERITIES, LIMITS, dayNumber, normalizeControls,
    normalizeState, normalizeProjections, isActiveIncident, capacity } from './ambientRiskSchema.js?v=1.4.7';
import { randomUnit, weightedChoice, occurrenceKey } from './ambientRiskRandom.js?v=1.4.7';
import { choosePresetEvent } from './ambientRiskPresets.js?v=1.4.7';
import {advanceThreats,linkOrStartThreat,threatMultiplier,organizationThreatMultiplier,applyThreatDecisions} from './ambientRiskThreats.js?v=1.4.7';
import { SUSCEPTIBILITY } from './characterLibrarySchema.js?v=1.4.7';

const enabled = c => c.enabled && !c.excluded && c.weight > 0 && !hazardOwnedRiskCategory(c);
const clamp = (v,min,max) => Math.max(min,Math.min(max,v));
const intDraw = (a,b,u) => a + Math.floor((b-a+1)*u);
const range = {minor:[1,3],moderate:[4,14],severe:[15,60],critical:[15,60]};
const orgTypes = new Set(['organization','school','business','faction']);
export const eligibleChar = (p,c,controls) =>
    !['unavailable','deceased'].includes(p.availability) && p.permissions.eligible !== false &&
    !controls.characterExclusions.some(x=>x.characterId===p.characterId&&x.categoryId===c.categoryId);

export function allowedOutcomes(category, scope, target, controls, severity) {
    return category.outcomes.filter(o=>{
        if(o==='consequence')return true;
        if(scope==='organization')return false;
        if(o==='recoverableInjury')return !target || target.permissions.temporaryInjury === true;
        if(o==='permanentInjury')return ['severe','critical'].includes(severity)&&(scope==='background'?controls.allowBackgroundPermanentInjury:controls.allowPermanentInjury)&&(!target||target.permissions.permanentInjury===true);
        if(o==='death')return severity==='critical'&&(scope==='background'?controls.allowBackgroundDeath:controls.allowDeath)&&(!target||target.permissions.death===true);
        return false;
    });
}
function severityOptions(c,scope,target,controls) {
    return SEVERITIES.slice(0,SEVERITIES.indexOf(c.severityLimit)+1).filter(s=>
        c.severityWeights[s]>0 && allowedOutcomes(c,scope,target,controls,s).length);
}
function susceptibility(p,domain) {
    return SUSCEPTIBILITY[p?.resistance.find(r=>r.domain===domain)?.level??'normal'];
}
export function exposureWeight(p,c,day,incidents,controls) {
    const active=p.targeted.find(t=>t.domain===c.domain&&t.startDay<=day&&day<t.endDay);
    const recent=incidents.some(i=>i.targetId===p.characterId&&['npc','pc'].includes(i.scope)&&
        i.status==='accepted'&&i.outcomeClass!=='none'&&i.elapsedDay<day&&day-i.elapsedDay<=controls.recentDays&&
        !controls.suppressed.includes(i.occurrenceKey));
    return (active?.exposureMultiplier??1)*(recent?controls.recentMultiplier:1);
}
function updateFluctuations(state,controls,day,draw) {
    const categories=controls.categories.filter(enabled);
    const old=new Map(state.fluctuations.filter(f=>f.endDay>day).map(f=>[f.categoryId,f]));
    const rows=[];
    for(const c of categories){
        const f=c.fluctuation;
        if(!f.enabled)continue;
        if(old.has(c.categoryId)){rows.push(old.get(c.categoryId));continue;}
        if(draw('fluctuation-start',c.categoryId)>=f.chance)continue;
        const rising=draw('fluctuation-direction',c.categoryId)<.5;
        const u=draw('fluctuation-strength',c.categoryId);
        const multiplier=rising?1+(f.maxMultiplier-1)*u:f.minMultiplier+(1-f.minMultiplier)*u;
        rows.push({categoryId:c.categoryId,startDay:day,endDay:day+intDraw(f.minDays,f.maxDays,draw('fluctuation-duration',c.categoryId)),multiplier});
    }
    return rows;
}
export function distribution(controls,fluctuations,threats=[],communities=[]) {
    const modifiers=new Map(fluctuations.map(f=>[f.categoryId,f.multiplier]));
    const rows=controls.categories.filter(enabled).map(c=>({category:c,base:c.weight,effective:c.weight*clamp((modifiers.get(c.categoryId)??1)*threatMultiplier(c,threats,communities),.25,3)}));
    const base=rows.reduce((n,r)=>n+r.base,0),effective=rows.reduce((n,r)=>n+r.effective,0);
    return {rows,masterChance:base?clamp(controls.masterChance*effective/base,0,1):0};
}
function retain(incidents,day) {
    const protectedRows=incidents.filter(r=>r.status==='pendingApproval'||isActiveIncident(r,day));
    const completed=incidents.filter(r=>r.status!=='pendingApproval'&&!isActiveIncident(r,day)).slice(-LIMITS.completed);
    if(protectedRows.filter(r=>r.status==='pendingApproval').length>LIMITS.pending)capacity('pending approval capacity');
    return [...protectedRows,...completed].sort((a,b)=>a.elapsedDay-b.elapsedDay);
}
function selectTarget(c,controls,projections,state,day,mode,draw){
    const people=projections.characters.filter(p=>eligibleChar(p,c,controls));
    const eligible=(scope,target)=>severityOptions(c,scope,target,controls).length>0;
    // Select scope once. Do not renormalize away an empty population or reroll
    // toward the PC. Background fallback is explicitly category-permitted.
    const scopes=SCOPES.filter(s=>c.scopes.includes(s));
    const chosen=weightedChoice(scopes,s=>controls.scopeWeights[s],draw('scope',c.categoryId));
    const background=()=>c.scopes.includes('background')&&controls.scopeWeights.background>0&&eligible('background',null)?{scope:'background',target:null,targetId:null}:null;
    if(chosen==='background')return background();
    if(chosen==='npc'){
        const pool=people.filter(p=>p.role==='npc'&&eligible('npc',p));
        const target=weightedChoice(pool,p=>exposureWeight(p,c,day,state.incidents,controls),draw('target',c.categoryId,'npc'));
        return target?{scope:'npc',target,targetId:target.characterId}:background();
    }
    if(chosen==='organization'){
        const pool=projections.communities.filter(g=>!g.excluded&&orgTypes.has(g.type)&&eligible('organization',null));
        const target=weightedChoice(pool,g=>organizationThreatMultiplier(c,g.communityId,state.threats,state.fluctuations.find(f=>f.categoryId===c.categoryId)?.multiplier??1),draw('target',c.categoryId,'organization'));
        return target?{scope:'organization',target:null,targetId:target.communityId}:background();
    }
    if(chosen==='pc'){
        const known=projections.characters.filter(p=>p.role==='pc');
        if(mode==='daily'){
            // Generic proximity opportunity: no personal injury or identity
            // inferred. If a PC is registered, honor their explicit exclusion.
            if(known.length>1||known.length===1&&!eligibleChar(known[0],c,controls)||!eligible('pc',null))return background();
            return {scope:'pc',target:null,targetId:null};
        }
        if(!controls.pcOffscreen||known.length!==1)return background();
        const target=people.find(p=>p.role==='pc'&&eligible('pc',p));
        return target?{scope:'pc',target,targetId:target.characterId}:background();
    }
    return null;
}
export function evaluateDay({state:rawState,controls:rawControls,day,characters=[],communities=[],mode='daily'}){
    const state=normalizeState(rawState),controls=normalizeControls(rawControls);
    dayNumber(day);
    if(!['daily','skip'].includes(mode))throw Error('ART invalid evaluation mode');
    if(controls.seed!==state.seed)throw Error('ART seed mismatch');
    if(day<state.cursor||day>state.cursor+1)throw Error('ART requires consecutive story days; restore a snapshot or rebase explicitly');
    const suppressed=new Set(controls.suppressed);
    if(day===state.cursor)return {state:applyThreatDecisions({...state,incidents:state.incidents.filter(x=>!suppressed.has(x.occurrenceKey))},controls),incident:null,reason:'alreadyEvaluated',masterChance:null};
    // A disabled interval never accrues fluctuations/incident candidates.
    let next=advanceThreats({...state,cursor:day,incidents:state.incidents.filter(x=>!suppressed.has(x.occurrenceKey))},controls,day,communities);
    if(!controls.enabled){next.fluctuations=[];next.incidents=retain(next.incidents,day);return {state:normalizeState(next),incident:null,reason:'disabled',masterChance:0};}
    const projections=normalizeProjections(characters,communities);
    const draw=(purpose,...parts)=>randomUnit(state.seed,day,purpose,...parts);
    next.fluctuations=updateFluctuations(state,controls,day,draw);
    const dist=distribution(controls,next.fluctuations,next.threats,projections.communities);
    const finish=(incident,reason)=>{
        if(incident){const result=linkOrStartThreat(next,controls,incident,projections.communities,{allowStart:mode!=='skip'});next=result.state;incident=result.incident;next.incidents.push(incident);}
        next.incidents=retain(next.incidents,day);
        return {state:normalizeState(next),incident:incident?{...incident}:null,reason,masterChance:dist.masterChance};
    };
    if(!dist.rows.length)return finish(null,'noCategory');
    if(draw('master')>=dist.masterChance)return finish(null,'quiet');
    const key=occurrenceKey(state.seed,day);
    if(suppressed.has(key))return finish(null,'suppressed');
    const category=weightedChoice(dist.rows,x=>x.effective,draw('category')).category;
    const safeNames=(category.eventNames??[]).filter(n=>!isNaturalHazardOwnedText(n));
    if((category.eventNames?.length&&!safeNames.length)||isNaturalHazardOwnedText(category.displayLabel)||isNaturalHazardOwnedText(category.scenarioHint))return finish(null,'noCategory');
    const selected=selectTarget(category,controls,projections,next,day,mode,draw);
    if(!selected)return finish(null,'noEligibleScope');
    const {scope,target,targetId}=selected;
    const severity=weightedChoice(severityOptions(category,scope,target,controls),s=>category.severityWeights[s],draw('severity',category.categoryId));
    if(!severity)return finish(null,'noEligibleOutcome');
    const meta=CATEGORY_TYPES[category.type];
    const conditionalSuccess=meta.attempt?clamp(category.success*susceptibility(target,category.domain),0,1):1;
    const opportunity=mode==='daily'&&['npc','pc'].includes(scope);
    let outcomeClass='unresolved',recoveryEndDay=null,status='accepted';
    if(!opportunity){
        if(meta.attempt&&draw('success',category.categoryId)>=conditionalSuccess)outcomeClass='none';
        else outcomeClass=weightedChoice(allowedOutcomes(category,scope,target,controls,severity),()=>1,draw('outcome',category.categoryId));
        if(!outcomeClass)return finish(null,'noEligibleOutcome');
        if(outcomeClass==='recoverableInjury'){const [lo,hi]=range[severity];recoveryEndDay=day+intDraw(lo,hi,draw('recovery',category.categoryId));}
        if(scope!=='background'&&['permanentInjury','death'].includes(outcomeClass)){
            if(next.incidents.filter(i=>i.status==='pendingApproval').length>=LIMITS.pending)return finish(null,'pendingCapacity');
            status='pendingApproval';
        }
    }
    // Purpose-separated draw: no changes to master/category/severity/outcome RNG.
    const event=choosePresetEvent(category,draw('preset-event',category.categoryId,category.presetGenre));
    const eventName=safeNames.length?safeNames[Math.floor(draw('generated-event-name',category.categoryId)*safeNames.length)]:null;
    const flavor={...(event?{presetEvent:event.key,scenarioHint:event.cue}:{}),...(eventName?{eventName}:{})};
    return finish({...flavor,...Object.fromEntries(["scenarioHint","backgroundRole","backgroundRoles"].filter(k=>Object.hasOwn(category,k)).map(k=>[k,category[k]])),id:key,occurrenceKey:key,elapsedDay:day,categoryId:category.categoryId,type:category.type,severity,scope,targetId,outcomeClass,recoveryEndDay,status,deliveryState:opportunity?'opportunity':'offscreen',conditionalSuccess,createdConfigRevision:controls.revision},'incident');
}
