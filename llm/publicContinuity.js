// Automatic public continuity admission, independent of optional Rumor Mill.
// Do not use names/titles as secrets: only substantive knowledge propositions.
import { makePrivateProjectionFilter } from '../data/rumorPrivacy.js?v=1.4.6';
const privateMarkers = /\b(?:secretly|privately (?:plans?|intends?|thought|decided|admitted|said)|strictly private|author[- ]only|not publicly known|nobody knows|known only to|hidden intention|unrevealed|private thought|thought to (?:himself|herself|themselves))\b/i;
const publicReveal = /\b(?:publicly (?:revealed|announced|disclosed|admitted|confirmed|stated|broadcast)|(?:revealed|announced|disclosed|admitted|confirmed|stated) (?:it )?(?:publicly|to everyone|to the public)|everyone (?:now knows|heard|learned)|public announcement|public record)\b/i;
const denied = /\b(?:not|never|would|could|might|if|planned to|intended to|rumou?r)\b/i;
const clean = s=>String(s||'').replace(privateMarkers,'').trim();
const filterFor = text=>makePrivateProjectionFilter({secrets:[{secret:clean(text)}]});
export function makePublicContinuityAdmission(notebook={},messages=[],newSecrets=[]){
    const known=[...(notebook?.secrets||[]),...(Array.isArray(newSecrets)?newSecrets:[])].flatMap(s=>typeof s?.secret==='string'&&s.secret.trim()?[s.secret]:[]);
    const strings=v=>Array.isArray(v)?v.flatMap(strings):typeof v==='string'&&v.trim()?[v]:[];
    const hi=(notebook?.hiddenIntentions||[]).flatMap(h=>['objective','strategy','nextAction','triggerConditions','constraints','privateRationale','reason','description','summary'].flatMap(k=>strings(h?.[k])));
    const records=[...known,...hi].filter(t=>clean(t).split(/\s+/).length>=2).map(text=>({filter:filterFor(text)}));
    const narrative=(messages||[]).flatMap(m=>String(m?.mes||'').split(/(?<=[.!?])\s+|\n+/));
    const passages=narrative.filter(t=>publicReveal.test(t)&&!denied.test(t));
    const allegation=/^(?:people say|rumou?r has it|reports allege|public allegations? (?:say|claim)|a rumou?r (?:claims|says))\b/i;
    return candidate=>{
        if(typeof candidate!=='string'||!candidate.trim())return false;
        if(privateMarkers.test(candidate))return false;
        const conflicting=records.filter(r=>!r.filter(candidate));
        // A public reveal must link the same proposition to explicit public
        // disclosure in captured narrative, not merely a model visibility tag.
        return conflicting.every(r=>passages.some(t=>!r.filter(clean(t))) || (allegation.test(candidate)&&narrative.some(t=>allegation.test(t)&&!r.filter(t)&&t.toLowerCase().includes(candidate.toLowerCase()))));
    };
}
export function admitsPublicEvent(event,allow){
    return ['title','description','resolutionCondition','futureEvidence'].every(k=>!event?.[k]||allow(event[k])) && (!event?.semanticAuthority?.proposition||allow(event.semanticAuthority.proposition)) && (!event?.semanticAuthority?.frameEvidence||allow(event.semanticAuthority.frameEvidence)) && (!Array.isArray(event?.participants)||event.participants.every(allow));
}
export function filterPublicNotebook(notebook,allow){
    if(!notebook||typeof notebook!=='object')return notebook;
    const out={};
    for(const section of ['core','mystery']){
        if(!notebook[section])continue;
        out[section]={};
        for(const [field,value] of Object.entries(notebook[section])){
            if(Array.isArray(value))out[section][field]=value.filter(allow);
            else if(typeof value==='string'&&allow(value))out[section][field]=value;
        }
    }
    return out;
}
