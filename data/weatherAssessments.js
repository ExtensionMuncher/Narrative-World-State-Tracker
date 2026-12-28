// CP02: independent per-field assessment provenance. No V2 occurrence producer.
import { NATURAL_HAZARD_DEFS, defaultNaturalHazardConfig, isValidAssessment, ASSESSMENT_LEVELS } from './naturalHazards.js?v=1.4.6';

export const LEGACY_HAZARD_IDS = Object.freeze(['severe_thunderstorm','torrential_rain','prolonged_heavy_rain','windstorm','tropical_cyclone','heavy_snow','blizzard','snow_squall','ice_storm','cold_wave','heat_wave','dust_storm','hazardous_fog']);
export const ASSESSMENT_IDS = Object.freeze([...LEGACY_HAZARD_IDS,...Object.keys(NATURAL_HAZARD_DEFS)]);
const object = v => v && typeof v==='object' && !Array.isArray(v);
const rev = id => NATURAL_HAZARD_DEFS[id]?.definitionRevision ?? 1;
export const validLevel = v => v === 0 || ASSESSMENT_LEVELS.includes(v);
export const legacyId = id => LEGACY_HAZARD_IDS.includes(id);
export const assessmentRecord = (id, level, provenance, extra={}) => ({
    definitionRevision:rev(id), status:level===0?'unsuitable':'assessed', level, provenance,
    manualLock:provenance==='manual', fieldRevision:1, updatedAt:null, dependencyFingerprint:null, ...extra
});
const missingRecord = id => ({definitionRevision:rev(id),status:'unassessed',level:null,provenance:null,manualLock:false,fieldRevision:0,updatedAt:null,dependencyFingerprint:null});
export function migrateWeatherAssessments(profile) {
    const config=object(profile.naturalHazards)?profile.naturalHazards:defaultNaturalHazardConfig();
    // Never activate a domain or introduce runtime during migration.
    if(config.schemaVersion!==1) return profile;
    const map=object(config.assessments)?config.assessments:{};
    const raw=object(profile.regionalHazards)?profile.regionalHazards:{};
    for(const id of ASSESSMENT_IDS){
        if(Object.hasOwn(map,id)){
            if(!isValidAssessment(map[id])) {
                // Broken imported manual data cannot become an implicit model overwrite.
                const old=map[id]; map[id]={...missingRecord(id),status:'invalid',manualLock:old?.manualLock===true||old?.provenance==='manual'};
            }
            continue;
        }
        if(!legacyId(id)||!Object.hasOwn(raw,id)){map[id]=missingRecord(id);continue;}
        const level=typeof raw[id]==='string'?raw[id].trim().toLowerCase():raw[id];
        if(!validLevel(level)){map[id]={...missingRecord(id),status:'invalid'};continue;}
        const timestamp=profile.regionalHazardsUpdatedAt;
        // Old full-map stamps never establish per-field authorship. Preserve
        // every valid raw value, including default-filled Neutral, as legacy.
        map[id]=assessmentRecord(id,level,'legacy_preserved',{
            status:level===0?'unsuitable':level==='neutral'?'ambiguous_legacy':'assessed',
            manualLock:profile.regionalHazardsSource==='manual' && (level!=='neutral'||timestamp!=null),
            updatedAt:timestamp!=null&&Number.isFinite(Number(timestamp))?Number(timestamp):null
        });
    }
    config.assessments=map; profile.naturalHazards=config;
    return profile;
}
export function requiresAssessment(record,id) {
    if(record?.manualLock) return false;
    return !isValidAssessment(record)||['unassessed','invalid','invalidated'].includes(record.status)||record.definitionRevision!==rev(id);
}
export function missingAssessmentIds(profile) {
    if(profile.naturalHazards?.schemaVersion!==1) return [];
    return ASSESSMENT_IDS.filter(id=>requiresAssessment(profile.naturalHazards.assessments[id],id));
}
export function assessmentInput(profile) {
    return {name:profile.name,climate:profile.climate||[],terrain:profile.terrain||[],characteristics:profile.characteristics||[],notes:profile.notes||''};
}
export function dependencyFingerprint(input) {
    const s=JSON.stringify(input); let hash=2166136261;
    for(let i=0;i<s.length;i++)hash=Math.imul(hash^s.charCodeAt(i),16777619);
    return 'weather-v1:'+ (hash>>>0).toString(16);
}
export function setWeatherAssessment(profile,id,level,provenance='manual') {
    if(!ASSESSMENT_IDS.includes(id)||!validLevel(level))throw Error('Invalid hazard assessment');
    const map=profile.naturalHazards.assessments, prior=map[id];
    if(provenance==='llm'&&!requiresAssessment(prior,id))return false;
    const modelAssessment=provenance==='manual'?(prior?.provenance==='llm'?{level:prior.level,updatedAt:prior.updatedAt,dependencyFingerprint:prior.dependencyFingerprint}:prior?.modelAssessment||null):null;
    map[id]=assessmentRecord(id,level,provenance,{
        fieldRevision:(Number.isSafeInteger(prior?.fieldRevision)?prior.fieldRevision:0)+1,
        updatedAt:Date.now(),dependencyFingerprint:dependencyFingerprint(assessmentInput(profile)),modelAssessment
    });
    // V1 has no zero multiplier contract; keep zero in provenance and keep
    // legacy numerical behavior unchanged. V2 zero is explicitly unsuitable.
    if(legacyId(id)){
        if(level!==0)profile.regionalHazards[id]=level;
        profile.regionalHazardsSource='per_hazard_provenance';
        profile.regionalHazardsUpdatedAt=null;
    }
    return true;
}
export function invalidateWeatherAssessment(profile,id){
    if(!ASSESSMENT_IDS.includes(id))throw Error('Unknown hazard');
    const prior=profile.naturalHazards.assessments[id]||missingRecord(id);
    profile.naturalHazards.assessments[id]={...prior,definitionRevision:rev(id),status:'invalidated',manualLock:false,fieldRevision:(prior.fieldRevision||0)+1};
}
export function initializeWeatherAssessments(profile) {
    profile.naturalHazards=defaultNaturalHazardConfig();
    profile.regionalHazardsSource='per_hazard_provenance';
    profile.naturalHazards.assessments=Object.fromEntries(ASSESSMENT_IDS.map(id=>[id,missingRecord(id)]));
    return profile;
}
