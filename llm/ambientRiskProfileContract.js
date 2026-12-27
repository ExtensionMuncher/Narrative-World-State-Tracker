// Pure bounded profile contract. Model text is data, never executable prose.
// The complete-fence rule matches NWST's strict rumor response contract.
import {CATEGORY_TYPES,SEVERITIES,THREAT_KINDS,THREAT_LIFECYCLES,THREAT_TEMPLATE_LIMIT,LIMITS,GENERATED_PROFILE_LIMITS,makeCategory,normalizeCategory,normalizeControls,narrativeFields,generatedEventNames,generatedEventName} from '../data/ambientRiskSchema.js';
const fail=reason=>{throw Object.assign(Error('Invalid ART profile: '+reason),{code:'NWST_ART_PROFILE_INVALID',reason});};
const ok=(condition,reason)=>{if(!condition)fail(reason);};
const own=(v,k)=>Object.hasOwn(v,k);
const bounded=(v,lo,hi)=>typeof v==='number'&&Number.isFinite(v)&&v>=lo&&v<=hi;
// Report locations and field names, never model values or raw responses.
const fieldName=k=>/^[A-Za-z_][A-Za-z0-9_-]{0,39}$/.test(k)?k:'<nonstandard key>';
function shape(v,required,optional=[],path='profile'){
    ok(v&&typeof v==='object'&&!Array.isArray(v)&&Object.getPrototypeOf(v)===Object.prototype,path+': expected object');
    const missing=required.filter(k=>!own(v,k)), unknown=Object.keys(v).filter(k=>!required.includes(k)&&!optional.includes(k));
    const details=[...(missing.length?['missing '+missing.join(', ')]:[]),...(unknown.length?['unknown '+unknown.slice(0,6).map(fieldName).join(', ')+(unknown.length>6?' (and more)':'')]:[])];
    ok(!details.length,path+': '+details.join('; '));
}
// JSON.parse accepts duplicate keys. Reject them before the closed-schema check.
function rejectDuplicateKeys(json){
    const stack=[];for(const m of json.matchAll(/"(?:[^"\\]|\\[\s\S])*"|[{}\[\]]/g)){
        const t=m[0];
        if(t==='{')stack.push(new Set());
        else if(t==='[')stack.push(null);
        else if(t==='}'||t===']')stack.pop();
        else if(stack.at(-1)&&/^\s*:/.test(json.slice(m.index+t.length))){
            const k=JSON.parse(t),set=stack.at(-1);ok(!set.has(k),'duplicate JSON key');set.add(k);
        }
    }
}

// Subsystem ownership guard: Severe Weather exclusively owns weather/climate incidents,
// including indirect duplicates (e.g., typhoon suspending freight, rainy-season flood damage).
const WEATHER_TERMS=/\b(?:typhoon|hurricane|cyclone|monsoon|blizzard|heatwave|heat wave|rainy[-\s]?season|rain[-\s]?season|torrential rain|heavy rain|thunderstorm|lightning|hailstorm|snowstorm|ice storm|freezing rain|weather[-\s]?(?:delay|closure|damage|outage)|storm surge|flood(?:ing|ed)?|drought|wildfire|tornado)\b/i;
export function isWeatherDrivenEventName(name){
    if(typeof name!=='string')return false;
    // Only remove established non-meteorological idioms, not other weather
    // terms anywhere in the same title (e.g. flood of fake invoices after a typhoon).
    const literal=name.replace(/\blightning[-\s]fast\b/gi,'')
        .replace(/\bflood(?:ing)? of (?:counterfeit|fraudulent|forged|fake|bogus|false|spam|unsolicited)\s+(?:insurance\s+)?(?:invoices?|claims?|documents?|messages?|emails?|applications?|transactions?|reports?|complaints?)\b/gi,'');
    return WEATHER_TERMS.test(literal);
}

export const PROFILE_LIMITS=Object.freeze({setting:6000,note:600,responseBytes:48000,categories:GENERATED_PROFILE_LIMITS.categories});
export function buildRiskProfileRequest(setting,note=''){
    ok(typeof setting==='string'&&typeof note==='string','invalid context');
    const context=setting.trim().slice(0,PROFILE_LIMITS.setting),userNote=note.trim().slice(0,PROFILE_LIMITS.note);
    ok(context.length>0,'Setting Context is empty');
    const types=Object.entries(CATEGORY_TYPES).map(([type,m])=>({type,scopes:m.scopes,attempt:m.attempt}));
    const system='Design a setting-specific Ambient Risk Tracker preset for the fictional world described by Setting Context and the user note. Make its event catalogue recognizably belong to that world: its factions, institutions, conflicts, culture, technology, environment, and independent everyday activity. Select approximately 10–15 relevant distinct mechanical category types from the supplied taxonomy (up to 15; do not pad with synonyms). Type is only the internal risk-engine family, not the event name shown to the player. For each category, give 6–10 distinct concrete event names in eventNames (an array of concise strings, up to 12). NEVER generate weather, climate, storm, typhoon, rain-season, or flood events (Severe Weather exclusively owns weather, including indirect duplicates like a typhoon suspending freight or rain-season water damage). Ordinary non-weather transport disruptions, equipment faults, and accidents remain eligible. Name actual risk possibilities specific to this setting, not generic category labels, repeated scenery, or variations of one description. Use relevant world-specific entities and circumstances where appropriate. Follow the user note for tone, category selection, proportional rarity, and severity, including rare extreme incidents when appropriate to the setting. Each optional scenarioHint should develop that particular category, not repeat the setting across categories; backgroundRole or backgroundRoles can provide relevant fictional roles. The preset is a catalogue of possible events, not a declaration of established events; the runtime independently selects targets and consequences using the user’s ART controls. Return one JSON object with masterChance (0..1) and categories. Each category requires type, eventNames, weight (0..1000, at least one positive across the profile), severityLimit (minor/moderate/severe/critical), severityWeights (four numeric keys minor/moderate/severe/critical in 0..1000, at least one positive at or below the severity limit), and scopes (nonempty unique subset of the type scopes). Optional success 0..1 for attempts only; non-attempts must be 1. Optional fluctuation keys enabled, chance (0..1), minDays/maxDays integers 2..14, minMultiplier .25..1, maxMultiplier 1..3. Optional templates (0–2 distinct kinds): kind cluster or recurringSource; lifecycleType selfLimiting for naturally ending activity or resolutionDependent for unresolved persistent source; durationDays 3..30 integer, multiplier 1.25..2, startChance 0..0.1. Optional scenarioHint and backgroundRole strings up to 180 characters; backgroundRoles up to 8 such strings. Runtime assigns IDs, applies configured permissions, and determines consequences. Wire-shape example only (do not copy this world or these names): {"masterChance":0.05,"categories":[{"type":"institutional","eventNames":["Orbital customs inquiry","Colonial charter dispute"],"weight":100,"severityLimit":"moderate","severityWeights":{"minor":80,"moderate":20,"severe":0,"critical":0},"scopes":["background","npc","organization"]}]} (example shows one category; return 10–15 where the setting supports it).';
    return [{role:'system',content:system+'\nAllowed taxonomy: '+JSON.stringify(types)},{role:'user',content:JSON.stringify({settingContext:context,note:userNote})}];
}
function readProfileJSON(raw){
    ok(typeof raw==='string'&&new TextEncoder().encode(raw).length<=PROFILE_LIMITS.responseBytes,'empty or oversized output');
    let json=raw.trim();const fence=json.match(/^\x60\x60\x60(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*\x60\x60\x60$/i);
    if(fence)json=fence[1].trim();
    let parsed;try{parsed=JSON.parse(json);}catch{fail('expected complete JSON');}
    rejectDuplicateKeys(json);
    return parsed;
}
export function parseRiskProfileResponse(raw){
    const parsed=readProfileJSON(raw);
    // Some models place these optional, setting-wide fields on the profile
    // rather than each category. They are data defaults, never mechanical
    // controls. An invalid optional description must not waste a valid reply.
    const descriptionKeys=['scenarioHint','backgroundRole','backgroundRoles'];
    shape(parsed,['masterChance','categories'],[...descriptionKeys,'eventNames'],'profile');
    const warnings=[];
    if(own(parsed,'eventNames')&&(!parsed.eventNames||typeof parsed.eventNames!=='object'||Array.isArray(parsed.eventNames)))warnings.push('profile.eventNames omitted (requires category-specific names)');
    const descriptions=(source,path)=>{
        const result={};
        for(const k of descriptionKeys)if(own(source,k)){
            try{Object.assign(result,narrativeFields({[k]:source[k]}));}
            catch{warnings.push(path+'.'+k+' omitted (invalid optional description)');}
        }
        return result;
    };
    const defaults=descriptions(parsed,'profile');
    ok(bounded(parsed.masterChance,0,1),'master chance');
    ok(Array.isArray(parsed.categories)&&parsed.categories.length>=3&&parsed.categories.length<=PROFILE_LIMITS.categories,'category count');
    const used=new Set();
    const categories=parsed.categories.map((c,i)=>{
        const path='categories['+i+']';
        // A label is legacy presentation data only. Type remains authoritative.
        shape(c,['type','weight','severityLimit','severityWeights','scopes'],['label','attempt','success','fluctuation','templates','threatTemplates','scenarioHint','backgroundRole','backgroundRoles','eventNames'],path);
        ok(typeof c.type==='string'&&own(CATEGORY_TYPES,c.type)&&!used.has(c.type),path+': unknown or duplicate category type');
        used.add(c.type);
        // attempt is read-only taxonomy metadata. Models sometimes echo it
        // from Allowed taxonomy. Never let this redundant field change the
        // engine's mechanical classification or waste an otherwise valid reply.
        if(own(c,'attempt')&&c.attempt!==CATEGORY_TYPES[c.type].attempt)warnings.push(path+'.attempt ignored (runtime category determines attempt)');
        let legacyLabel;
        if(own(c,'label'))try{legacyLabel=generatedEventName(c.label);}catch{warnings.push(path+'.label omitted (invalid optional title)');}
        ok(bounded(c.weight,0,1000),path+'.weight: numeric range');
        const limit=SEVERITIES.indexOf(c.severityLimit);
        ok(limit>=0,path+'.severityLimit: unknown severity');
        // Missing eligible weights are ambiguous and must fail. Levels above
        // the ceiling cannot be drawn; an omitted ineligible weight is zero.
        const eligible=SEVERITIES.slice(0,limit+1),ineligible=SEVERITIES.slice(limit+1);
        shape(c.severityWeights,eligible,ineligible,path+'.severityWeights');
        ok(Object.values(c.severityWeights).every(x=>bounded(x,0,1000)),path+'.severityWeights: numeric range');
        const severityWeights=Object.fromEntries(SEVERITIES.map(k=>[k,own(c.severityWeights,k)?c.severityWeights[k]:0]));
        // Equivalent name of the same template array in native ART schema.
        // Never merge simultaneous aliases or accept native template IDs,
        // enabled flags, outcome permissions, or arbitrary extra fields.
        ok(!(own(c,'templates')&&own(c,'threatTemplates')),path+': conflicting templates and threatTemplates fields');
        const templates=own(c,'templates')?c.templates:own(c,'threatTemplates')?c.threatTemplates:[];
        ok(Array.isArray(templates)&&templates.length<=THREAT_TEMPLATE_LIMIT,path+'.templates: template count');
        const kinds=new Set();
        const threatTemplates=templates.map((t,j)=>{
            shape(t,['kind','durationDays','multiplier','startChance'],['lifecycleType'],path+'.templates['+j+']');
            ok(THREAT_KINDS.includes(t.kind)&&!kinds.has(t.kind),path+'.templates['+j+'].kind: unknown or duplicate template kind');kinds.add(t.kind);
            const reviewed=THREAT_LIFECYCLES.includes(t.lifecycleType);
            // Unknown lifecycle classification is the sole permitted semantic default.
            // Nothing from the raw value is retained or displayed.
            return {templateId:'preview_t_'+i+'_'+j,kind:t.kind,lifecycleType:reviewed?t.lifecycleType:'selfLimiting',needsReview:!reviewed,enabled:false,durationDays:t.durationDays,multiplier:t.multiplier,startChance:t.startChance};
        });
        if(own(c,'fluctuation'))shape(c.fluctuation,['enabled','chance','minDays','maxDays','minMultiplier','maxMultiplier'],[],path+'.fluctuation');
        let eventNames;
        // A root map keyed by known category type is unambiguous. A flat
        // profile-level list cannot safely be attributed to every category.
        const sharedNames=parsed.eventNames&&typeof parsed.eventNames==='object'&&!Array.isArray(parsed.eventNames)&&own(parsed.eventNames,c.type)?parsed.eventNames[c.type]:undefined;
        const offered=own(c,'eventNames')?c.eventNames:sharedNames;
        const list=Array.isArray(offered)?offered:typeof offered==='string'?[offered]:[];
        const unique=new Map();
        for(const value of list.slice(0,32))try{const name=generatedEventName(value);unique.set(name.toLowerCase(),name);}catch{warnings.push(path+'.eventNames: invalid optional title omitted');}
        if(!unique.size&&legacyLabel&&legacyLabel.toLowerCase()!==CATEGORY_TYPES[c.type].label.toLowerCase())unique.set(legacyLabel.toLowerCase(),legacyLabel);
        if(unique.size>GENERATED_PROFILE_LIMITS.initialEventNames)warnings.push(path+'.eventNames: kept first '+GENERATED_PROFILE_LIMITS.initialEventNames+' titles (initial preset capacity)');
        if(unique.size)eventNames=generatedEventNames([...unique.values()].slice(0,GENERATED_PROFILE_LIMITS.initialEventNames));
        try{return makeCategory('preview_c_'+i,c.type,{...(eventNames?.length?{eventNames}:{}),...Object.fromEntries(Object.entries(defaults).filter(([k])=>!own(c,k)&&(!(k==='backgroundRole'||k==='backgroundRoles')||!own(c,'backgroundRole')&&!own(c,'backgroundRoles')))),...descriptions(c,path),weight:c.weight,severityLimit:c.severityLimit,severityWeights,scopes:c.scopes,...(own(c,'success')?{success:c.success}:{}),...(own(c,'fluctuation')?{fluctuation:c.fluctuation}:{}),...(threatTemplates.length?{threatTemplates}:{})});}
        catch(error){fail(path+': '+(error?.code==='NWST_ART_INVALID'?error.message.replace(/^ART: /,''):'category or template values outside permitted schema'));}
    });
    ok(categories.some(c=>c.weight>0),'all weights zero');
    return {masterChance:parsed.masterChance,categories,...(warnings.length?{warnings}: {})};
}
// Local replay accepts either the returned JSON/fence or the single response
// copied from the ART console, including the trailing validation line.
export function extractRecoveredRiskResponse(raw){
    ok(typeof raw==='string'&&raw.length<=PROFILE_LIMITS.responseBytes*2,'empty or oversized pasted response');
    const text=raw.trim(),marker='[NWST ART profile] Model response:';
    if(!text.includes(marker))return text;
    ok(text.indexOf(marker)===text.lastIndexOf(marker),'paste only one model response');
    let response=text.slice(text.indexOf(marker)+marker.length).trim();
    if(response.startsWith('```')){
        const m=response.match(/^(```(?:json)?[ \t]*\r?\n[\s\S]*?\r?\n[ \t]*```)(?:[ \t]*\r?\n([\s\S]*))?$/i);
        ok(!!m,'expected one complete fenced model response');
        if(m[2])ok(m[2].trim().split(/\r?\n/).every(line=>!line.trim()||/\[NWST ART profile\] (?:Rejected|Accepted|stale|cancelled|provider-error|invalid-input|error):/.test(line)),'paste only the model response');
        return m[1].trim();
    }
    return response.split(/\r?\n[^\r\n]*?\[NWST ART profile\] (?:Rejected|Accepted|stale|cancelled|provider-error|invalid-input|error):/)[0].trim();
}
// Accept usable titled categories from a single paid response. A repeated
// shared description is context, not an event name. Never invent names or
// retry a provider when the model omitted a genuine setting-specific pool.
export function prepareGeneratedRiskProfile(profile){
    const key=v=>String(v??'').trim().replace(/\s+/g,' ').toLocaleLowerCase();
    const generic=new Set(Object.entries(CATEGORY_TYPES).flatMap(([type,m])=>[key(type),key(m.label)]));
    const shared=new Map(),titleCounts=new Map();
    for(const c of profile.categories){const cue=key(c.scenarioHint);if(cue)shared.set(cue,(shared.get(cue)??0)+1);for(const name of new Set((c.eventNames??[]).map(key)))titleCounts.set(name,(titleCounts.get(name)??0)+1);}
    const seen=new Set(),warnings=[...(profile.warnings??[])],categories=[];
    for(const c of profile.categories){
        const weatherFree=(c.eventNames??[]).filter(name=>!isWeatherDrivenEventName(name));
        if(weatherFree.length!==(c.eventNames??[]).length)warnings.push(c.type+': weather-owned event names omitted');
        const names=weatherFree.filter(name=>{
            const k=key(name);if(!k||generic.has(k)||seen.has(k)||(titleCounts.get(k)??0)>1||(shared.get(k)??0)>1)return false;
            seen.add(k);return true;
        });
        if(!names.length){warnings.push(c.type+': no distinct event names; category omitted');continue;}
        if(names.length!==weatherFree.length)warnings.push(c.type+': duplicate or generic event names omitted');
        categories.push(normalizeCategory({...c,eventNames:names}));
    }
    ok(categories.some(c=>c.weight>0),'response did not include usable setting-specific event names; inspect F12 output');
    return {masterChance:profile.masterChance,categories,...(warnings.length?{warnings}:{})};
}
// Apply into an editable draft. Never write or roll. Type-matched protected
// rows (including orphan exclusion IDs and pending incident references) cannot
// be bypassed by a new generated category of the same type.
export function stageGeneratedRiskProfile(profile,controls,mode,{incidents=[],idFactory=()=>globalThis.crypto.randomUUID()}={}){
    ok(['merge','replace'].includes(mode),'choose merge or replace');
    const old=normalizeControls(controls);
    const protectedIds=new Set([...old.characterExclusions.map(x=>x.categoryId),...incidents.filter(r=>r.status==='pendingApproval').map(r=>r.categoryId)]);
    const protectedRow=c=>c.excluded||!c.enabled||c.weight===0||protectedIds.has(c.categoryId);
    const result=mode==='merge'?[...old.categories]:old.categories.filter(protectedRow);
    const reserved=new Set([...old.categories.map(c=>c.categoryId),...old.characterExclusions.map(x=>x.categoryId),...incidents.map(r=>r.categoryId)]);
    const tids=new Set(old.categories.flatMap(c=>(c.threatTemplates??[]).map(t=>t.templateId)));
    function fresh(prefix,set){const id=prefix+String(idFactory()).replaceAll('-','');ok(!set.has(id),'local ID collision');set.add(id);return id;}
    ok(Array.isArray(profile?.categories)&&profile.categories.length>=3&&profile.categories.length<=PROFILE_LIMITS.categories&&bounded(profile.masterChance,0,1),'invalid preview');
    for(const proposed of profile.categories){
        const c=normalizeCategory(proposed),matches=old.categories.filter(x=>x.type===c.type);
        // Existing types are not duplicated by merge. Replace preserves all
        // protected siblings, rather than creating an unprotected alternative.
        if(matches.some(protectedRow))continue;
        if(mode==='merge'&&matches.length){
            const existing=matches[0],templates=existing.threatTemplates??[];
            const additions=(c.threatTemplates??[]).filter(t=>!templates.some(x=>x.kind===t.kind)).map(t=>({...t,templateId:fresh('pt_',tids)}));
            if(additions.length||c.scenarioHint||c.backgroundRole||c.backgroundRoles){const i=result.findIndex(x=>x.categoryId===existing.categoryId);result[i]=normalizeCategory({...existing,...Object.fromEntries(["scenarioHint","backgroundRole","backgroundRoles"].filter(k=>own(c,k)).map(k=>[k,c[k]])),threatTemplates:[...templates,...additions]});}
            continue;
        }
        const existing=matches[0],categoryId=existing?.categoryId??fresh('gen_',reserved);
        const templates=(c.threatTemplates??[]).map(t=>({...t,templateId:existing?.threatTemplates?.find(x=>x.kind===t.kind)?.templateId??fresh('pt_',tids)}));
        const {threatTemplates:unused,...rest}=c;
        // Neither a model nor preview can elevate previously configured harm
        // permissions on a matched row. New rows only get safe defaults.
        const allowed=makeCategory(categoryId,c.type).outcomes;
        const outcomes=existing?allowed.filter(k=>existing.outcomes.includes(k)):allowed;
        const scopes=existing?c.scopes.filter(k=>existing.scopes.includes(k)):c.scopes;
        const severityLimit=existing?SEVERITIES[Math.min(SEVERITIES.indexOf(c.severityLimit),SEVERITIES.indexOf(existing.severityLimit))]:c.severityLimit;
        if(existing&&(!outcomes.length||!scopes.length||!SEVERITIES.slice(0,SEVERITIES.indexOf(severityLimit)+1).some(k=>c.severityWeights[k]>0))){result.push(existing);continue;}
        const category=normalizeCategory({...rest,categoryId,enabled:true,excluded:false,outcomes,scopes,severityLimit,...(existing?{domain:existing.domain,success:Math.min(c.success,existing.success)}:{}),...(templates.length?{threatTemplates:templates}:{})});
        result.push(category);
    }
    if(result.length>LIMITS.categories)fail('category capacity; remove unused categories first');
    return normalizeControls({...old,masterChance:mode==='replace'?profile.masterChance:old.masterChance,categories:result});
}

// Additive generation never lets the model modify preset mechanics, IDs or existing titles.
export const isExtremeRiskCategory=c=>c.categoryId.startsWith('extreme_');
function expansionTargets(categories,count,extreme){
    const normalized=categories.map(normalizeCategory),byType=new Map();
    if(extreme){
        // One rare group per existing mechanical family; existing rare groups take precedence.
        for(const c of normalized)if(!byType.has(c.type)||isExtremeRiskCategory(c))byType.set(c.type,c);
    }
    const candidates=extreme?[...byType.values()].sort((a,b)=>Number(isExtremeRiskCategory(b))-Number(isExtremeRiskCategory(a))):normalized.filter(c=>!isExtremeRiskCategory(c));
    let free=LIMITS.categories-normalized.length;
    return candidates.filter(c=>!extreme||isExtremeRiskCategory(c)||free-->0).map(c=>{
        const names=extreme&&!isExtremeRiskCategory(c)?[]:c.eventNames??[];
        return {categoryId:c.categoryId,type:c.type,severityLimit:extreme?'critical':c.severityLimit,scopes:c.scopes,existingEventNames:names,
            maxAdditional:Math.min(count,GENERATED_PROFILE_LIMITS.eventNames-names.length)};
    }).filter(c=>c.maxAdditional>0);
}
export function buildRiskExpansionRequest(setting,note,categories,count,extreme=false){
    ok(typeof setting==='string'&&typeof note==='string','invalid context');
    ok(setting.trim().length>0,'Setting Context is empty');
    ok(Number.isInteger(count)&&count>=1&&count<=8,'invalid expansion size');
    const targets=expansionTargets(categories,count,extreme);
    ok(targets.length>0,'no available event slots');
    const system='Expand the selected fictional-world Ambient Risk Tracker catalogue with new, concise, distinct setting-specific event names. Use the supplied Setting Context, note, category types, existing titles, and each category’s current severity limit. '+(extreme?'Extreme events only: propose rare, severe or critical story incidents fitting the setting and category, including crimes such as serial homicide, homicide, arson, abduction, aggravated assault, armed robbery, serious extortion, major sabotage, large-scale fraud, high-level corruption, violent faction conflicts, and other rare consequential incidents where setting-appropriate. Treat the list as examples, not a fixed checklist. Omit routine setbacks and categories that do not support relevant extreme events.':'Add variety across independently occurring everyday, institutional, interpersonal and serious fictional incidents appropriate to those category settings; omit incidents that require an extreme-only pool.')+' Do not duplicate existing titles, simply reword them, or add weather incidents (Severe Weather owns those). Do not change probability, severity, permissions, targets, categories, or existing content. Return only one JSON object {"mode":"'+(extreme?'extreme':'more')+'","additions":[{"categoryId":"exact supplied ID","eventNames":["new distinct title"]}]} using only supplied IDs and no more than maxAdditional titles per category. Return fewer if needed rather than duplicates. Titles describe possible story events, not confirmed outcomes.';
    return [{role:'system',content:system},{role:'user',content:JSON.stringify({settingContext:setting.trim().slice(0,PROFILE_LIMITS.setting),note:note.trim().slice(0,PROFILE_LIMITS.note),categories:targets,existingCatalogue:categories.flatMap(c=>(c.eventNames??[]))})}];
}
export function parseRiskExpansionResponse(raw,categories,count=GENERATED_PROFILE_LIMITS.eventNames,expectedExtreme=null){
    const parsed=readProfileJSON(raw);
    shape(parsed,['mode','additions'],[],'expansion');
    ok(['more','extreme'].includes(parsed.mode),'unknown expansion mode');
    const extreme=parsed.mode==='extreme';
    ok(expectedExtreme===null||extreme===expectedExtreme,'expansion mode mismatch');
    ok(Array.isArray(parsed.additions)&&parsed.additions.length>0&&parsed.additions.length<=LIMITS.categories,'expansion category count');
    const rows=new Map(expansionTargets(categories,count,extreme).map(c=>[c.categoryId,c]));
    const key=v=>v.trim().replace(/\s+/g,' ').toLocaleLowerCase();
    const allNames=new Set(categories.flatMap(c=>(c.eventNames??[]).map(key)));
    const generic=new Set(Object.entries(CATEGORY_TYPES).flatMap(([type,m])=>[key(type),key(m.label)]));
    const seen=new Set(),additions=[],warnings=[];
    // A rare group may need a new category slot; never pay to generate an unusable group.
    let free=LIMITS.categories-categories.length;
    for(const [i,r] of parsed.additions.entries()){
        const path='additions['+i+']';shape(r,['categoryId','eventNames'],[],path);
        ok(rows.has(r.categoryId)&&!seen.has(r.categoryId),path+': unknown or duplicate category ID');
        seen.add(r.categoryId);
        ok(Array.isArray(r.eventNames)&&r.eventNames.length<=GENERATED_PROFILE_LIMITS.eventNames,path+': invalid event list');
        const room=rows.get(r.categoryId).maxAdditional,eventNames=[];
        const isNew=extreme&&!r.categoryId.startsWith('extreme_');
        if(isNew&&free<=0){warnings.push(path+': no free rare category slots');continue;}
        for(const rawName of r.eventNames){
            let name;try{name=generatedEventName(rawName);}catch{warnings.push(path+': invalid event name omitted');continue;}
            if(isWeatherDrivenEventName(name)){warnings.push(path+': weather-owned event omitted');continue;}
            if(allNames.has(key(name))){warnings.push(path+': duplicate event omitted');continue;}
            if(generic.has(key(name))){warnings.push(path+': category-only event omitted');continue;}
            if(eventNames.length>=room){warnings.push(path+': remaining event capacity reached');break;}
            allNames.add(key(name));eventNames.push(name);
        }
        if(eventNames.length){additions.push({categoryId:r.categoryId,eventNames});if(isNew)free--;}
    }
    ok(additions.length>0,'no new distinct event names for selected preset'+(warnings.length?' ('+warnings.slice(0,4).join('; ')+')':''));
    return {mode:parsed.mode,additions,...(warnings.length?{warnings}:{})};
}
export function applyRiskExpansion(profile,controls,{incidents=[],threats=[]}={}){
    const old=normalizeControls(controls);
    ok(['more','extreme'].includes(profile.mode),'unknown expansion mode');
    const additions=new Map(profile.additions.map(r=>[r.categoryId,r.eventNames]));
    ok(additions.size===profile.additions.length&&[...additions.keys()].every(id=>old.categories.some(c=>c.categoryId===id)),'expansion preset changed');
    if(profile.mode==='more')return normalizeControls({...old,categories:old.categories.map(c=>additions.has(c.categoryId)?{...c,eventNames:[...(c.eventNames??[]),...additions.get(c.categoryId)]}:c)});
    // Preserve all existing weights and controls. New rare groups share a nominal 0.5%
    // budget of the configured category weights (not a hard daily probability).
    const active=c=>c.enabled&&!c.excluded&&c.weight>0;
    const ordinary=old.categories.filter(c=>active(c)&&!isExtremeRiskCategory(c)).reduce((n,c)=>n+c.weight,0);
    const existing=old.categories.filter(c=>active(c)&&isExtremeRiskCategory(c)).reduce((n,c)=>n+c.weight,0);
    const sources=old.categories.filter(c=>additions.has(c.categoryId)&&!isExtremeRiskCategory(c));
    ok(old.categories.length+sources.length<=LIMITS.categories,'rare category capacity');
    const budget=Math.max(0,ordinary*.005/.995-existing);
    const weight=sources.length?budget/sources.length:0;
    const used=new Set([...old.categories,...Object.values(old.presetProfiles??{}).flat(),...(old.retiredCategories??[])].map(c=>c.categoryId).concat(old.characterExclusions.map(e=>e.categoryId),incidents.map(r=>r.categoryId),threats.map(r=>r.categoryId)));
    const rows=old.categories.map(c=>additions.has(c.categoryId)&&isExtremeRiskCategory(c)?{...c,eventNames:[...(c.eventNames??[]),...additions.get(c.categoryId)]}:c);
    const exclusions=[...old.characterExclusions];
    for(const c of sources){
        let id='extreme_'+(old.activePreset??'custom')+'_'+c.type,n=1;
        while(used.has(id))id='extreme_'+(old.activePreset??'custom')+'_'+c.type+'_'+n++;used.add(id);
        for(const exclusion of old.characterExclusions)if(exclusion.categoryId===c.categoryId)exclusions.push({...exclusion,categoryId:id});
        rows.push(makeCategory(id,c.type,{eventNames:additions.get(c.categoryId),weight,enabled:c.enabled,excluded:c.excluded,domain:c.domain,scopes:c.scopes,success:c.success,outcomes:c.outcomes,severityLimit:'critical',severityWeights:{minor:0,moderate:0,severe:75,critical:25},fluctuation:{...c.fluctuation,enabled:false}}));
    }
    return normalizeControls({...old,categories:rows,characterExclusions:exclusions});
}
export function isRiskExpansionResponse(raw){return own(readProfileJSON(raw),'additions');}
