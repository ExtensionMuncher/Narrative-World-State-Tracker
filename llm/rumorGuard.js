// Existing readers only. No chat API, provider, or rumor-generator dependency.
// Conservative lexical matching is a hold signal, NOT a proof of equivalence.
import { normalizeClaim } from '../data/rumorSchema.js?v=1.4.6';
import { makePrivateProjectionFilter } from '../data/rumorPrivacy.js?v=1.4.6';
const stop=new Set('a an the of in on to and or is are was were be been being has have had it its at by for from that this with as'.split(' '));
const tokens=s=>normalizeClaim(s).match(/[\p{L}\p{N}]+/gu)||[];
const terms=s=>new Set(tokens(s).filter(t=>!stop.has(t)));
const canonical=s=>tokens(s).join(' ');
const uncertain=/\b(?:rumou?rs?|gossip|alleg\w*|report(?:s|ed|edly)?|said|says?|heard|claim\w*|believ\w*|suspect\w*|supposed\w*|might|may|could|perhaps|apparently|according|whisper\w*|den\w*|not|never|if|dream\w*|imagined|hypothetical)\b/iu;
const nonEnglishUncertainty=/(?:噂|うわさ|らしい|と言われ|かもしれ|传闻|傳聞|据说|據說|听说|聽說|可能|소문|카더라|듯하다|들었다)/u;
const quoted=/["“”‘’«»「」『』]|(?:^|\s)'[^']+'|^[\s>*-]/u;
const nonLatin=/[^\x00-\x7f]/u;
export function claimMatches(claim,text) {
    const a=canonical(claim), b=canonical(text);
    if(!a||!b)return false;
    if((' '+b+' ').includes(' '+a+' '))return true;
    if(nonLatin.test(a)&&a.length>=4&&b.includes(a))return true;
    const x=terms(claim),y=terms(text);
    const overlap=[...x].filter(t=>y.has(t)).length;
    return x.size>=2&&overlap>=2&&overlap/x.size>=2/3;
}
const MAX_CONTEXT_BYTES=1200, MAX_CLAIMS=3;
const bytes=s=>new TextEncoder().encode(s).length;
const header='\n\n=== RUMOR INTEGRITY (unverified talk, not facts) ===\nAttributed, quoted, believed or second-hand talk establishes only that talk occurred. Repetition is not corroboration. Never derive factual, status or knowledge changes from a rumor. Preserve prior records when support is ambiguous.\n';
// Only a whole, simple narrator observation of a concrete action, distinct
// from the rumor wording, can support that exact observation. Repetition of
// the allegation (even as unquoted narration) is not independent proof. This
// intentionally narrow lexical contract holds ambiguous or unsupported cases.
function directAssertion(text,companion,matches,sources,target) {
    if(!Array.isArray(companion)||!target||typeof text!=='string')return false;
    const clean=text.trim();
    if(!clean||uncertain.test(clean)||nonEnglishUncertainty.test(clean)||quoted.test(clean)||/[\n;!?]|[.!?]\s+\S/u.test(clean))return false;
    // The evidence companion covers only one observation, not a sentence
    // containing multiple propositions. A different action cannot establish
    // an embedded or coordinated allegation. Hold ambiguous clause boundaries
    // rather than splitting a source or treating sentence-level novelty as proof.
    if(/[,：:，、；()\[\]{}—–]|\s-\s|\b(?:and|or|nor|but|yet|so|then|while|whilst|when|where|whereas|before|after|because|since|although|though|unless|until|once|which|who|whom|whose|that|whether|as)\b/iu.test(clean))return false;
    const sentence=' '+canonical(clean)+' ';
    if(matches.some(r=>{const prior=terms(r.claimVariant);return sentence.includes(' '+canonical(r.claimVariant)+' ')||[...terms(clean)].filter(t=>!prior.has(t)).length<2;}))return false;
    const actions=[...clean.matchAll(/\b(?:opens?|opened|closes?|closed|pockets?|pocketed|places?|placed|puts?|put|hands?|handed|counts?|counted|finds?|found|removes?|removed|takes?|took|walks?|walked|enters?|entered|leaves?|left|picks? up|picked up|sets? down|set down)\b/giu)];
    if(actions.length!==1||!clean.slice(0,actions[0].index).trim())return false;
    // A conclusion about guilt/knowledge is not a concrete observed action.
    if(/\b(?:steals?|stole|stolen|theft|guilty|proved|proven|confirmed|knows?|knew|realizes?|realized)\b/iu.test(clean))return false;
    const relevant=companion.filter(e=>e?.targetPath===target);
    if(relevant.length!==1)return false;
    const e=relevant[0];
    if(!['observed','confirmed'].includes(e.basis)||!Array.isArray(e.rumorIds)||!matches.every(m=>e.rumorIds.includes(m.rumorId))
      ||e.rumorIds.some(id=>!matches.some(m=>m.rumorId===id))||!Array.isArray(e.sourceRefs)||e.sourceRefs.length!==1
      ||typeof e.quote!=='string'||e.quote.trim()!==clean||e.evidenceProposition!==clean)return false;
    const source=sources[e.sourceRefs[0]];
    return source?.narration===true&&source.text.trim()===clean;
}
// Explicit single-clause attribution only, exact rumor claim after marker.
// Avoid accepting appended facts, speculation-as-fact or hidden knowledge.
function attributed(text,matches) {
    if(typeof text!=='string')return false;
    const m=text.trim().match(/^(?:people|locals|students|residents|townspeople|villagers)\s+(?:say|claim|whisper|believe|deny)\s+(?:that\s+)?(.+)$/iu);
    if(!m||/[\n;!?]|[.!?]\s+\S/u.test(m[1]))return false;
    return matches.some(r=>canonical(m[1])===canonical(r.claimVariant));
}
export function createRumorGuard({controls,profileId,notebook,sources={},historical=false}={}) {
    const records=(Array.isArray(controls?.exposureLedger)?controls.exposureLedger:[]).filter(e=>(historical||e?.profileId===profileId)&&typeof e.claimVariant==='string'&&e.claimVariant&&e.rumorId);
    const unique=[...new Map(records.map(r=>[JSON.stringify([r.rumorId,normalizeClaim(r.claimVariant)]),r])).values()];
    const safe=unique.length?makePrivateProjectionFilter(notebook):()=>false;
    const match=text=>unique.filter(r=>claimMatches(r.claimVariant,text));
    return {
        active:unique.length>0,
        // Text already present in the reader context only. Never introduce
        // a newly generated or private claim into an unrelated reader prompt.
        prompt(context,{historical=false,allowCompanion=true}={}) {
            if(!unique.length)return '';
            if(historical)return header;
            const relevant=match(context);let out=header,count=0;
            for(const r of relevant) {
                if(count>=MAX_CLAIMS)break;
                if(!safe(r.claimVariant)||!(' '+canonical(context)+' ').includes(' '+canonical(r.claimVariant)+' '))continue;
                const line=JSON.stringify({rumorId:r.rumorId,claim:r.claimVariant})+'\n';
                if(bytes(out+line)>MAX_CONTEXT_BYTES)continue;
                out+=line;count++;
            }
            if(!relevant.length)return '';
            return out+(count&&allowCompanion?'Optional rumorEvidence entries for matching text: targetPath, rumorIds, basis, sourceRefs (M#), quote, evidenceProposition.\n':'');
        },
        inspect({text='',before='',kind='fact',target='',companion=[]}={}) {
            const priorMatches=match(before);
            const matches=[...new Map([...match(text),...priorMatches].map(r=>[JSON.stringify([r.rumorId,r.claimVariant]),r])).values()];
            if(!matches.length)return {ok:true,reason:'unrelated'};
            // Destructive/status/knowledge writes require a distinct domain
            // evidence contract; this checkpoint conservatively holds them.
            if(kind==='social'&&!priorMatches.length&&attributed(text,matches))return {ok:true,reason:'attributed-talk'};
            if(['fact','social'].includes(kind)&&!priorMatches.length&&directAssertion(text,companion,matches,sources,target))return {ok:true,reason:'direct-narration'};
            return {ok:false,reason:'Rumor-related assertion lacked independently grounded support.'};
        }
    };
}
export function readerNarrativeSources(messages=[]) {
    return Object.fromEntries(messages.map((m,i)=>['M'+(i+1),{text:typeof m?.mes==='string'?m.mes:'',narration:m?.is_user===false&&!m?.is_system}]));
}
