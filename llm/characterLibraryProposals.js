import { isNarrativeChatMessage } from './detectedEventValidation.js?v=1.4.6';
import { splitMemberText, clearlyNonIndividual, automaticIndividual } from '../data/characterIdentityAdmission.js?v=1.4.6';
// Bounded, conservative extractive proposal contract. No extra LLM call.
import { normalizeCharacterLibrary, listCharacterProfiles, seedCharacterIdentities } from '../data/characterLibrary.js?v=1.4.6';
import { CHARACTER_LIMITS as L, nameKey, record, newCharacterId, own } from '../data/characterLibrarySchema.js?v=1.4.6';
import { identityComparisonKeys, declaredOwnerKeys, explicitProfileOwnership } from '../data/characterLibraryAliases.js?v=1.4.6';
import { makePrivateProjectionFilter } from '../data/rumorPrivacy.js?v=1.4.6';
const MAX=4, MAX_PROJECTION=2400;
const fullSourceEvidence=new WeakMap();
const initializationEvidence=new WeakMap();
const unsafe=/[“”"「」『』?]|\b(?:secret\w*|privat\w*|rumou?r\w*|gossip\w*|whisper\w*|thought\w*|think\w*|believ\w*|suspect\w*|claim\w*|alleg\w*|apparently|reportedly|maybe|perhaps|might|could|would|if|unless|not|never|pretend\w*|dream\w*|plan\w*|intend\w*|hope\w*|wish\w*|will|shall|previously|formerly|flashback|remember\w*|imagined|said|says|told|asked|risk[- ](?:incident|event)|simulation)\b/i;
const sentenceList=t=>String(t??'').replace(/\b(?:Dr|Mr|Mrs|Ms|Prof|St)\.(?=\s+\p{Lu})/gu,m=>m.replace('.', '\uE000')).match(/[^.!?。！？\n]+(?:[.!?。！？]+|$)/gu)?.map(s=>s.replaceAll('\uE000','.').trim()).filter(Boolean)??[];
const escape=s=>s.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
const starts=(s,n)=>s.startsWith(n)&&/^[はが]/u.test(s.slice(n.length))||new RegExp('^'+escape(n)+'(?=$|[^\\p{L}\\p{N}_])','iu').test(s);
const overlaps=(a,b)=>identityComparisonKeys(a).some(k=>identityComparisonKeys(b).includes(k));
const partial=(a,b)=>{const x=nameKey(a),y=nameKey(b);return x&&y&&(x.split(' ').length===1&&y.split(' ').includes(x)||y.split(' ').length===1&&x.split(' ').includes(y));};
const keyText=x=>nameKey(x).replace(/[^\p{L}\p{N}]+/gu,' ').trim();
const generic=/^(?:unknown|unnamed|someone|everyone|narrator|assistant|user|system|staff|members|group|team|people|police|students|guards|none|you|me)(?:$|\s)|^the\s|\b(?:council|committee|corporation|association|department|organization|guild|syndicate|company|club|team|school|family|group)\b/i;
async function hash(s){return [...new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256',new TextEncoder().encode(s)))].map(x=>x.toString(16).padStart(2,'0')).join('');}
// Explicit, exact profile labels only; a heuristic alias is never positive
// authority for a model update. A conflicting declared owner is a hold,
// even when a profile-local list happens to expose that label.
function authorizedProfileLabel(profile,label,projection,profiles){
    const key=nameKey(label);
    const exact=key===nameKey(profile.displayName);
    const explicit=profile.aliases.some(a=>a.origin!=='automatic'&&nameKey(a.name)===key);
    if(!exact&&!explicit)return false;
    if(profiles.some(p=>p.characterId!==profile.characterId&&[p.displayName,...p.aliases.map(a=>a.name)].some(n=>overlaps(n,label))))return false;
    const owners=declaredOwnerKeys(projection,label),ownership=explicitProfileOwnership(projection,profile);
    if(owners.size>1||ownership.conflicted)return false;
    const anchors=new Set([profile.displayName,...profile.aliases.filter(a=>a.origin!=='automatic').map(a=>a.name)].map(nameKey));
    if(owners.size){
        const owner=[...owners][0],candidate=projection.candidates.find(c=>c.ownerKey===owner);
        if(!candidate||!ownership.owners.has(owner)||!anchors.has(nameKey(candidate.displayName)))return false;
        if(identityComparisonKeys(label).some(k=>(projection.heldIdentityKeys??[]).includes(k)))return false;
        const labels=new Set((projection.identityClaims??[]).filter(c=>c.ownerKey===owner).map(c=>nameKey(c.label)));
        if(profiles.some(p=>p.characterId!==profile.characterId&&
            (labels.has(nameKey(p.displayName))||p.aliases.some(a=>a.origin!=='automatic'&&declaredOwnerKeys(projection,a.name).size===1&&declaredOwnerKeys(projection,a.name).has(owner)))))return false;
    }
    // A held heuristic spelling cannot authorize an alias update. An exact
    // stable-ID canonical display is still eligible if not contested by an
    // explicit owner, preserving independent full-name updates.
    if(!exact&&identityComparisonKeys(label).some(k=>(projection.heldIdentityKeys??[]).includes(k)))return false;
    return true;
}
export function profilePrompt(library,projection,messages,privateFilter){
    const result=[];
    const narrative=messages.map(m=>nameKey(m.mes)).join('\n');
    const profiles=listCharacterProfiles(library,{aliasProjection:projection,includeSuppressed:true});
    for(const p of profiles){
        if(p.locked||p.suppressed||!privateFilter(p.displayName))continue;
        const name=[p.displayName,...p.aliases.filter(a=>a.origin!=='automatic').map(a=>a.name)]
            .find(n=>privateFilter(n)&&narrative.includes(nameKey(n))&&authorizedProfileLabel(p,n,projection,profiles));
        if(!name)continue;
        const row={id:p.characterId,name};
        if(JSON.stringify([...result,row]).length>MAX_PROJECTION)continue;
        result.push(row);if(result.length===12)break;
    }
    return result;
}
export const PROFILE_INSTRUCTIONS=`
OPTIONAL CHARACTER DISCOVERY: preserve existing World/Community keys. Add "characterProposals": [] (max 4). Only discover individual identities and explicit aliases from current public narrator-established facts. Never infer from dialogue, rumor, private facts, flashbacks or setting context. New identity: {"id":null,"name":"Mara Ives","identityKind":"individual","field":"identity","value":"Mara Ives","ref":"M1","quote":"Mara Ives raises her hand."}. Require a complete sentence explicitly establishing a single person. For recurring unnamed individuals use identityKind "recurring_individual" and secondRef/secondQuote from a distinct current message. Never register crowds, ambient roles or ambiguous labels. Existing profile alias: {"id":"offered id","name":"Mara Ives","field":"alias","value":"Mara","ref":"M1","quote":"Mara Ives is also known as Mara."}. Require explicit same-person alias evidence, never guess shortened names or merge identities. Return [] when unsure.`;
export async function prepareEvidence(messages,rangeStart,firstEligible){
    const out={}, full=new Set();
    for(let i=0;i<messages.length;i++){
        const m=messages[i];
        if(rangeStart+i<firstEligible||m.is_user!==false||m.is_system||m.extra?.sourceRiskIncidentId||m.extra?.sourceRiskId||m.sourceRiskIncidentId||m.sourceRiskId)continue;
        const body=String(m.mes??'');
        // Whole-message hold prevents a cropped quote hiding private/rumor/thought framing.
        if(body.length>24000||/\b(?:secret\w*|privat\w*|rumou?r\w*|gossip\w*|flashback|risk[- ](?:incident|event)|simulation)\b/i.test(body))continue;
        const sentences={};
        const candidates=body.split(/\n\s*\n/).filter(block=>!unsafe.test(block)).flatMap(sentenceList).slice(0,32);
        for(const sentence of candidates){
            if(sentence.length<6||sentence.length>240||unsafe.test(sentence))continue;
            sentences[sentence]=await hash(keyText(sentence));
            if(body.trim()===sentence)full.add('M'+(i+1));
        }
        if(Object.keys(sentences).length)out['M'+(i+1)]=sentences;
    }
    fullSourceEvidence.set(out,full);
    return out;
}
// Historical discovery is a separate authority lane. Dialogue establishes the
// attributable speaker, not the truth of statements about other people.
const dialogueTail=/^(?:(?:said|says|asked|asks|replied|replies|answered|answers|called|calls|exclaimed|exclaims)[,:]\s*|:\s*)(?:"[^"\n]+"|“[^”\n]+”|「[^」\n]+」|『[^』\n]+』)[.!?]?$/u;
const dialogueSpeaker=q=>{
    const candidate=q.replace(/^\*\*(.{1,160}?):\*\*\s*/u,'$1: ').replace(/^\*\*(.{1,160}?)\*\*:/u,'$1:');
    const lead=candidate.match(/^(.{1,160}?)(?=\s+(?:said|says|asked|asks|replied|replies|answered|answers|called|calls|exclaimed|exclaims)[,:]|:)/u);
    const trailing=candidate.match(/^(?:"[^"\n]+"|“[^”\n]+”|「[^」\n]+」|『[^』\n]+』)\s+(.{1,160}?)\s+(?:said|says|asked|asks|replied|replies|answered|answers|called|calls|exclaimed|exclaims)[.!?]$/u);
    const name=lead&&dialogueTail.test(candidate.slice(lead[1].length).trim())?lead[1]:trailing?.[1];
    return name&&automaticIndividual(name)&&! /^(?:if|when|while|as|maybe|perhaps|then|imagine|suppose|whether|but|and|or)\b/i.test(name)?name:null;
};
const historicalHold=/\b(?:secretly|privately|strictly private|author[- ]only|private thought|rumou?r|gossip|flashback|imagined|dream(?:ed|t)?|pretend(?:ed|ing)?|hypothetical|simulation|risk[- ](?:incident|event))\b/i;
export async function prepareInitializationEvidence(messages,rangeStart=0){
    const out={},full=new Set(),roles=new Map();
    for(let i=0;i<messages.length;i++){
        const m=messages[i],body=String(m?.mes??'').trim();
        if(!isNarrativeChatMessage(m)||m.is_system||typeof m.is_user!=='boolean'||m.extra?.sourceRiskIncidentId||m.extra?.sourceRiskId||m.sourceRiskIncidentId||m.sourceRiskId||!body||body.length>24000||historicalHold.test(body))continue;
        const ref='M'+(rangeStart+i+1), sentences={};
        // A mixed paragraph is not an independent source. Keep full standalone
        // dialogue blocks; do not clip away governing context from a sentence.
        const blocks=body.split(/\n+/).map(x=>x.trim()).filter(Boolean);
        // Only split plain prose when the entire source has no uncertain or
        // attributed framing. Otherwise keep complete attributed blocks only.
        const plain=blocks.every(b=>!unsafe.test(b));
        const units=plain?blocks.flatMap(b=>sentenceList(b)):blocks;
        for(const block of units){
            if(block.length>800||block.length<6)continue;
            const dialog=dialogueSpeaker(block);
            if(dialog&&blocks.every(b=>dialogueSpeaker(b)||!unsafe.test(b))){
                sentences[block]=await hash(keyText(block));continue;
            }
            if(m.is_user||unsafe.test(block)||!blocks.every(b=>dialogueSpeaker(b)||!unsafe.test(b)))continue;
            // Only complete plain narrative blocks; positive validators below
            // decide whether the entire block actually supports the proposition.
            sentences[block]=await hash(keyText(block));
            if(body===block||plain)full.add(ref);
            roles.set(ref,m);
        }
        if(Object.keys(sentences).length)out[ref]=sentences;
    }
    fullSourceEvidence.set(out,full);
    initializationEvidence.set(out,roles);
    return out;
}
function attributedSelfAlias(raw){
    if(nameKey(dialogueSpeaker(raw.quote))!==nameKey(raw.name))return false;
    const quote=raw.quote.match(/["“「『]([^"”」』\n]+)["”」』]/u)?.[1]?.trim();
    return !!quote&&new RegExp('^(?:I go by|My alias is|You can call me|Call me) '+escape(raw.value)+'[.!]?$','iu').test(quote);
}
export function initializationAliasEvidence(raw,table){
    return initializationEvidence.has(table)&&typeof raw?.name==='string'&&typeof raw?.value==='string'&&
        typeof raw.quote==='string'&&own(table,raw.ref)&&own(table[raw.ref],raw.quote)&&
        (attributedSelfAlias(raw)||(fullSourceEvidence.get(table)?.has(raw.ref)&&starts(raw.quote,raw.name)&&new RegExp('^(?:is also known as|is known as|goes by|uses the alias) '+escape(raw.value)+'[.!]$','iu').test(raw.quote.slice(raw.name.length).trim())));
}
function evidenceFor(raw,ref,quote,table,safe,rumor){
    if(typeof ref!=='string'||typeof quote!=='string'||!own(table,ref)||!own(table[ref],quote)||(!starts(quote,raw.name)&&!(initializationEvidence.has(table)&&nameKey(dialogueSpeaker(quote))===nameKey(raw.name)))||!safe(quote)||!rumor(quote))throw Error('evidence');
    return table[ref][quote];
}
// Bounded positive person evidence, not a name-shape classifier. Unsupported
// prose stays unregistered; an affirmative model kind alone grants nothing.
function individualObservation(raw,table,safe,rumor){
    const init=initializationEvidence.has(table);
    if(raw.identityKind!=='individual'&&raw.identityKind!=='recurring_individual')return false;
    // A lexical/structural hold is defense in depth for a supposedly named
    // individual. For unnamed recurring identities, an indefinite reference
    // cannot establish the same referent across observations.
    if(raw.identityKind==='individual'&&clearlyNonIndividual(raw.name))return false;
    if(raw.identityKind==='recurring_individual'&&/^(?:a|an|some|any|another|one of)\s/iu.test(raw.name))return false;
    if(splitMemberText(raw.name).length!==1||!splitMemberText(raw.name)[0].balanced||/[\r\n]/u.test(raw.name))return false;
    const person=q=>{
        const tail=q.slice(raw.name.length).trim();
        if(init&&raw.identityKind==='individual'&&automaticIndividual(raw.name)){
            if(nameKey(dialogueSpeaker(q))===nameKey(raw.name))return true;
            if(/^(?:walks?|walked|arrives?|arrived|enters?|entered|leaves?|left|sits?|sat|stands?|stood|smiles?|smiled|laughs?|laughed|bows?|bowed)(?: (?:in|out|down|up|silently|quietly|back))?[.!]$/iu.test(tail))return true;
            if(/^(?:walks?|walked|runs?|ran|steps?|stepped|arrives?|arrived|enters?|entered|leaves?|left|sits?|sat|stands?|stood|kneels?|knelt)(?: (?:into|inside|outside|through|toward|towards|across|at|in|on|beside|from|near|behind|before|by|to))? (?:the|a|an|his|her) [\p{L}\p{N} ’'\-]{1,100}[.!]$/iu.test(tail))return true;
            if(/^(?:opens?|opened|closes?|closed|picks up|picked up|sets down|set down|holds?|held|takes?|took|places?|placed|reads?|read|writes?|wrote|signs?|signed) (?:the|a|an|his|her) [\p{L}\p{N} ’'\-]{1,100}[.!]$/iu.test(tail))return true;
            if(initializationAliasEvidence({...raw,value:tail.replace(/^(?:is also known as|is known as|goes by|uses the alias) /i,'').replace(/[.!]$/,'')},table))return true;
        }
        return /^(?:is|was) (?:a|an|one) (?:adult|minor|person|individual|man|woman|boy|girl|child|human being)[.!]$/iu.test(tail)||
            /^(?:raises?|raised|lifts?|lifted|lowers?|lowered|shakes?|shook|nods?|nodded|turns?|turned|bows?|bowed) (?:his|her) (?:head|hand|arm|face)[.!]$/iu.test(tail)||
            /^(?:introduced|introduces) (?:himself|herself) as .+[.!]$/iu.test(tail)||
            /^[はが]一人の(?:男性|女性|人物|人間|子供|成人)(?:だ|である|です|だった)[。！]$/u.test(tail);
    };
    if(!person(raw.quote))return false;
    if(raw.identityKind==='recurring_individual'){
        const second=evidenceFor(raw,raw.secondRef,raw.secondQuote,table,safe,rumor);
        return raw.ref!==raw.secondRef&&table[raw.ref][raw.quote]!==second&&person(raw.secondQuote);
    }
    return true;
}
export function applyCharacterProposals(value,rawRows,{day,projection,table,notebook,blacklist=[],communities=[],rumor=()=>true,offeredIds=[],idFactory=newCharacterId,initialization=false,membershipEvidence=()=>false}){
    let lib=normalizeCharacterLibrary(value);
    const counts={accepted:0,held:0};
    if((!lib.controls.automatic&&!(initialization&&initializationEvidence.has(table)))||!Number.isSafeInteger(day)||day<0)return {library:lib,...counts};
    if(!Array.isArray(rawRows)||rawRows.length>(initialization&&initializationEvidence.has(table)?32:MAX))return {library:lib,accepted:0,held:1};
    const safe=makePrivateProjectionFilter(notebook), seen=new Set();
    const heldKeys=new Set(projection.heldIdentityKeys??[]);
    const retainedAliasClaim=(library,label)=>library.state.profiles.some(r=>(r.discoveredAliases??[]).some(n=>overlaps(n,label)));
    for(const raw of rawRows){
        try{
            record(raw,['id','name','field','value','ref','quote','secondRef','secondQuote','identityKind'],'proposal');
            if(typeof raw.name!=='string'||raw.name.trim()!==raw.name||raw.name.length>160||!raw.name||!safe(raw.name)||!rumor(raw.name))throw Error('name');
            if(!['identity','alias'].includes(raw.field)||raw.field==='alias'&&raw.id===null)throw Error('discovery only');
            const fingerprint=evidenceFor(raw,raw.ref,raw.quote,table,safe,rumor);
            if(raw.field==='identity'&&(raw.id!==null||raw.value!==raw.name))throw Error('identity evidence');
            const profiles=listCharacterProfiles(lib,{aliasProjection:projection,includeSuppressed:true});
            const claims=profiles.filter(p=>[p.displayName,...p.aliases.map(a=>a.name)].some(n=>overlaps(n,raw.name)));
            let p=claims.length===1?claims[0]:null;
            if(claims.length>1||p?.locked||p?.suppressed||lib.controls.entries.some(c=>c.suppressed&&c.suppressionNames.some(n=>overlaps(n,raw.name))))throw Error('identity');
            let next=normalizeCharacterLibrary(lib);
            if(raw.id!==null){
                if(!p||p.characterId!==raw.id||!offeredIds.includes(raw.id)||!authorizedProfileLabel(p,raw.name,projection,profiles))throw Error('id');
            }else{
                // New identity: no alias-only matching, no unresolved legacy collisions.
                const declared=declaredOwnerKeys(projection,raw.name);
                const exact=projection.candidates.filter(c=>nameKey(c.displayName)===nameKey(raw.name));
                if(p||retainedAliasClaim(lib,raw.name)||identityComparisonKeys(raw.name).some(k=>heldKeys.has(k))||declared.size>1||
                    declared.size===1&&!(exact.length===1&&declared.has(exact[0].ownerKey))||profiles.some(p=>partial(p.displayName,raw.name))||projection.candidates.some(c=>nameKey(c.displayName)!==nameKey(raw.name)&&partial(c.displayName,raw.name))||communities.some(c=>overlaps(c.name,raw.name))||blacklist.some(b=>[b.display,b.canonical,...(b.aliases??[])].some(n=>overlaps(n,raw.name)))||projection.review?.some(r=>r.displayName&&overlaps(r.displayName,raw.name))||
                    projection.candidates.some(c=>[...c.manualAliases,...c.automaticAliases].some(n=>overlaps(n,raw.name))&&nameKey(c.displayName)!==nameKey(raw.name))||
                    lib.controls.entries.some(c=>c.suppressionNames.some(n=>overlaps(n,raw.name)))||
                    raw.field==='alias')throw Error('new identity');
                if(exact.length>1||lib.state.profiles.some(r=>nameKey(r.fields.displayName)===nameKey(raw.name)&&r.lastMeaningfulUpdateDay!==null&&r.lastMeaningfulUpdateDay>day))throw Error('ambiguous or future identity');
                if(!(exact[0]?.source==='manual_identity'&&exact[0].ownerKey)&&!individualObservation(raw,table,safe,rumor)&&!(initialization&&initializationEvidence.has(table)&&raw.identityKind==='individual'&&automaticIndividual(raw.name)&&membershipEvidence(raw)))throw Error('individual evidence');
                // A declared canonical name must not create a second ID when
                // an existing profile is registered under one of its explicit
                // aliases, even if that profile's comma-list hides the link.
                const ownerLabels=(projection.identityClaims??[]).filter(c=>declared.has(c.ownerKey)).map(c=>c.label);
                if(ownerLabels.length&&(profiles.some(q=>[q.displayName,...q.aliases.map(a=>a.name)].some(n=>ownerLabels.some(a=>overlaps(a,n))))||
                    lib.controls.entries.some(c=>c.suppressionNames.some(n=>ownerLabels.some(a=>overlaps(a,n))))))throw Error('existing declared identity');
                const seed=seedCharacterIdentities(next,{...projection,candidates:[{displayName:raw.name,ownerKey:exact[0]?.ownerKey,manualAliases:[],automaticAliases:[],role:exact[0]?.role??'unknown',individualAdmission:exact[0]?.source==='manual_identity'?'declared':'observed'}],review:[]},{day,idFactory});
                if(seed.created.length!==1)throw Error('seed');
                next=seed.library;p=listCharacterProfiles(next).find(p=>p.characterId===seed.created[0]);
                // New narrative identity has scanner provenance, unlike legacy seed.
                const admitted=next.state.profiles.find(r=>r.characterId===p.characterId);
                admitted.provenance={source:'scanner',evidenceRefs:['ev_'+fingerprint,...(raw.identityKind==='recurring_individual'?['ev_'+evidenceFor(raw,raw.secondRef,raw.secondQuote,table,safe,rumor)]:[])],individualAdmission:exact[0]?.source==='manual_identity'?'declared':'observed'};
                admitted.lastMeaningfulUpdateDay=day;
            }
            const id=p.characterId,c=next.controls.entries.find(c=>c.characterId===id);
            const dedup=id+'\u0000'+raw.field+(initialization&&raw.field==='alias'?'\u0000'+nameKey(raw.value):'');
            if(next.state.profiles.some(r=>r.characterId===id&&r.lastMeaningfulUpdateDay!==null&&r.lastMeaningfulUpdateDay>day))throw Error('future record');
            if(seen.has(dedup))throw Error('duplicate');
            if(raw.field==='alias'){
                const alias=raw.value;
                if(!fullSourceEvidence.get(table)?.has(raw.ref)&&!(initialization&&initializationAliasEvidence(raw,table)))throw Error('alias source context');
                if(typeof alias!=='string'||alias.trim()!==alias||!alias||alias.length>L.name||clearlyNonIndividual(alias)||generic.test(alias)||!safe(alias)||!rumor(alias)||c?.aliasListEdited)throw Error('alias');
                const tail=raw.quote.slice(raw.name.length).trim();
                if(!new RegExp('^(?:is also known as|is known as|goes by|uses the alias) '+escape(alias)+'[.!]$','iu').test(tail)&&!(initialization&&initializationAliasEvidence(raw,table)))throw Error('alias evidence');
                if(retainedAliasClaim(lib,alias)||[p.displayName,...p.aliases.map(a=>a.name),...(c?.suppressedAutomaticAliases??[])].some(n=>overlaps(n,alias))||profiles.some(q=>q.characterId!==id&&[q.displayName,...q.aliases.map(a=>a.name)].some(n=>overlaps(n,alias)))||heldKeys.size&&identityComparisonKeys(alias).some(k=>heldKeys.has(k))||declaredOwnerKeys(projection,alias).size||projection.candidates.some(q=>[q.displayName,...q.manualAliases,...q.automaticAliases].some(n=>overlaps(n,alias)))||blacklist.some(b=>[b.display,b.canonical,...(b.aliases??[])].some(n=>overlaps(n,alias)))||lib.controls.entries.some(c=>c.suppressionNames.some(n=>overlaps(n,alias)))||communities.some(q=>overlaps(q.name,alias))||p.aliases.length>=L.aliases)throw Error('alias collision');
                let row=next.state.profiles.find(r=>r.characterId===id);
                if(!row){row={characterId:id,fields:{displayName:p.displayName},automaticAliases:[],provenance:{source:'scanner',evidenceRefs:[]},lastMeaningfulUpdateDay:day,revision:0};next.state.profiles.push(row);}
                row.discoveredAliases=[...(row.discoveredAliases??[]),alias];row.lastMeaningfulUpdateDay=day;row.revision++;
                row.provenance.evidenceRefs=[...new Set([...row.provenance.evidenceRefs,'ev_'+fingerprint])].slice(-8);
            }
            next.state.revision++;
            lib=normalizeCharacterLibrary(next);seen.add(dedup);counts.accepted++;
        }catch{counts.held++;}
    }
    return {library:lib,...counts};
}
