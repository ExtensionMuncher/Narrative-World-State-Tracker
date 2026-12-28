import {semanticAuthority} from './detectedSemanticAuthority.js?v=1.4.7';
import {findDetectedEvidenceContexts, actionPolarity, normalizeEvidence, splitDetectedPropositions} from './detectedEvidenceContext.js?v=1.4.7';
// Pure, side-effect-free guard for cadence-scanner event proposals.
// Detection intentionally fails closed: a missed proposal can be added later,
// while a recap admitted as a future Event corrupts the event horizon.

const FUTURE_SIGNAL_RE = /(?:\b(?:will|shall|would|going to|plans? to|planned to|intends? to|intended to|promis(?:e|es|ed) to|agrees? to|agreed to|scheduled to|due to|expected to|must|needs? to|later|tomorrow|next|after (?:the|a|an|i|we|he|she|they)|in \d+\s*(?:minutes?|hours?|days?|weeks?|months?)|within \d+\s*(?:minutes?|hours?|days?|weeks?|months?))\b|\b(?:i|we|he|she|they)[’']ll\b)/i;

// Evidence is the authority; generated prose cannot supply missing tense,
// speaker, or action. Conservative lexical proposition matching permits
// paraphrase and explicitly attributed first-person dialogue.
const normalize = normalizeEvidence;
const NEGATED = /\b(?:not|never|no longer|cancel(?:led|ed|s)?|called off|abandon(?:ed|s)?|won't|wouldn't|can't|cannot|didn't|decided against)\b/i;
const HYPOTHETICAL = /\b(?:if|maybe|might|could|perhaps|hypothetical|imagine|suppose|unless|what if|wish)\b/i;
const STOP = new Set('a an the i we you he she they it her him his their my our your me us them to of for in at on by from with and or is are was were be been being will shall would going plan plans intends intend promised promise said say says agreed scheduled due expected must need needs next later tomorrow today tonight week month day after before within soon out something about that this as into up down some one two s ll'.split(' '));
const equivalents = {meeting:'meet',met:'meet',meets:'meet',appointment:'meet',visit:'meet',visits:'meet',visiting:'meet',visited:'meet',call:'call',calling:'call',called:'call',phone:'call',telephone:'call',contact:'call',travel:'travel',travelling:'travel',traveling:'travel',go:'travel',going:'travel',leave:'travel',depart:'travel',return:'return',returning:'return',deliver:'deliver',delivering:'deliver',delivery:'deliver',birthday:'birthday'};
const tokens = v => normalize(v).match(/[\p{L}\p{N}]+/gu)||[];
const terms = v => tokens(v).filter(t=>!STOP.has(t)).map(t=>equivalents[t]||t.replace(/(?:ing|ed|s)$/,'')).filter(t=>t.length>1);
const hasName = (text,name) => (' '+tokens(text).join(' ')+' ').includes(' '+tokens(name).join(' ')+' ');
function actorFor(event) {
    const names=Array.isArray(event.participants)?event.participants.filter(n=>typeof n==='string'&&n.trim()):[];
    const description=normalize(event.description);
    const signal=description.search(FUTURE_SIGNAL_RE);
    return names.find(n=>signal>=0&&hasName(description.slice(0,signal),n)) || names.find(n=>hasName(event.description,n)) || names.find(n=>hasName(event.title,n)) || '';
}
export function detectedEventActor(event){ return (Array.isArray(event?.participants)?event.participants:[]).find(n=>normalize(n)===normalize(event?.semanticAuthority?.actor)) || actorFor(event) || String(event?.evidenceActor||"").trim() || (normalize(event?.description).match(/^(?:[\p{L}]+) (?=(?:will|shall|would|plans?|intends?|agreed|promised|is)\b)/u)?.[0]||"").trim(); }
export function isForwardDetectedEvent(event, messages = null) {
    if (!event || typeof event !== 'object' || (event.participants!=null&&!Array.isArray(event.participants)) || !normalize(event.title) || !normalize(event.description)) return false;
    const quote=normalize(event.futureEvidence);
    const polarity=actionPolarity(quote);
    if (!quote || !FUTURE_SIGNAL_RE.test(quote) || NEGATED.test(polarity) || (HYPOTHETICAL.test(quote) && event.semanticAuthority?.actuality!=='conditional')) return false;
    // Temporal words alone cannot turn a completed action into a plan.
    if(/\b(?:yesterday|last (?:night|week|month|year)|already|completed|finished|had been|was going to)\b/.test(quote))return false;
    const actor=detectedEventActor(event);
    if(event.semanticAuthority?.actuality!=='conditional' && actorFor(event) && normalize(actorFor(event))!==normalize(actor))return false;
    const actorWords=new Set([...tokens(actor),...terms(actor)]);
    const sourceTerms=new Set(terms(quote).filter(t=>!actorWords.has(t)));
    const proposed=terms(event.description).filter(t=>!actorWords.has(t));
    if (!proposed.some(t=>sourceTerms.has(t))) return false;
    // Timing words are checked separately instead of trusting the generated date.
    const time = v => normalize(v).match(/\b(?:tomorrow|tonight|today|next week|next month|next year|in \d+ (?:days?|weeks?|months?))\b/g)||[];
    const sourceTime=time(quote), proposedTime=time(event.description);
    if (sourceTime.length && proposedTime.some(t=>!sourceTime.includes(t))) return false;
    if (!Array.isArray(messages)) return false; // no captured provenance, no authority
    if (!actor) return false;
    const recipientWords=new Set((event.participants||[]).filter(n=>n!==actor).flatMap(tokens));
    const relevant=proposed.filter(t=>!recipientWords.has(t)&&!/^[0-9]+$/.test(t));
    const common=relevant.filter(t=>sourceTerms.has(t));
    if(!common.length || common.length/Math.max(1,relevant.length)<0.6) return false;
    const firstPerson=/\b(?:i|we|my|our)\b/.test(quote);
    const authority=semanticAuthority(event,messages,actor);
    if(!authority)return false;
    const matches=[authority].flatMap(context=>{
        const {message:m,i,text,at,span:around}=context;
        if(context.rejected&&!context.conditional)return [];
        const signal=quote.search(FUTURE_SIGNAL_RE);
        const named=signal>=0 && hasName(quote.slice(0,signal),actor);
        const attributions=around.match(/(?:[\p{L}]+(?: [\p{L}]+){0,2}) (?:said|says|asked|promised|replied|declared|told|announced|answered|whispered)\b/gu)||[];
        const attributed=firstPerson && ((m.is_user&&hasName(m.name,actor)) || attributions.some(t=>hasName(t,actor)));
        if(!named&&!attributed)return [];
        // Other explicitly named participants must be grounded in the same
        // statement/context, not merely somewhere in the chat.
        if((event.participants||[]).some(n=>n!==actor&&!hasName(around,n)&&!(/\b(?:him|her|them)\b/.test(quote)&&attributed)))return [];
        return [{i,at:at+around.indexOf(quote),text}];
    });
    if(!matches.length)return false;
    const last=matches.at(-1);
    const suffix=[last.text.slice(last.at+quote.length),...messages.slice(last.i+1).map(m=>normalize(m.mes))].flatMap(splitDetectedPropositions);
    return !suffix.some(text=>(NEGATED.test(text)||/\b(?:denied|retracted|refuted|disavowed|met|visited|called|delivered|arrived|finished|completed|attended|returned)\b/.test(text)) && hasName(text,actor) && terms(text).some(t=>sourceTerms.has(t)));
}

export function isNarrativeChatMessage(message) {
    if (!message || typeof message !== 'object') return false;
    if (message.is_system && message.extra?.hidden) return false;
    if (message.extra?.display === 'none') return false;

    // Extension-produced analysis can be visible in the chat transcript but
    // is not story canon. Feeding it back to NWST turns tracker speculation,
    // status reports, and internal-thought aids into false plot events.
    const type = String(message.extra?.type || '').trim().toLowerCase();
    if (type && /(?:situational|thinking|memory|summary|tracker|utility)/.test(type)) return false;
    if (message.extra?.isSmallSys === true) return false;
    const model = String(message.extra?.model || '').trim().toLowerCase();
    if (model && /tracker\s*system|situational\s*tracker/.test(model)) return false;
    return typeof message.mes === 'string' && message.mes.trim().length > 0;
}
