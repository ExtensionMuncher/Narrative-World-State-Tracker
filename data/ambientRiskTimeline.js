// Pure timeline/controller contracts. No transcript, storage, provider or UI.
import {createState,normalizeState,normalizeControls,dayNumber,isActiveIncident,LIMITS,THREAT_LIMITS,capacity} from './ambientRiskSchema.js?v=1.4.7';
import {evaluateDay} from './ambientRiskEngine.js?v=1.4.7';
import {advanceThreats,applyThreatDecisions,mergeThreatDecisions,linkOrStartThreat} from './ambientRiskThreats.js?v=1.4.7';
import {randomUnit,idOrder} from './ambientRiskRandom.js?v=1.4.7';
export const ART_KEYS=Object.freeze(['ambientRiskState','ambientRiskControls']);
const own=(o,k)=>Object.hasOwn(o,k);
export const elapsed=world=>dayNumber(world?.currentDay?.elapsedStoryDays??0);
export function decodeRiskBundle(container,prefix=''){
    const [a,b]=ART_KEYS.map(k=>prefix+k);
    if(own(container,a)!==own(container,b))throw Error('Incomplete ART bundle');
    if(!own(container,a)||container[a]===null&&container[b]===null)return null;
    const state=normalizeState(container[a]),controls=normalizeControls(container[b]);
    if(state.seed!==controls.seed)throw Error('ART seed mismatch');
    return {state,controls};
}
export const encodeRiskBundle=b=>b?{ambientRiskState:normalizeState(b.state),ambientRiskControls:normalizeControls(b.controls)}:{ambientRiskState:null,ambientRiskControls:null};
export function validateRiskSnapshots(snapshots){
    for(const row of Object.values(snapshots??{})){
        if(!row||!own(row,'ambientRiskStateSnapshot')||row.ambientRiskStateSnapshot===null)continue;
        const state=normalizeState(row.ambientRiskStateSnapshot);
        if(state.cursor!==elapsed(row.worldStateSnapshot))throw Error('ART snapshot cursor does not match world');
    }
}
export function suppressState(state,controls){
    const removed=new Set(controls.suppressed);
    return normalizeState(applyThreatDecisions({...state,incidents:state.incidents.filter(i=>!removed.has(i.occurrenceKey))},controls));
}
function retain(incidents,day){
    const protectedRows=incidents.filter(i=>i.status==='pendingApproval'||isActiveIncident(i,day));
    const completed=incidents.filter(i=>i.status!=='pendingApproval'&&!isActiveIncident(i,day)).sort((a,b)=>a.elapsedDay-b.elapsedDay).slice(-LIMITS.completed);
    return [...protectedRows,...completed];
}
// Same-seed, same stable threat identity only. Never revive ownership
// merely because an older snapshot or import had already evicted its origin.
function preserveHazardThreatOrigins(state,current){
    if(!state.threats||!current||state.seed!==current.seed)return state;
    const owned=new Set((normalizeState(current).threats??[]).filter(t=>t.hazardOwnedOrigin).map(t=>t.id));
    return {...state,threats:state.threats.map(t=>owned.has(t.id)?{...t,hazardOwnedOrigin:true}:t)};
}
export function rewindRisk(bundle,snapshot,day){
    if(!bundle)return null;
    dayNumber(day);
    // A prior seed (or pre-ART snapshot) must not restore foreign history.
    const state=snapshot==null?createState(bundle.controls.seed,day):normalizeState(snapshot);
    if(state.cursor!==day)throw Error('ART rewind cursor mismatch');
    if(state.seed!==bundle.controls.seed)return {controls:bundle.controls,state:suppressState(createState(bundle.controls.seed,day),bundle.controls)};
    // Native snapshots restore mechanical history, not withdrawn author
    // authorization. Only the same still-approved observable excerpt may
    // survive a rewind to a snapshot that already contained that approval.
    const latest=new Map(bundle.state.incidents.map(r=>[r.id,r]));
    const incidents=state.incidents.map(row=>{
        const current=latest.get(row.id),next={...row};
        if(current?.settingProfileId)next.settingProfileId=current.settingProfileId;
        if(bundle.controls.rumorOverrides?.includes(row.id))next.rumorAutomatic=false;
        if(row.rumorDisclosure&&(!current?.rumorDisclosure||
            JSON.stringify(row.rumorDisclosure)!==JSON.stringify(current.rumorDisclosure)||
            next.settingProfileId!==row.rumorDisclosure.profileId))delete next.rumorDisclosure;
        return next;
    });
    return {controls:bundle.controls,state:suppressState(preserveHazardThreatOrigins({...state,incidents},bundle.state),bundle.controls)};
}
export function rebaseRisk(bundle,day){
    if(!bundle)return null;
    // Stable occurrence identity includes elapsed day. Do not silently remap
    // established history or tombstones to a different coordinate system.
    if(bundle.state.cursor===day)return bundle;
    if(bundle.state.incidents.length||bundle.state.fluctuations.length||bundle.controls.suppressed.length||bundle.state.threats?.length||bundle.controls.threatDecisions?.length||bundle.controls.rumorOverrides?.length||bundle.controls.enabled)
        throw Error('ART chronology is initialized; use Previous Day or explicit reset before changing the elapsed-day baseline.');
    return {controls:bundle.controls,state:createState(bundle.controls.seed,day)};
}
export function mergeRiskImport(current,incoming,day){
    if(!incoming){
        // A legacy import cannot implicitly erase durable protections.
        return current?rewindRisk(current,null,day):null;
    }
    if(incoming.state.cursor!==day)throw Error('Imported ART cursor does not match imported world.');
    if(current&&current.controls.seed!==incoming.controls.seed)throw Error('ART seed differs; explicit whole-chat reset is required to replace the risk namespace.');
    const overrides=[...new Set([...(current?.controls.rumorOverrides??[]),...(incoming.controls.rumorOverrides??[])])];
    const controls=normalizeControls({...incoming.controls,...(overrides.length?{rumorOverrides:overrides}:{}),revision:current?Math.max(current.controls.revision+1,incoming.controls.revision):incoming.controls.revision,suppressed:[...new Set([...(current?.controls.suppressed??[]),...incoming.controls.suppressed])],...(current?.controls.threatDecisions||incoming.controls.threatDecisions?{threatDecisions:mergeThreatDecisions(current?.controls.threatDecisions,incoming.controls.threatDecisions)}:{})});
    const latest=new Map((current?.state.incidents??[]).map(r=>[r.id,r]));
    const protectedIds=new Set(current?.controls.rumorOverrides??[]);
    const incidents=incoming.state.incidents.map(row=>{
        if(!protectedIds.has(row.id))return row;
        const next={...row,rumorAutomatic:false};
        if(JSON.stringify(row.rumorDisclosure)!==JSON.stringify(latest.get(row.id)?.rumorDisclosure))delete next.rumorDisclosure;
        return next;
    });
    return {controls,state:suppressState(preserveHazardThreatOrigins({...incoming.state,incidents},current?.state),controls)};
}
export function reconfigureRisk(previous,controls,day){
    controls=normalizeControls(controls);dayNumber(day);
    if(previous&&previous.controls.seed!==controls.seed)throw Error('ART seed cannot be changed by settings.');
    if(previous){
        if(previous.state.cursor!==day)throw Error('ART cursor does not match current day.');
        controls=normalizeControls({...controls,revision:previous.controls.revision+1,suppressed:[...new Set([...previous.controls.suppressed,...controls.suppressed])],...(previous.controls.rumorOverrides||controls.rumorOverrides?{rumorOverrides:[...new Set([...(previous.controls.rumorOverrides??[]),...(controls.rumorOverrides??[])])]}:{}),...(previous.controls.threatDecisions||controls.threatDecisions?{threatDecisions:mergeThreatDecisions(previous.controls.threatDecisions,controls.threatDecisions)}:{})});
    }
    let state=previous?.state??createState(controls.seed,day);
    if(!controls.enabled||!previous?.controls.enabled)state=normalizeState({...state,fluctuations:[]});
    return {controls,state:suppressState(state,controls)};
}
// Bounded deterministic priority sample. Candidate decisions use history from
// before the skip, not discarded events. Suppressed candidate slots still
// compete in the reservoir and are never replaced at landing.
export async function prepareRiskAdvance(bundle,targetDay,{mode='daily',projectionForDay,communities=[],valid=()=>true,yieldEvery=128}={}){
    if(!bundle)return null;
    const controls=normalizeControls(bundle.controls),state=normalizeState(bundle.state);
    dayNumber(targetDay);
    const span=targetDay-state.cursor;
    if(span<0||span>36500||mode==='daily'&&span!==1||!['daily','skip'].includes(mode))throw Error('Invalid ART advance duration');
    const check=()=>{if(valid()!==true)throw Error('ART advance cancelled or stale');};
    check();
    if(!controls.enabled||span===0){
        return {controls,state:suppressState(normalizeState(advanceThreats({...state,cursor:targetDay,fluctuations:controls.enabled?state.fluctuations:[],incidents:retain(state.incidents,targetDay)},controls,targetDay,communities,false)),controls),selected:[]};
    }
    if(typeof projectionForDay!=='function')throw Error('ART requires day-valid character projection');
    if(mode==='daily'){
        const r=evaluateDay({state,controls,day:targetDay,characters:projectionForDay(targetDay),communities,mode});
        check();return {controls,state:r.state,selected:r.incident?[r.incident]:[]};
    }
    const removed=new Set(controls.suppressed);
    // Normalization of a large suppression ledger is not repeated for every day.
    // Filter history once, roll with no tombstones, and filter retained slots
    // only at landing. This preserves the original deterministic priority set.
    const rollingControls=normalizeControls({...controls,suppressed:[]});
    let current=suppressState(state,controls),reservoir=[];
    for(let day=state.cursor+1;day<=targetDay;day++){
        const r=evaluateDay({state:current,controls:rollingControls,day,characters:projectionForDay(day),communities,mode});
        if(r.incident&&controls.skipCap){
            const priority=randomUnit(controls.seed,day,'skip-priority');
            reservoir.push({priority,incident:r.incident});
            reservoir.sort((a,b)=>a.priority-b.priority||idOrder(a.incident.id,b.incident.id));
            if(reservoir.length>controls.skipCap)reservoir.pop();
        }
        // Candidate never enters recent-victim or recovery history until selected.
        current=normalizeState({...r.state,incidents:retain(current.incidents,day),...(r.state.threats?{threats:r.state.threats.map(t=>r.incident?.threatId===t.id?{...t,linkedIncidentIds:t.linkedIncidentIds.filter(id=>id!==r.incident.id)}:t)}:{})});
        if((day-state.cursor)%yieldEvery===0){await new Promise(resolve=>setTimeout(resolve,0));check();}
    }
    const pending=current.incidents.filter(i=>i.status==='pendingApproval').length;
    let available=LIMITS.pending-pending;
    const selected=reservoir.map(r=>r.incident).sort((a,b)=>a.elapsedDay-b.elapsedDay).filter(i=>{
        if(removed.has(i.occurrenceKey))return false;
        if(i.status==='pendingApproval'){if(available<=0)return false;available--;}
        return true;
    });
    check();
    // Retained slots alone can extend provenance or seed new activity at landing.
    const kept=[];
    for(let i of selected){
        if(i.threatId){
            const t=current.threats?.find(t=>t.id===i.threatId);
            if(t&&t.linkedIncidentIds.length<THREAT_LIMITS.links)current={...current,threats:current.threats.map(x=>x.id===t.id?{...x,linkedIncidentIds:[...x.linkedIncidentIds,i.id]}:x)};
            else if(t){const {threatId,...rest}=i;i=rest;}
        }else{
            const result=linkOrStartThreat(current,controls,i,communities,{allowLink:false});current=result.state;i=result.incident;
        }
        kept.push({...i,deliveryDay:targetDay});
    }
    return {controls,state:normalizeState({...current,incidents:retain([...current.incidents,...kept],targetDay)}),selected:kept};
}
