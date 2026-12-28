// CP02: profile assessment contracts; no runtime producers.
export const HAZARD_SCHEMA_VERSION = 1;
export const HAZARD_DOMAINS = Object.freeze(['atmospheric','environmental','geological']);
const specs = [
 ['hail','atmospheric','conditional',['severe_thunderstorm']],
 ['tornado','atmospheric','conditional',['severe_thunderstorm']],
 ['storm_surge','atmospheric','conditional',['tropical_cyclone','windstorm']],
 ['downburst','atmospheric','conditional',['severe_thunderstorm']],
 ['dry_lightning','atmospheric','conditional',['severe_thunderstorm']],
 ['wildfire','environmental','conditional',['fire_weather','dry_lightning']],
 ['fire_weather','environmental','accumulated',[]],
 ['drought','environmental','accumulated',[]],
 ['avalanche','environmental','conditional',['heavy_snow','blizzard','earthquake']],
 ['flood','environmental','conditional',['torrential_rain','prolonged_heavy_rain','tropical_cyclone','storm_surge']],
 ['landslide','environmental','conditional',['torrential_rain','prolonged_heavy_rain','earthquake','volcanic_eruption']],
 ['debris_flow','environmental','conditional',['landslide','torrential_rain','volcanic_eruption']],
 ['wildfire_smoke','environmental','cascade',['wildfire']],
 ['earthquake','geological','independent',[]],
 ['aftershock','geological','cascade',['earthquake']],
 ['tsunami','geological','cascade',['earthquake','volcanic_eruption','landslide']],
 ['volcanic_eruption','geological','independent',[]],
 ['volcanic_ashfall','geological','cascade',['volcanic_eruption']],
 ['sinkhole','geological','conditional',[]],
 ['derecho','atmospheric','conditional',['severe_thunderstorm','windstorm']],
 ['freezing_fog','atmospheric','conditional',['hazardous_fog','cold_wave']],
 ['thundersnow','atmospheric','conditional',['heavy_snow','blizzard','snow_squall']],
 ['extreme_air_pollution','environmental','accumulated',[]],
];
export const NATURAL_HAZARD_DEFS = Object.freeze(Object.fromEntries(specs.map(([id,domain,mechanic,parents])=>[
 id,Object.freeze({id,domain,mechanic,parents:Object.freeze(parents),definitionRevision:1})
])));
// These are proposed parent relationships, not sufficiency rules or roll rates.
// Blank configuration is deliberately not materialized into legacy profiles.
export function defaultNaturalHazardConfig() {
 return {schemaVersion:HAZARD_SCHEMA_VERSION,domains:Object.fromEntries(HAZARD_DOMAINS.map(id=>[id,{enabled:false,frequency:null}])),assessments:{}};
}
export function defaultNaturalHazardRuntime() {
 return {schemaVersion:HAZARD_SCHEMA_VERSION, timelineOrigin:null, cursor:null, observations:[], active:[], history:[], opportunities:[]};
}
export const ASSESSMENT_STATUSES=Object.freeze(['unassessed','assessed','unsuitable','ambiguous_legacy','invalidated','invalid']);
export const ASSESSMENT_LEVELS=Object.freeze(['very_low','low','neutral','elevated','high']);
export const ASSESSMENT_PROVENANCE=Object.freeze(['manual','llm','legacy_preserved']);
export function isValidAssessment(record) {
 if(!record||typeof record!=='object'||!ASSESSMENT_STATUSES.includes(record.status)||!Number.isSafeInteger(record.definitionRevision)||record.definitionRevision<1||typeof record.manualLock!=='boolean')return false;
 if(record.provenance!==null&&!ASSESSMENT_PROVENANCE.includes(record.provenance))return false;
 if(record.status==='unsuitable')return record.level===0&&record.provenance!==null;
 if(record.status==='assessed')return ASSESSMENT_LEVELS.includes(record.level)&&record.provenance!==null;
 if(record.status==='ambiguous_legacy')return ASSESSMENT_LEVELS.includes(record.level)&&record.provenance==='legacy_preserved';
 return record.level===null||record.level===0||ASSESSMENT_LEVELS.includes(record.level);
}
// Stable opportunity keys are not elapsed coordinates. The future timeline
// adapter assigns an origin/key and rebases coordinates, never these keys.
// Tuple encoding removes delimiter ambiguity and namespace separates V1.
export function naturalHazardOpportunityKey({ownerId,profileId,timelineKey,hazardId,kind,parentId=null}) {
 if(![ownerId,profileId,timelineKey,kind].every(x=>typeof x==='string'&&x.length>0)||!Object.hasOwn(NATURAL_HAZARD_DEFS,hazardId)||(parentId!==null&&(typeof parentId!=='string'||!parentId)))throw new TypeError('Invalid natural hazard identity');
 return JSON.stringify(['nwst-natural-hazards',HAZARD_SCHEMA_VERSION,ownerId,profileId,timelineKey,NATURAL_HAZARD_DEFS[hazardId].domain,hazardId,kind,parentId]);
}
export function naturalHazardRandom(identity) {
 let x=2166136261>>>0;
 for(const c of naturalHazardOpportunityKey(identity)){for(let i=0;i<c.length;i++){x^=c.charCodeAt(i);x=Math.imul(x,16777619);}}
 x=x>>>0||1;
 return ()=>{x^=x<<13;x^=x>>>17;x^=x<<5;return (x>>>0)/4294967296;};
}
