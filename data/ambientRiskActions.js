import {hazardOwnedRiskRecord} from './hazardOwnership.js?v=1.4.7';
import {presetEvent} from './ambientRiskPresets.js?v=1.4.7';
// Explicit UI decisions; no generation, narrative reads or side effects.
import {normalizeControls,normalizeState,normalizeProjections,SEVERITIES,LIMITS,GENERATED_PROFILE_LIMITS,makeCategory,normalizeCategory,CATEGORY_TYPES,isActiveIncident} from './ambientRiskSchema.js?v=1.4.7';
import {eligibleChar,allowedOutcomes,distribution} from './ambientRiskEngine.js?v=1.4.7';
import {linkOrStartThreat} from './ambientRiskThreats.js?v=1.4.7';
import {randomUnit} from './ambientRiskRandom.js?v=1.4.7';
import {genrePool,PRESET_TYPES,PRESET_NAMES,isPresetName,matchesPreset,isGeneratedPreset,isUserPreset,generatedPresetCount,GENERATED_PRESET_LIMIT} from './ambientRiskPresets.js?v=1.4.7';
export const retainedRiskCategories=controls=>[...controls.categories,...Object.values(controls.presetProfiles??{}).flat(),...(controls.retiredCategories??[])];
const orgTypes=new Set(['organization','school','business','faction']);
const recoveryRanges={minor:[1,3],moderate:[4,14],severe:[15,60],critical:[15,60]};
const fail=m=>{throw Error('ART: '+m);};
// Character Library redirects are durable. Explicit exclusions follow the
// canonical identity rather than silently being lost when two profiles merge.
export function groupRiskExclusions(exclusions,redirects=[]){
    const edges=new Map(redirects.map(r=>[r.from,r.to])),rows=new Map();
    for(const x of exclusions){
        let id=x.characterId;const seen=new Set();
        while(edges.has(id)){if(seen.has(id))fail('Invalid character redirect.');seen.add(id);id=edges.get(id);}
        const key=JSON.stringify([id,x.categoryId]);
        if(!rows.has(key))rows.set(key,{characterId:id,categoryId:x.categoryId,sourceIds:[]});
        const group=rows.get(key);
        if(!group.sourceIds.includes(x.characterId))group.sourceIds.push(x.characterId);
    }
    return [...rows.values()];
}
export function effectiveRiskControls(controls,redirects=[]){
    return normalizeControls({...controls,characterExclusions:groupRiskExclusions(controls.characterExclusions,redirects).map(({characterId,categoryId})=>({characterId,categoryId}))});
}
export function approvalReason(row,controls,characters,communities,outcome=row.outcomeClass){
    if(hazardOwnedRiskRecord(row,presetEvent(row.presetEvent,row.type)))return 'Natural hazards belong to the hazard engine; discard this legacy proposal.';
    if(row.status!=='pendingApproval')return 'Proposal is no longer pending.';
    if(!controls.enabled)return 'Enable ART before accepting a proposal.';
    if(controls.suppressed.includes(row.occurrenceKey))return 'Occurrence was removed.';
    const c=retainedRiskCategories(controls).find(x=>x.categoryId===row.categoryId);
    if(!c||c.type!==row.type||!c.enabled||c.excluded||!c.weight||!c.scopes.includes(row.scope))return 'Category is no longer eligible.';
    if(SEVERITIES.indexOf(row.severity)>SEVERITIES.indexOf(c.severityLimit))return 'Severity is no longer permitted.';
    let target=null;
    if(row.scope==='npc'||row.scope==='pc'){
        target=characters.find(p=>p.characterId===row.targetId&&p.role===row.scope);
        if(!target||!eligibleChar(target,c,controls))return 'Character is missing or excluded.';
        if(row.scope==='pc'&&!controls.pcOffscreen)return 'PC offscreen consequences are disabled.';
    }else if(row.scope==='organization'){
        if(!communities.some(g=>g.communityId===row.targetId&&!g.excluded&&orgTypes.has(g.type)))return 'Organization is missing or excluded.';
    }
    if(!allowedOutcomes(c,row.scope,target,controls,row.severity).includes(outcome))return 'Current outcome permissions do not allow this decision.';
    return '';
}
export function applyIncidentDecision(bundle,expected,action,characters=[],communities=[],redirects=[]){
    const controls=normalizeControls(bundle.controls),state=normalizeState(bundle.state);
    const row=state.incidents.find(r=>r.id===expected.id);
    if(!row||JSON.stringify(row)!==JSON.stringify(expected)||controls.suppressed.includes(row.id))fail('Incident changed; refresh.');
    if(action==='discard'&&row.status!=='pendingApproval')fail('Only pending proposals can be discarded.');
    if(action==='remove'||action==='discard'){
        return {controls:normalizeControls({...controls,revision:controls.revision+1,suppressed:[...new Set([...controls.suppressed,row.id])]}),state:normalizeState({...state,incidents:state.incidents.filter(r=>r.id!==row.id)})};
    }
    let next;
    if(action==='dismiss'){
        if(row.deliveryState!=='opportunity'||!isActiveIncident(row,state.cursor))fail('No active forecast.');
        next={...row,dismissedAtDay:state.cursor};
    }else if(action==='recover'){
        if(row.status!=='accepted'||row.outcomeClass!=='recoverableInjury'||!isActiveIncident(row,state.cursor))fail('No active recovery.');
        next={...row,recoveredAtDay:state.cursor};
    }else if(action==='accept'||action==='downgrade'){
        const p=normalizeProjections(characters,communities);
        const outcome=action==='downgrade'?'recoverableInjury':row.outcomeClass;
        const why=approvalReason(row,effectiveRiskControls(controls,redirects),p.characters,p.communities,outcome);if(why)fail(why);
        if(action==='accept')next={...row,status:'accepted',approvedAtDay:state.cursor};
        else{
            const [lo,hi]=recoveryRanges[row.severity],duration=lo+Math.floor(randomUnit(controls.seed,row.elapsedDay,'recovery',row.categoryId)*(hi-lo+1));
            next={...row,status:'accepted',outcomeClass:outcome,recoveryEndDay:row.elapsedDay+duration};
        }
    }else fail('Unknown decision.');
    let threatState=state;
    if(action==='accept'||action==='downgrade'){const result=linkOrStartThreat(state,controls,next,communities,{allowLink:false});threatState=result.state;next=result.incident;}
    const rows=state.incidents.map(r=>r.id===row.id?next:r);
    const protectedRows=rows.filter(r=>r.status==='pendingApproval'||isActiveIncident(r,state.cursor));
    const completeRows=rows.filter(r=>r.status!=='pendingApproval'&&!isActiveIncident(r,state.cursor));
    // Keep the decision just made visible even when approving an old proposal
    // against a full completed ledger. Ordinary day retention resumes later.
    const decided=completeRows.find(r=>r.id===row.id);
    const completed=decided?[...completeRows.filter(r=>r.id!==row.id).slice(-(LIMITS.completed-1)),decided]:completeRows.slice(-LIMITS.completed);
    return {controls:normalizeControls({...controls,revision:controls.revision+1}),state:normalizeState({...threatState,incidents:[...protectedRows,...completed]})};
}
const definitions=PRESET_TYPES;
export const PRESETS=PRESET_NAMES;
const weights={theft:100,propertyDamage:100,accident:100,illness:100,transport:100,financial:25,social:25,work:25,institutional:5,infrastructure:25,hostileEncounter:5,environmental:25,betrayal:5,supernatural:25,equipment:100};
// Only the genre presets' relative category defaults change. Master daily
// chance, severity distributions and all outcome/eligibility rules stay intact.
const genreWeights={
    fantasy:{supernatural:100,hostileEncounter:80,environmental:65,illness:45,theft:45,transport:55,financial:25,social:30,betrayal:20,institutional:15},
    urbanFantasy:{supernatural:100,hostileEncounter:55,accident:65,illness:55,theft:60,transport:50,financial:30,social:40,institutional:25,infrastructure:45},
    scienceFiction:{equipment:100,infrastructure:85,environmental:75,accident:60,illness:55,transport:75,financial:30,social:35,work:35,institutional:30},
};
export function presetCategories(name,controls,mode){
    if(!Object.hasOwn(definitions,name)||!['merge','replace'].includes(mode))fail('Invalid preset.');
    const old=controls.categories;
    const protectedRow=c=>c.excluded||!c.enabled||controls.characterExclusions.some(x=>x.categoryId===c.categoryId);
    const result=mode==='merge'?[...old]:old.filter(protectedRow);
    for(const type of definitions[name]){
        const flavor=genrePool(name,type).length?{presetGenre:name}:{};
        const defaults={weight:genreWeights[name]?.[type]??weights[type],...flavor};
        // Preserve existing IDs and every existing explicit protection. Merge
        // adds thematic flavor, not new odds, harms or replacement categories.
        const existing=old.find(c=>c.type===type);
        if(existing){
            const i=result.findIndex(c=>c.categoryId===existing.categoryId);
            if(i<0)result.push(mode==='merge'?existing:makeCategory(existing.categoryId,type,defaults));
            else if(mode==='merge'&&flavor.presetGenre&&!protectedRow(existing)&&existing.weight>0)result[i]=normalizeCategory({...existing,...flavor});
            continue;
        }
        let id=type,i=1;while(old.some(c=>c.categoryId===id)||result.some(c=>c.categoryId===id)||controls.characterExclusions.some(x=>x.categoryId===id))id=type+'_'+i++;
        result.push(makeCategory(id,type,defaults));
    }
    if(result.length>LIMITS.categories)fail('Category limit reached; remove unused categories first.');
    return result;
}
// Legacy data may already contain a mixed list. Infer a built-in only when
// the complete membership and flavor match exactly; otherwise keep it Custom.
export function activeRiskPreset(controls){
    return controls.activePreset??Object.keys(PRESET_TYPES).find(name=>matchesPreset(name,controls.categories))??'custom';
}
export function switchRiskPreset(raw,name,{incidents=[],threats=[]}={}){
    if(!isPresetName(name))fail('Invalid preset.');
    const controls=normalizeControls(raw),active=activeRiskPreset(controls);
    const profiles=structuredClone(controls.presetProfiles??{});
    if(name===active)return normalizeControls({...controls,activePreset:active,presetProfiles:profiles});
    // Archive the previous exact category set. Never copy inactive rows into
    // the active list, including protected/disabled exclusions. Their IDs and
    // configuration are retained in their owning preset for a later switch.
    if(active!=='custom'||controls.categories.length||controls.presetLabels?.custom||controls.activePreset==='custom')profiles[active]=structuredClone(controls.categories);
    let categories;
    if(Object.hasOwn(profiles,name)){categories=profiles[name];delete profiles[name];}
    else if(name==='custom'){categories=[];}
    else if(isGeneratedPreset(name))fail('Generated preset is unavailable.');
    else{
        const reserved=new Set([...Object.values(profiles).flat().map(c=>c.categoryId),...(controls.retiredCategories??[]).map(c=>c.categoryId),...controls.characterExclusions.map(e=>e.categoryId),...incidents.map(r=>r.categoryId),...threats.map(r=>r.categoryId)]);
        // Build strictly from the selected defaults, not the current list.
        categories=presetCategories(name,{categories:[],characterExclusions:[]},'replace').map(c=>{
            let id='preset_'+name+'_'+c.type,i=1;
            while(reserved.has(id))id='preset_'+name+'_'+c.type+'_'+i++;
            reserved.add(id);return normalizeCategory({...c,categoryId:id});
        });
    }
    return normalizeControls({...controls,activePreset:name,presetProfiles:profiles,categories});
}
// One completed generation creates one independent profile, never a merge.
// IDs are allocated locally; original profiles and permissions are untouched.
export function createGeneratedRiskPreset(profile,raw,{incidents=[],threats=[]}={}){
    const controls=normalizeControls(raw);
    if(generatedPresetCount(controls)>=GENERATED_PRESET_LIMIT)fail('Preset limit reached. Delete a user-created preset first.');
    if(!profile||typeof profile.masterChance!=='number'||!Number.isFinite(profile.masterChance)||profile.masterChance<0||profile.masterChance>1||!Array.isArray(profile.categories)||profile.categories.length<1||profile.categories.length>GENERATED_PROFILE_LIMITS.categories)fail('Invalid generated profile.');
    const active=activeRiskPreset(controls),profiles=structuredClone(controls.presetProfiles??{});
    if(active!=='custom'||controls.categories.length||controls.presetLabels?.custom||controls.activePreset==='custom')profiles[active]=structuredClone(controls.categories);
    let n=1;for(const key of Object.keys(profiles))if(isGeneratedPreset(key))n=Math.max(n,Number(key.slice(10))+1);
    let name='generated_'+n;
    if(!isGeneratedPreset(name))fail('Generated preset identifier limit reached.');
    const all=[...Object.values(profiles).flat(),...(controls.retiredCategories??[])],ids=new Set([...all.map(c=>c.categoryId),...controls.characterExclusions.map(e=>e.categoryId),...incidents.map(r=>r.categoryId),...threats.map(r=>r.categoryId)]);
    const templates=new Set([...all.flatMap(c=>(c.threatTemplates??[]).map(t=>t.templateId)),...threats.map(t=>t.template?.templateId).filter(Boolean)]);
    const allocate=(set,base)=>{let id=base,i=1;while(set.has(id))id=base+'_'+i++;set.add(id);return id;};
    const used=new Set();
    const categories=profile.categories.map(candidate=>{
        const c=normalizeCategory(candidate);
        if(used.has(c.type))fail('Duplicate generated category type.');
        used.add(c.type);
        const categoryId=allocate(ids,'preset_'+name+'_'+c.type);
        const threatTemplates=(c.threatTemplates??[]).map(t=>({...t,templateId:allocate(templates,'pt_'+categoryId+'_'+t.kind),enabled:false}));
        // Rebuild from model-authorized fields only, so no model-supplied
        // outcome permissions, native IDs or activation flags can leak in.
        const framing=Object.fromEntries(['scenarioHint','backgroundRole','backgroundRoles','eventNames'].filter(k=>Object.hasOwn(c,k)).map(k=>[k,c[k]]));
        return makeCategory(categoryId,c.type,{...framing,weight:c.weight,scopes:c.scopes,success:c.success,severityLimit:c.severityLimit,severityWeights:c.severityWeights,fluctuation:c.fluctuation,...(threatTemplates.length?{threatTemplates}:{})});
    });
    if(!categories.some(c=>c.weight>0))fail('Generated profile has no positive category weight.');
    return normalizeControls({...controls,activePreset:name,presetProfiles:profiles,categories,masterChance:profile.masterChance});
}
// Names are presentation only; renaming never changes category IDs or history.
export function renameRiskPreset(raw,label){
    const c=normalizeControls(raw),name=activeRiskPreset(c);
    if(typeof label!=='string'||!label.trim())fail('Enter a preset name.');
    return normalizeControls({...c,activePreset:name,presetProfiles:c.presetProfiles??{},presetLabels:{...c.presetLabels,[name]:label.trim()}});
}
export function createManualRiskPreset(raw,label){
    const c=normalizeControls(raw);
    if(generatedPresetCount(c)>=GENERATED_PRESET_LIMIT)fail('Preset limit reached. Delete a user-created preset first.');
    const active=activeRiskPreset(c),profiles=structuredClone(c.presetProfiles??{});
    if(active!=='custom'||c.categories.length||c.presetLabels?.custom||c.activePreset==='custom')profiles[active]=structuredClone(c.categories);
    let n=1;for(const key of Object.keys(profiles))if(isGeneratedPreset(key))n=Math.max(n,Number(key.slice(10))+1);
    const name='generated_'+n;
    if(!isGeneratedPreset(name))fail('Preset identifier limit reached.');
    return renameRiskPreset({...c,activePreset:name,presetProfiles:profiles,categories:[]},label);
}
export function deleteGeneratedRiskPreset(raw,{incidents=[],threats=[],historicalCategoryIds=[]}={}){
    const c=normalizeControls(raw),name=activeRiskPreset(c);
    if(!isUserPreset(name))fail('Only user-created presets can be deleted.');
    const ids=new Set(c.categories.map(x=>x.categoryId));
    const referenced=new Set([...incidents,...threats].map(x=>x.categoryId).concat(historicalCategoryIds));
    const available=Object.keys(c.presetProfiles??{});
    const fallback=available.find(isGeneratedPreset)??available.find(key=>Object.hasOwn(PRESET_TYPES,key))??(available.includes('custom')&&(c.presetProfiles.custom.length||c.presetLabels?.custom)?'custom':'modern');
    const next=switchRiskPreset(c,fallback,{incidents,threats});
    delete next.presetProfiles[name];
    if(next.presetLabels)delete next.presetLabels[name];
    // The preset is gone from the selector and never rolls again. Keep only
    // category policies required to interpret current/rewind history.
    const retained=c.categories.filter(x=>referenced.has(x.categoryId));
    next.retiredCategories=[...(c.retiredCategories??[]),...retained];
    next.characterExclusions=c.characterExclusions.filter(e=>!ids.has(e.categoryId)||referenced.has(e.categoryId));
    return normalizeControls(next);
}
export function riskOdds(controls,fluctuations,threats=[],communities=[]){
    const d=distribution(controls,fluctuations,threats,communities),total=d.rows.reduce((s,r)=>s+r.effective,0);
    return {master:controls.enabled?d.masterChance:0,rows:d.rows.map(r=>({categoryId:r.category.categoryId,weight:r.effective,share:total?r.effective/total:0}))};
}
