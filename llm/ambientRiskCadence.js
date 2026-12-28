import * as snapshotStorage from '../data/storage.js?v=1.4.7';
// Optional, narrow resolution proposals inside the existing World/Community cadence.
// No new request, no transcript reads by the ART simulator, no direct scanner writes.
import {readAmbientRiskView,commitAmbientThreatResolutions} from '../data/ambientRiskStorage.js?v=1.4.7';
import {getChatData,readStoredRiskCommunities} from '../data/storage.js?v=1.4.7';
import {getActiveStoryOperation,getStoryOperationEpoch} from '../lib/storyOperationLock.js?v=1.4.7';
import {makePrivateProjectionFilter} from '../data/rumorPrivacy.js?v=1.4.7';
import {currentEvidenceFloor} from './characterLibraryCadence.js?v=1.4.7';
import {prepareEvidence} from './characterLibraryProposals.js?v=1.4.7';
import {threatLabel} from '../data/ambientRiskThreats.js?v=1.4.7';
import {CATEGORY_TYPES} from '../data/ambientRiskSchema.js?v=1.4.7';
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const normalize=x=>String(x??'').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu,' ').trim();
const contains=(s,x)=>(' '+normalize(s)+' ').includes(' '+normalize(x)+' ');
// A positive assertion is a closed subject/predicate form, not three
// independent keyword matches. Keep punctuation until after validation, so
// embedded clauses, quoted claims, qualifications and unrelated objects do
// not become a direct statement by normalization.
const sentenceText=x=>String(x??'').normalize('NFKC').replace(/[’‘]/gu,"'").replace(/\s+/gu,' ').trim();
const escape=x=>x.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
const recurring='(?:recurring|ongoing|persistent|repeated|continuing)';
const assertionPrefix='(?:(?:official records|the official (?:report|record)|the investigation) (?:confirm(?:s|ed)?|establish(?:es|ed)?) that )?';
const completion='(?:ended|ceased|concluded|resolved|terminated|closed)';
const predicate='(?:(?:has |have )?(?:now |finally |officially |definitively |permanently )?(?:ended|ceased|concluded)|(?:is |are |was |were |has been |have been )(?:now |finally |officially |definitively |permanently )?'+completion+'|(?:is |are |was |were )(?:now )?over)';
function terminationAssertion(quote,t){
    if(typeof quote!=='string'||quote.length>240||!t?.category)return false;
    const category=escape(sentenceText(t.category)),condition='(?:'+recurring+' '+category+'s?|series of '+category+'s?)';
    // The entity named in the subject must be the sole offered condition.
    // Organization identity is bound inside that same noun phrase. A
    // separate name elsewhere in a sentence is not scope attribution.
    let subject='(?:the )?'+condition;
    if(t.organization){
        const organization=escape(sentenceText(t.organization));
        subject='(?:(?:the )?'+condition+' (?:at|of|affecting|within|involving|in) '+organization+'|'+organization+"(?:'s|') "+condition+')';
    }
    const pattern=new RegExp('^'+assertionPrefix+subject+' '+predicate+'(?: (?:today|now|at last|for good|permanently))?[.!。！]?$','iu');
    return pattern.test(sentenceText(quote));
}
// A source is not independent merely because a conflict detector misses it.
// Certify only self-contained, literal ambient observations with subjects
// independent of the offered condition. Other discourse is UNKNOWN by default.
const timeObservation=/^(?:a|the) (?:(?:quiet|calm|peaceful|ordinary|clear) )?(?:morning|afternoon|evening|night|day) (?:followed|passed|began|dawned|arrived|ended)[.!。！]?$/iu;
const skyObservation=/^(?:the sun (?:rose|set|shone)|the moon (?:rose|set|shone)|(?:the )?rain (?:fell|stopped|began)|the clouds (?:cleared|gathered))[.!。！]?$/iu;
function independentObservation(q,t){
    if(contains(q,t.category)||(t.organization&&contains(q,t.organization)))return false;
    // Weather/daylight may itself be evidence for environmental or transport
    // conditions. Do not certify it in those scopes without stronger evidence.
    if(timeObservation.test(sentenceText(q)))return true;
    return !['environmental hazard','transport disruption','supernatural disturbance'].includes(normalize(t.category))&&skyObservation.test(sentenceText(q));
}
// Consume all non-whitespace text, including punctuation-only fragments.
// The extractor's omissions are never evidence of independence.
const splitSentences=body=>String(body??'').match(/[^.!?。！？\r\n]+[.!?。！？]*|[.!?。！？]+/gu)?.map(x=>x.trim()).filter(Boolean)??[];
const eligibleNarration=m=>m?.is_user===false&&!m.is_system&&!m.extra?.sourceRiskIncidentId&&!m.extra?.sourceRiskId&&!m.sourceRiskIncidentId&&!m.sourceRiskId;
const evidenceClasses=['terminal','unrelated','conflict','unknown'];
function completeAssessment(r,t,coverage,contextTable,safe){
    const a=r.assessment;
    if(!a||typeof a!=='object'||Array.isArray(a)||Object.keys(a).sort().join(',')!=='conflict,terminal,unknown,unrelated')return false;
    const refs=Object.keys(coverage);
    if(!refs.length||refs.length>60||Object.keys(contextTable).some(ref=>!Object.hasOwn(coverage,ref)))return false;
    const seen=new Set();
    for(const kind of evidenceClasses){
        if(!Array.isArray(a[kind])||a[kind].length>refs.length)return false;
        for(const ref of a[kind]){
            if(typeof ref!=='string'||!Object.hasOwn(coverage,ref)||seen.has(ref))return false;
            seen.add(ref);
        }
    }
    if(seen.size!==refs.length||a.conflict.length||a.unknown.length||!a.terminal.includes(r.ref))return false;
    for(const kind of ['terminal','unrelated']){
        for(const ref of a[kind]){
            const body=coverage[ref];
            if(typeof body!=='string'||body.length>24000||!safe(body))return false;
            const sentences=splitSentences(body);
            if(!sentences.length||sentences.map(q=>q.replace(/\s/gu,'')).join('')!==body.replace(/\s/gu,'')||(ref===r.ref&&!sentences.includes(r.quote)))return false;
            let terminal=false;
            for(const q of sentences){
                // Each complete clause must also survive the original
                // source/privacy extractor; no raw-only positive evidence.
                if(!Object.hasOwn(contextTable,ref)||!Object.hasOwn(contextTable[ref],q)||!safe(q))return false;
                if(terminationAssertion(q,t)){terminal=true;continue;}
                if(!independentObservation(q,t))return false;
            }
            if(terminal!==(kind==='terminal'))return false;
        }
    }
    return true;
}
export function validateThreatResolutionRows(rows,offered,table,safe=()=>true,coverage={},contextTable=table){
    if(!Array.isArray(rows)||rows.length>4)return [];
    const ids=new Set(),duplicates=new Set();
    for(const r of rows){if(r&&typeof r.id==='string'){if(ids.has(r.id))duplicates.add(r.id);ids.add(r.id);}}
    const accepted=[];
    for(const r of rows){
        if(!r||typeof r!=='object'||Array.isArray(r)||Object.keys(r).sort().join(',')!=='assessment,id,quote,ref'||duplicates.has(r.id)||typeof r.quote!=='string'||typeof r.ref!=='string')continue;
        const t=offered.find(x=>x.id===r.id);
        if(!t||!Object.hasOwn(table,r.ref)||!Object.hasOwn(table[r.ref],r.quote)||!safe(r.quote)||!terminationAssertion(r.quote,t))continue;
        if(offered.some(x=>x.id!==t.id&&normalize(x.category)===normalize(t.category)&&(!x.organization||!t.organization||normalize(x.organization)===normalize(t.organization)||contains(r.quote,x.organization))))continue;
        if(!completeAssessment(r,t,coverage,contextTable,safe))continue;
        accepted.push(t.id);
    }
    return accepted;
}
export async function captureThreatCadence(chatId,{day,messages,rangeStart,rangeEnd,currentCount,warmupFloor,validate,rumorGuard}){
    try{
        if(!Array.isArray(messages)||!Number.isSafeInteger(rangeStart)||rangeStart<0||!Number.isSafeInteger(rangeEnd)||rangeEnd-rangeStart!==messages.length||rangeEnd!==currentCount||!validate()||getActiveStoryOperation(chatId))return null;
        const bundle=readAmbientRiskView(chatId),communities=readStoredRiskCommunities(chatId);
        if(!bundle?.controls.enabled||bundle.state.cursor!==day)return null;
        const view=snapshotStorage.captureStorySnapshotView?.(chatId,['pendingDayAdvance','pendingTimeSkip','worldStateSnapshot','characterNarrativeCount']);
        const epoch=getStoryOperationEpoch(chatId),snapshots=view?.rows??getChatData(chatId,'snapshots'),notebook=getChatData(chatId,'notebook');
        const floor=currentEvidenceFloor(day,snapshots,warmupFloor);
        if(floor===null||floor>=rangeEnd)return null;
        const candidate=(bundle.state.threats??[]).filter(t=>!t.hazardOwnedOrigin&&['active','dormant'].includes(t.status)&&t.template.lifecycleType==='resolutionDependent'&&t.startDay<day);
        const privateFilter=makePrivateProjectionFilter(notebook);
        const safe=text=>privateFilter(text)&&rumorGuard.inspect({text,kind:'fact'}).ok;
        const all=candidate.map(t=>({id:t.id,label:threatLabel(t),category:CATEGORY_TYPES[t.type].label,organization:t.organizationId?communities.find(g=>g.communityId===t.organizationId&&!g.excluded)?.label??null:null,scoped:!!t.organizationId}));
        const offered=all.filter(t=>(!t.scoped||t.organization&&communities.filter(g=>normalize(g.label)===normalize(t.organization)).length===1)&&safe(t.label)&&(!t.organization||safe(t.organization))&&
            !all.some(x=>x.id!==t.id&&x.category===t.category&&(!x.organization||!t.organization||normalize(x.organization)===normalize(t.organization)))).slice(0,8)
            .map(({scoped,...t})=>t);
        if(!offered.length)return null;
        const extracted=await prepareEvidence(messages,rangeStart,floor);
        const coverage=Object.fromEntries(messages.flatMap((m,i)=>rangeStart+i>=floor&&rangeStart+i<rangeEnd&&eligibleNarration(m)?[['M'+(i+1),String(m.mes??'')]]:[]));
        // Reuse the labeled world-evidence IDs; bound the optional resolution packet.
        const table=Object.fromEntries(Object.entries(extracted).slice(-48));
        if(!Object.keys(table).length||!Object.keys(coverage).length||Object.keys(coverage).length>60)return null;
        const valid=()=>validate()&&!getActiveStoryOperation(chatId)&&epoch===getStoryOperationEpoch(chatId)&&(view?view.validate():same(getChatData(chatId,'snapshots'),snapshots))&&same(getChatData(chatId,'notebook'),notebook)&&same(readAmbientRiskView(chatId),bundle)&&same(readStoredRiskCommunities(chatId),communities);
        if(!valid())return null;
        return {
            prompt:'\nOPTIONAL PERSISTENT THREAT RESOLUTION: Preserve original keys. Add "threatResolutions": [] (max 4). Resolve only when current public narration directly states the offered recurring condition itself has ended, e.g. "The recurring financial setback has ended." For organization scope the exact organization must be part of the subject, e.g. "The ongoing institutional scrutiny of Harbor School has concluded." A credible established record may explicitly confirm that same direct assertion. A briefing, meeting, conversation, inquiry or related entity ending is not the condition ending. Assess EVERY listed current narrator M-number for this threat: terminal = direct compatible conclusion (other clauses independently unrelated); unrelated = all clauses explicitly independent; conflict = continuing, recurring, or contradictory; unknown = any ambiguous, mixed, indirect, or unsupported evidence. Return [] for any conflict or unknown. No silence, dialogue, rumor, speculation, private evidence, forecast or temporary interruption. Each proposal must be {id,ref,quote,assessment:{terminal:["M3"],unrelated:["M4"],conflict:[],unknown:[]}}. Use the exact whole sentence and M-number; assign each listed current source exactly once, including the cited ref in terminal. Do not classify silence or an unrecognized reference as unrelated. Never invent a source or identify an offender. No changes to odds or incidents.\nEligible threat references: '+JSON.stringify(offered)+'\nEligible narrative source IDs: '+Object.keys(table).join(', ')+'\nAll current narrator IDs requiring assessment: '+Object.keys(coverage).join(', ')+'\n',
            async apply(rows){
                try{
                    if(!valid())return 0;
                    const ids=validateThreatResolutionRows(rows,offered,table,safe,coverage,extracted);
                    if(!ids.length)return 0;
                    await commitAmbientThreatResolutions(chatId,bundle,ids,valid);
                    return ids.length;
                }catch{return 0;}
            }
        };
    }catch{return null;}
}
