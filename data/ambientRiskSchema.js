import {hazardOwnedRiskRecord} from './hazardOwnership.js?v=1.4.6';
// CP1 pure contracts. No runtime, chat, provider or persistence dependencies.
import { CHARACTER_LIMITS, SUSCEPTIBILITY, nameKey } from './characterLibrarySchema.js?v=1.4.6';
import { occurrenceKey, idOrder, RNG_VERSION } from './ambientRiskRandom.js?v=1.4.6';
import { genrePool, presetEvent, isPresetName, matchesPreset, isGeneratedPreset, PRESET_TYPES, GENERATED_PRESET_LIMIT } from './ambientRiskPresets.js?v=1.4.6';
export const ART_VERSION = 1;
// Character Library keeps manual and scanner statuses per retained identity,
// including redirected owners. A merged profile may therefore legitimately
// project more than 64 distinct active domains. Bound the entire projection
// by the upstream retained-ID/status/domain capacities, not by a single owner.
const PROJECTED_TARGETED_LIMIT = CHARACTER_LIMITS.durableIds * CHARACTER_LIMITS.statuses * CHARACTER_LIMITS.domains * 2;
export const LIMITS = Object.freeze({categories:30, completed:100, pending:20, active:500, suppressions:100000, characters:500, communities:2000});
export const SCOPES = Object.freeze(['background','npc','pc','organization']);
export const SEVERITIES = Object.freeze(['minor','moderate','severe','critical']);
export const THREAT_KINDS=Object.freeze(['cluster','recurringSource']);
export const THREAT_LIFECYCLES=Object.freeze(['selfLimiting','resolutionDependent']);
export const THREAT_TEMPLATE_LIMIT=2;
export const THREAT_LIMITS=Object.freeze({active:3,dormant:30,terminal:100,decisions:100000,links:100});
export const THREAT_STATUSES=Object.freeze(["active","dormant","resolved","expired","removed"]);
export const OUTCOMES = Object.freeze(['none','unresolved','consequence','recoverableInjury','permanentInjury','death']);
// Closed category semantics; identifiers may be custom but arbitrary prose is
// never interpreted as a category. Preset generation/UI are future checkpoints.
const types = {
    theft:['Theft','property',true,['background','npc','pc'],false],
    propertyDamage:['Property damage','property',false,SCOPES,false],
    accident:['Accident','physical',false,['background','npc','pc'],true],
    illness:['Illness','health',false,['background','npc','pc'],true],
    transport:['Transport disruption','logistics',false,SCOPES,false],
    financial:['Financial setback','financial',false,SCOPES,false],
    infrastructure:['Infrastructure failure','logistics',false,SCOPES,false],
    social:['Social setback','social',false,SCOPES,false],
    work:['Work or academic setback','social',false,['background','npc','pc'],false],
    institutional:['Institutional scrutiny','institutional',false,['background','npc','pc','organization'],false],
    betrayal:['Betrayal','social',true,['background','npc','pc','organization'],false],
    hostileEncounter:['Hostile encounter','physical',true,['background','npc','pc'],true],
    environmental:['Environmental hazard','physical',false,['background','npc','pc'],true],
    supernatural:['Supernatural disturbance','supernatural',true,['background','npc','pc'],true],
    equipment:['Equipment failure','logistics',false,SCOPES,false],
};
export const CATEGORY_TYPES = Object.freeze(Object.fromEntries(Object.entries(types).map(([key,[label,domain,attempt,scopes,injury]]) =>
    [key,Object.freeze({label,domain,attempt,scopes:Object.freeze([...scopes]),injury})])));
// Generated presets use distinct mechanical types, and share the storage/title limit.
export const GENERATED_PROFILE_LIMITS=Object.freeze({categories:Math.min(LIMITS.categories,Object.keys(CATEGORY_TYPES).length),eventNames:32,initialEventNames:12});
const bad = msg => { throw Object.assign(new Error('ART: '+msg),{code:'NWST_ART_INVALID'}); };
const capacity = msg => { throw Object.assign(new Error('ART: '+msg),{code:'NWST_ART_CAPACITY'}); };
export {capacity};
const own = (o,k) => Object.hasOwn(o,k);
const forbidden = ['__proto__','prototype','constructor'];
function record(v,keys) {
    if (!v || typeof v!=='object' || Array.isArray(v) || ![Object.prototype,null].includes(Object.getPrototypeOf(v))) bad('invalid record');
    for (const k of Reflect.ownKeys(v)) {
        if (typeof k!=='string'||forbidden.includes(k)||!keys.includes(k)||!Object.getOwnPropertyDescriptor(v,k)?.enumerable||!own(Object.getOwnPropertyDescriptor(v,k),'value')) bad('unknown or unsafe field');
    }
    for (const k of keys) if (!own(v,k)) bad('missing '+k);
    return v;
}
const bool = v => typeof v==='boolean'?v:bad('expected boolean');
const nullableBool = v => v===null?v:bool(v);
const number = (v,min,max) => typeof v==='number'&&Number.isFinite(v)&&v>=min&&v<=max?v:bad('numeric range');
const integer = (v,min,max) => Number.isSafeInteger(v)?number(v,min,max):bad('expected integer');
export const dayNumber = v => integer(v,0,Number.MAX_SAFE_INTEGER-100000);
const choice = (v,options) => options.includes(v)?v:bad('unknown option');
const id = v => typeof v==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,199}$/.test(v)&&!forbidden.includes(v)?v:bad('invalid ID');
const seedValue = v => typeof v==='string'&&/^[a-f0-9]{32}$/.test(v)?v:bad('invalid seed');
const domain = v => typeof v==='string'&&v.length>0&&v.length<=100&&v===nameKey(v)&&!forbidden.includes(v)&&!/[\u0000-\u001f\u007f]/u.test(v)?v:bad('invalid resistance domain');
const array = (v,max,fn,key=null) => {
    if (!Array.isArray(v)||v.length>max||Object.keys(v).length!==v.length) bad('invalid array or capacity');
    const out = [];
    for(let i=0;i<v.length;i++){const d=Object.getOwnPropertyDescriptor(v,String(i));if(!d||!own(d,'value')||!d.enumerable)bad('invalid array item');out.push(fn(d.value));}
    if(Reflect.ownKeys(v).length!==v.length+1)bad('unexpected array field');
    if (key && new Set(out.map(key)).size!==out.length) bad('duplicate identifier');
    return out;
};
const ordered = (rows,key) => rows.sort((a,b)=>idOrder(key(a),key(b)));
const weights = (v,keys) => {
    record(v,keys); return Object.fromEntries(keys.map(k=>[k,number(v[k],0,1000000)]));
};
const occurrence = (v,seed) => {
    if(typeof v!=='string'||!v.startsWith('art1_'+seed+'_')||!/^art1_[a-f0-9]{32}_(0|[1-9][0-9]*)_0$/.test(v)) bad('invalid occurrence key');
    dayNumber(Number(v.split('_')[2])); return v;
};
export function makeCategory(categoryId,type,overrides={}) {
    const meta=CATEGORY_TYPES[type];
    if(!meta||!own(CATEGORY_TYPES,type)) bad('unknown category type');
    return normalizeCategory({categoryId,type,enabled:true,excluded:false,weight:100,domain:meta.domain,
        scopes:[...meta.scopes],success:meta.attempt ? .8 : 1,severityLimit:'severe',
        severityWeights:{minor:80,moderate:17,severe:3,critical:0},
        outcomes:meta.injury?['recoverableInjury']:['consequence'],
        fluctuation:{enabled:true,chance:.02,minDays:2,maxDays:14,minMultiplier:.25,maxMultiplier:3},...overrides});
}
// Bounded template configuration. Each runtime threat retains a template snapshot.
export function normalizeThreatTemplate(v) {
    const optional=['lifecycleType','needsReview'].filter(k=>v&&typeof v==='object'&&own(v,k));
    record(v,['templateId','kind','enabled','durationDays','multiplier','startChance',...optional]);
    const kind=choice(v.kind,THREAT_KINDS),classified=THREAT_LIFECYCLES.includes(v.lifecycleType);
    // Missing/invalid lifecycle only: conservative migration, visible review
    // required, no active template until explicitly confirmed.
    const lifecycleType=classified?v.lifecycleType:'selfLimiting';
    const reviewProvided=own(v,'needsReview')?bool(v.needsReview):false,enabledProvided=bool(v.enabled);
    const needsReview=classified?reviewProvided:true,enabled=classified?enabledProvided:false;
    if(needsReview&&(lifecycleType!=='selfLimiting'||enabled))bad('unreviewed template must be inactive and self-limiting');
    return {templateId:id(v.templateId),kind,lifecycleType,needsReview,enabled,durationDays:integer(v.durationDays,3,30),multiplier:number(v.multiplier,1.25,2),startChance:number(v.startChance,0,.1)};
}
export function narrativeText(v){if(typeof v!=='string'||!v.trim()||v.length>180||/[\p{Cc}\p{Cf}<>]/u.test(v))bad('invalid narrative text');return v.trim();}
// Event titles supplied by a model are optional framing, not confirmed
// outcomes or target identities. No category/permission authority is attached.
export function generatedEventName(v){if(typeof v!=='string'||!v.trim()||v.trim().length>100||/[{}<>\p{Cc}\p{Cf}]/u.test(v))bad('invalid generated event title');return v.trim();}
export function generatedEventNames(v){return array(v,GENERATED_PROFILE_LIMITS.eventNames,generatedEventName,x=>x.toLocaleLowerCase());}
export function narrativeFields(v){return {...(own(v,'scenarioHint')?{scenarioHint:narrativeText(v.scenarioHint)}:{}),...(own(v,'backgroundRole')?{backgroundRole:narrativeText(v.backgroundRole)}:{}),...(own(v,'backgroundRoles')?{backgroundRoles:array(v.backgroundRoles,8,narrativeText,x=>x)}:{})};}
export function normalizeCategory(v) {
    const hasTemplates=v&&typeof v==='object'&&own(v,'threatTemplates');
    record(v,['categoryId','type','enabled','excluded','weight','domain','scopes','success','severityLimit','severityWeights','outcomes','fluctuation',...(hasTemplates?['threatTemplates']:[]),...['scenarioHint','backgroundRole','backgroundRoles','presetGenre','eventNames','displayLabel'].filter(k=>own(v,k))]);
    const type=choice(v.type,Object.keys(CATEGORY_TYPES)), m=CATEGORY_TYPES[type];
    if(own(v,'presetGenre')&&!genrePool(v.presetGenre,type).length)bad('invalid preset genre for category');
    const scopes=array(v.scopes,4,x=>choice(x,m.scopes),x=>x);
    const outcomes=array(v.outcomes,4,x=>choice(x,m.injury?['consequence','recoverableInjury','permanentInjury','death']:['consequence']),x=>x);
    const severityLimit=choice(v.severityLimit,SEVERITIES), severityWeights=weights(v.severityWeights,SEVERITIES);
    if(!scopes.length||!outcomes.length||!SEVERITIES.slice(0,SEVERITIES.indexOf(severityLimit)+1).some(k=>severityWeights[k]>0)) bad('empty category distribution');
    const f=record(v.fluctuation,['enabled','chance','minDays','maxDays','minMultiplier','maxMultiplier']);
    const minDays=integer(f.minDays,2,14),maxDays=integer(f.maxDays,minDays,14);
    const minMultiplier=number(f.minMultiplier,.25,1),maxMultiplier=number(f.maxMultiplier,1,3);
    const templates=hasTemplates?array(v.threatTemplates,THREAT_TEMPLATE_LIMIT,normalizeThreatTemplate,x=>x.templateId):null;
    if(templates&&new Set(templates.map(t=>t.kind)).size!==templates.length)bad('duplicate threat template kind');
    return {...narrativeFields(v),...(own(v,'presetGenre')?{presetGenre:v.presetGenre}:{}),...(own(v,'eventNames')?{eventNames:generatedEventNames(v.eventNames)}:{}),categoryId:id(v.categoryId),type,enabled:bool(v.enabled),excluded:bool(v.excluded),weight:number(v.weight,0,1000000),domain:domain(v.domain),scopes:SCOPES.filter(s=>scopes.includes(s)),success:number(v.success,m.attempt?0:1,1),severityLimit,severityWeights,outcomes:OUTCOMES.filter(o=>outcomes.includes(o)),fluctuation:{enabled:bool(f.enabled),chance:number(f.chance,0,1),minDays,maxDays,minMultiplier,maxMultiplier},...(templates?{threatTemplates:ordered(templates,t=>t.templateId)}:{})};
}
export function createControls(seed, overrides={}) {
    return normalizeControls({schemaVersion:1,rngVersion:RNG_VERSION,seed,revision:0,enabled:false,masterChance:.05,
        scopeWeights:{background:60,npc:20,pc:10,organization:10},categories:[],
        allowPermanentInjury:false,allowDeath:false,pcOffscreen:false,recentDays:7,recentMultiplier:.5,
        characterExclusions:[],suppressed:[],skipCap:2,...overrides});
}
export function normalizeControls(v) {
    // CP1 controls omitted skipCap. Inspect the original descriptor before migration.
    if(v&&typeof v==='object'&&!own(v,'skipCap')){record(v,['schemaVersion','rngVersion','seed','revision','enabled','masterChance','scopeWeights','categories','allowPermanentInjury','allowDeath','pcOffscreen','recentDays','recentMultiplier','characterExclusions','suppressed']);v={...v,skipCap:2};}
    record(v,['schemaVersion','rngVersion','seed','revision','enabled','masterChance','scopeWeights','categories','allowPermanentInjury','allowDeath','pcOffscreen','recentDays','recentMultiplier','characterExclusions','suppressed','skipCap',...['allowBackgroundDeath','allowBackgroundPermanentInjury','threatDecisions','llmNarrationEnabled','activePreset','presetProfiles','presetLabels','retiredCategories','rumorOverrides'].filter(k=>v&&own(v,k))]);
    if(v.schemaVersion!==ART_VERSION||v.rngVersion!==RNG_VERSION)bad('unsupported version');
    const seed=seedValue(v.seed);
    const categories=ordered(array(v.categories,LIMITS.categories,normalizeCategory,x=>x.categoryId),x=>x.categoryId);
    let profiles={};
    if(own(v,'activePreset')||own(v,'presetProfiles')){
        if(!isPresetName(v.activePreset)||!v.presetProfiles||typeof v.presetProfiles!=='object'||Array.isArray(v.presetProfiles)||!matchesPreset(v.activePreset,categories))bad('invalid active ART preset');
        const names=Object.keys(v.presetProfiles);
        record(v.presetProfiles,names);
        if(names.length>4+GENERATED_PRESET_LIMIT||[v.activePreset,...names].filter(isGeneratedPreset).length>GENERATED_PRESET_LIMIT||names.some(k=>!isPresetName(k)||k===v.activePreset))bad('invalid inactive ART presets');
        profiles=Object.fromEntries(names.sort().map(name=>{
            const rows=ordered(array(v.presetProfiles[name],LIMITS.categories,normalizeCategory,c=>c.categoryId),c=>c.categoryId);
            if(!matchesPreset(name,rows))bad('invalid inactive ART preset membership');
            return [name,rows];
        }));
    }
    let labels={};
    if(own(v,'presetLabels')){
        const keys=Object.keys(v.presetLabels??{});
        record(v.presetLabels,keys);
        const available=new Set([...Object.keys(PRESET_TYPES),v.activePreset,...Object.keys(profiles)]);
        if(keys.some(k=>!available.has(k)||!isPresetName(k)))bad('invalid ART preset label owner');
        labels=Object.fromEntries(keys.sort().map(k=>{
            const value=v.presetLabels[k];
            if(typeof value!=='string'||!value.trim()||value!==value.trim()||value.length>80||/[\u0000-\u001f\u007f]/u.test(value))bad('invalid ART preset name');
            return [k,value];
        }));
    }
    const retired=own(v,'retiredCategories')?ordered(array(v.retiredCategories,1200,normalizeCategory,c=>c.categoryId),c=>c.categoryId):[];
    const all=[...categories,...Object.values(profiles).flat(),...retired];
    if(new Set(all.map(c=>c.categoryId)).size!==all.length)bad('duplicate category ID across ART presets');
    const templateIds=all.flatMap(c=>(c.threatTemplates??[]).map(t=>t.templateId));
    if(new Set(templateIds).size!==templateIds.length)bad('duplicate threat template ID');
    return {...(own(v,'activePreset')?{activePreset:v.activePreset,presetProfiles:profiles}:{}),...(own(v,'retiredCategories')?{retiredCategories:retired}:{}),...(own(v,'presetLabels')?{presetLabels:labels}:{}),schemaVersion:1,rngVersion:1,seed,revision:integer(v.revision,0,Number.MAX_SAFE_INTEGER),enabled:bool(v.enabled),masterChance:number(v.masterChance,0,1),scopeWeights:weights(v.scopeWeights,SCOPES),
        categories,
        ...(own(v,"llmNarrationEnabled")?{llmNarrationEnabled:bool(v.llmNarrationEnabled)}:{}),allowBackgroundDeath:own(v,"allowBackgroundDeath")?bool(v.allowBackgroundDeath):true,allowBackgroundPermanentInjury:own(v,"allowBackgroundPermanentInjury")?bool(v.allowBackgroundPermanentInjury):true,allowPermanentInjury:bool(v.allowPermanentInjury),allowDeath:bool(v.allowDeath),pcOffscreen:bool(v.pcOffscreen),recentDays:integer(v.recentDays,0,30),recentMultiplier:number(v.recentMultiplier,0,1),
        characterExclusions:ordered(array(v.characterExclusions,15000,x=>{record(x,['characterId','categoryId']);return {characterId:id(x.characterId),categoryId:id(x.categoryId)}},x=>JSON.stringify([x.characterId,x.categoryId])),x=>JSON.stringify([x.characterId,x.categoryId])),
        ...(own(v,"rumorOverrides")?{rumorOverrides:array(v.rumorOverrides,LIMITS.suppressions,x=>occurrence(x,seed),x=>x).sort(idOrder)}:{}),suppressed:array(v.suppressed,LIMITS.suppressions,x=>occurrence(x,seed),x=>x).sort(idOrder),skipCap:integer(v.skipCap,0,10),...(own(v,"threatDecisions")?{threatDecisions:ordered(array(v.threatDecisions,THREAT_LIMITS.decisions,x=>{record(x,["id","action","day"]);return {id:threatId(x.id,seed),action:choice(x.action,["end","close","remove"]),day:dayNumber(x.day)}},x=>x.id),x=>x.id)}:{})};
}
export const threatId=(v,seed)=>{
    if(typeof v!=='string'||!/^pt1_[a-f0-9]{32}_(0|[1-9][0-9]*)_0$/.test(v)||!v.startsWith('pt1_'+seed+'_'))bad('invalid threat ID');
    dayNumber(Number(v.split('_')[2]));return v;
};
function normalizeThreat(v,seed,cursor){
    record(v,['id','originIncidentId','categoryId','type','template','organizationId','startDay','endDay','status','closedDay','linkedIncidentIds',...(own(v,'hazardOwnedOrigin')?['hazardOwnedOrigin']:[])]);
    if(own(v,'hazardOwnedOrigin')&&v.hazardOwnedOrigin!==true)bad('invalid hazard-owned threat origin marker');
    const identity=threatId(v.id,seed),origin=occurrence(v.originIncidentId,seed),template=normalizeThreatTemplate(v.template);
    const startDay=dayNumber(v.startDay),endDay=dayNumber(v.endDay),status=choice(v.status,THREAT_STATUSES),closedDay=v.closedDay===null?null:dayNumber(v.closedDay);
    const originDay=Number(origin.split('_')[2]);
    if(identity!=='pt1_'+seed+'_'+originDay+'_0'||originDay>startDay||startDay>cursor||endDay-startDay!==template.durationDays||template.needsReview||!template.enabled)bad('invalid threat chronology or template snapshot');
    if(status==='active'?(closedDay!==null||endDay<=cursor):(closedDay===null||closedDay<startDay||closedDay>cursor))bad('invalid threat closure');
    if(status==='dormant'&&template.lifecycleType!=='resolutionDependent'||status==='expired'&&template.lifecycleType!=='selfLimiting'||['dormant','expired'].includes(status)&&closedDay>endDay)bad('invalid threat lifecycle');
    const type=choice(v.type,Object.keys(CATEGORY_TYPES)),organizationId=v.organizationId===null?null:id(v.organizationId);
    if(organizationId&&!CATEGORY_TYPES[type].scopes.includes('organization'))bad('invalid threat organization');
    const linkedIncidentIds=array(v.linkedIncidentIds,THREAT_LIMITS.links,x=>occurrence(x,seed),x=>x);
    if(!linkedIncidentIds.includes(origin)||linkedIncidentIds.some(x=>Number(x.split('_')[2])<originDay||Number(x.split('_')[2])>cursor))bad('invalid threat provenance');
    return {id:identity,originIncidentId:origin,categoryId:id(v.categoryId),type,template,organizationId,startDay,endDay,status,closedDay,linkedIncidentIds,...(v.hazardOwnedOrigin===true?{hazardOwnedOrigin:true}:{})};
}
export function createState(seed,day) {return normalizeState({schemaVersion:1,rngVersion:1,seed,cursor:day,fluctuations:[],incidents:[]});}
// Author-approved, world-observable evidence only. Never derive this from
// narrator-only scenario hints, target identities or mechanical outcomes.
export function normalizeRumorDisclosure(v, earliest, cursor) {
    record(v,['profileId','day','visibility','text']);
    const profileId=v.profileId;
    if(typeof profileId!=='string'||!profileId.trim()||profileId.length>200||/[\p{Cc}\p{Cf}]/u.test(profileId))bad('invalid rumor disclosure profile');
    const day=dayNumber(v.day);
    if(day<earliest||day>cursor)bad('invalid rumor disclosure chronology');
    const visibility=choice(v.visibility,['public','indirect']);
    if(typeof v.text!=='string'||!v.text.trim()||v.text.length>500||/[\p{Cc}\p{Cf}<>]/u.test(v.text))bad('invalid observable evidence');
    return {profileId,day,visibility,text:v.text.trim()};
}
function normalizeIncident(v,seed,cursor) {
    record(v,['id','occurrenceKey','elapsedDay','categoryId','type','severity','scope','targetId','outcomeClass','recoveryEndDay','status','deliveryState','conditionalSuccess','createdConfigRevision',...['approvedAtDay','recoveredAtDay','threatId','deliveryDay','dismissedAtDay','scenarioHint','backgroundRole','backgroundRoles','presetEvent','eventName','rumorDisclosure','settingProfileId','rumorAutomatic'].filter(k=>v&&typeof v==='object'&&own(v,k))]);
    const elapsedDay=dayNumber(v.elapsedDay), key=occurrenceKey(seed,elapsedDay);
    if(elapsedDay>cursor||v.id!==key||v.occurrenceKey!==key)bad('incident identity or chronology');
    const type=choice(v.type,Object.keys(CATEGORY_TYPES)), m=CATEGORY_TYPES[type], scope=choice(v.scope,m.scopes);
    if(own(v,'presetEvent')&&!presetEvent(v.presetEvent,type))bad('invalid preset event for incident');
    const targetId=v.targetId===null?null:id(v.targetId);
    if((scope==='npc'||scope==='organization')&&!targetId||scope==='background'&&targetId)bad('invalid target');
    const severity=choice(v.severity,SEVERITIES), outcomeClass=choice(v.outcomeClass,OUTCOMES), status=choice(v.status,['accepted','pendingApproval','discarded','removed']);
    const deliveryState=choice(v.deliveryState,['opportunity','offscreen']);
    const recoveryEndDay=v.recoveryEndDay===null?null:dayNumber(v.recoveryEndDay);
    if((deliveryState==='opportunity')!==(outcomeClass==='unresolved')||deliveryState==='opportunity'&&!['npc','pc'].includes(scope)||scope==='pc'&&deliveryState==='offscreen'&&!targetId)bad('invalid opportunity');
    if(['recoverableInjury','permanentInjury','death'].includes(outcomeClass)&&(!m.injury||scope==='organization'))bad('invalid harm');
    if(outcomeClass==='death'&&severity!=='critical'||outcomeClass==='permanentInjury'&&!['severe','critical'].includes(severity))bad('incompatible severity');
    if(outcomeClass==='none'&&!m.attempt||!m.attempt&&v.conditionalSuccess!==1)bad('invalid direct fact');
    const recoveryRange={minor:[1,3],moderate:[4,14],severe:[15,60],critical:[15,60]}[severity];
    if(outcomeClass==='recoverableInjury'?(recoveryEndDay===null||recoveryEndDay-elapsedDay<recoveryRange[0]||recoveryEndDay-elapsedDay>recoveryRange[1]):recoveryEndDay!==null)bad('invalid recovery');
    const irreversible=['permanentInjury','death'].includes(outcomeClass);
    const approved=own(v,'approvedAtDay')?dayNumber(v.approvedAtDay):null;
    const recovered=own(v,'recoveredAtDay')?dayNumber(v.recoveredAtDay):null;
    if(status==='pendingApproval'&&!irreversible||status==='accepted'&&irreversible&&scope!=='background'&&approved===null)bad('approval required');
    if(approved!==null&&(status!=='accepted'||!irreversible||approved<elapsedDay||approved>cursor))bad('invalid approval');
    if(recovered!==null&&(status!=='accepted'||outcomeClass!=='recoverableInjury'||recovered<elapsedDay||recovered>cursor||recovered>=recoveryEndDay))bad('invalid recovery closure');
    const deliveryDay=own(v,'deliveryDay')?dayNumber(v.deliveryDay):null;
    const dismissed=own(v,'dismissedAtDay')?dayNumber(v.dismissedAtDay):null;
    if(deliveryDay!==null&&(deliveryState!=='offscreen'||deliveryDay<elapsedDay||deliveryDay>cursor))bad('invalid offscreen delivery day');
    if(dismissed!==null&&(status!=='accepted'||deliveryState!=='opportunity'||dismissed!==elapsedDay))bad('invalid forecast dismissal');
    const profile=own(v,'settingProfileId')?v.settingProfileId:null;
    if(profile!==null&&(typeof profile!=='string'||!profile.trim()||profile.length>200||/[\p{Cc}\p{Cf}]/u.test(profile)))bad('invalid incident setting profile');
    const disclosure=own(v,'rumorDisclosure')?normalizeRumorDisclosure(v.rumorDisclosure,Math.max(elapsedDay,approved??elapsedDay,deliveryDay??elapsedDay),cursor):null;
    if(disclosure&&(status!=='accepted'||deliveryState!=='offscreen'||disclosure.profileId!==profile))bad('ineligible rumor disclosure');
    return {...(own(v,"rumorAutomatic")?{rumorAutomatic:bool(v.rumorAutomatic)}:{}),...(profile!==null?{settingProfileId:profile}:{}),...(disclosure?{rumorDisclosure:disclosure}:{}),...narrativeFields(v),...(own(v,'presetEvent')?{presetEvent:v.presetEvent}:{}),...(own(v,'eventName')?{eventName:generatedEventName(v.eventName)}:{}),id:key,occurrenceKey:key,elapsedDay,categoryId:id(v.categoryId),type,severity,scope,targetId,outcomeClass,recoveryEndDay,status,deliveryState,conditionalSuccess:number(v.conditionalSuccess,0,1),createdConfigRevision:integer(v.createdConfigRevision,0,Number.MAX_SAFE_INTEGER),...(approved!==null?{approvedAtDay:approved}:{}),...(recovered!==null?{recoveredAtDay:recovered}:{}),...(own(v,'threatId')?{threatId:threatId(v.threatId,seed)}:{}),...(deliveryDay!==null?{deliveryDay}:{}),...(dismissed!==null?{dismissedAtDay:dismissed}:{})};
}
export const isActiveIncident=(r,day)=>r.status==='accepted'&&(r.recoveryEndDay!==null&&r.recoveryEndDay>day&&(r.recoveredAtDay===undefined||r.recoveredAtDay>day)||r.deliveryState==='opportunity'&&r.elapsedDay===day&&r.dismissedAtDay===undefined);
export function normalizeState(v) {
    record(v,['schemaVersion','rngVersion','seed','cursor','fluctuations','incidents',...['threats'].filter(k=>v&&own(v,k))]);
    if(v.schemaVersion!==1||v.rngVersion!==1)bad('unsupported version');
    const seed=seedValue(v.seed),cursor=dayNumber(v.cursor);
    const fluctuations=ordered(array(v.fluctuations,LIMITS.categories,x=>{
        record(x,['categoryId','startDay','endDay','multiplier']);
        const startDay=dayNumber(x.startDay),endDay=dayNumber(x.endDay);
        if(startDay>cursor||endDay<=cursor||endDay-startDay<2||endDay-startDay>14)bad('invalid fluctuation chronology');
        return {categoryId:id(x.categoryId),startDay,endDay,multiplier:number(x.multiplier,.25,3)};
    },x=>x.categoryId),x=>x.categoryId);
    const incidents=ordered(array(v.incidents,LIMITS.completed+LIMITS.pending+LIMITS.active,x=>normalizeIncident(x,seed,cursor),x=>x.id),x=>x.id).sort((a,b)=>a.elapsedDay-b.elapsedDay);
    const pending=incidents.filter(x=>x.status==='pendingApproval').length, active=incidents.filter(x=>isActiveIncident(x,cursor)).length;
    if(pending>LIMITS.pending||active>LIMITS.active||incidents.length-pending-active>LIMITS.completed)capacity('incident capacity');
    const threats=own(v,'threats')?ordered(array(v.threats,THREAT_LIMITS.active+THREAT_LIMITS.dormant+THREAT_LIMITS.terminal,x=>normalizeThreat(x,seed,cursor),x=>x.id),x=>x.id).map(t=>{
        const origin=incidents.find(x=>x.id===t.originIncidentId);
        // Pure admission: classify only actual retained origin evidence. The
        // next ordinary owned commit retains this marker after origin eviction.
        return origin&&hazardOwnedRiskRecord(origin,presetEvent(origin.presetEvent,origin.type))?{...t,hazardOwnedOrigin:true}:t;
    }):null;
    if(incidents.some(i=>i.threatId&&(Number(i.threatId.split("_")[2])>i.elapsedDay||i.status!=="accepted"||["none","unresolved"].includes(i.outcomeClass))))bad("invalid incident threat chronology");
    if(threats){
        const links=threats.flatMap(t=>t.linkedIncidentIds);if(new Set(links).size!==links.length)bad('duplicate threat provenance');
        // Retained incident/owner links must agree in both directions. Missing
        // incident rows can legitimately be archived/suppressed; their retained
        // provenance is not reconstructed or erased.
        const retainedIncidents=new Map(incidents.map(i=>[i.id,i]));
        for(const t of threats)for(const incidentId of t.linkedIncidentIds){
            const i=retainedIncidents.get(incidentId);
            if(i&&i.threatId!==t.id)bad('invalid reverse incident threat linkage');
        }
        const active=threats.filter(t=>t.status==='active'),dormant=threats.filter(t=>t.status==='dormant');
        if(active.length>THREAT_LIMITS.active||new Set(active.map(t=>t.categoryId)).size!==active.length||dormant.length+active.filter(t=>t.template.lifecycleType==='resolutionDependent').length>THREAT_LIMITS.dormant||threats.length-active.length-dormant.length>THREAT_LIMITS.terminal)capacity('threat capacity');
        for(const i of incidents.filter(i=>i.threatId)){
            const t=threats.find(t=>t.id===i.threatId);
            if(t&&(i.categoryId!==t.categoryId||i.type!==t.type||i.status!=='accepted'||!t.linkedIncidentIds.includes(i.id)||(t.organizationId!==null?(i.scope!=='organization'||i.targetId!==t.organizationId):i.scope==='organization')))bad('invalid incident threat linkage');
        }
    }
    return {schemaVersion:1,rngVersion:1,seed,cursor,fluctuations,incidents,...(threats?{threats}:{})};
}
export function normalizeProjections(characters,communities) {
    let targetedCount = 0;
    const chars=ordered(array(characters,LIMITS.characters,c=>{
        record(c,['characterId','role','ageClass','availability','permissions','resistance','targeted']);
        record(c.permissions,['eligible','injury','temporaryInjury','permanentInjury','death']);
        const permissions=Object.fromEntries(Object.entries(c.permissions).map(([k,v])=>[k,nullableBool(v)]));
        if (!Array.isArray(c.targeted) || c.targeted.length > PROJECTED_TARGETED_LIMIT - targetedCount)
            capacity('Targeted projection capacity');
        targetedCount += c.targeted.length;
        return {characterId:id(c.characterId),role:choice(c.role,['pc','npc','unknown']),ageClass:choice(c.ageClass,['adult','minor','unknown']),availability:choice(c.availability,['available','unknown','unavailable','deceased']),permissions,
            resistance:array(c.resistance,8,r=>{record(r,['domain','level']);return {domain:domain(r.domain),level:choice(r.level,Object.keys(SUSCEPTIBILITY))}},r=>r.domain),
            targeted:array(c.targeted,PROJECTED_TARGETED_LIMIT,t=>{record(t,['domain','statusId','startDay','endDay','exposureMultiplier','source']);const startDay=dayNumber(t.startDay),endDay=dayNumber(t.endDay);if(endDay-startDay<1||endDay-startDay>30||t.exposureMultiplier!==3)bad('invalid Targeted status');return {domain:domain(t.domain),statusId:id(t.statusId),startDay,endDay,exposureMultiplier:3,source:choice(t.source,['manual','scanner'])}},r=>r.domain)};
    },c=>c.characterId),c=>c.characterId);
    const groups=ordered(array(communities,LIMITS.communities,c=>{
        record(c,['communityId','label','type','excluded']);
        if(typeof c.label!=='string'||!c.label.length||c.label.length>160)bad('invalid projected community label');
        return {communityId:id(c.communityId),type:choice(c.type,[null,'organization','school','business','informal group','faction','household','other']),excluded:bool(c.excluded)};
    },c=>c.communityId),c=>c.communityId);
    return {characters:chars,communities:groups};
}
