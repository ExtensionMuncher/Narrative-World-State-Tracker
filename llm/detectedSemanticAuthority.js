// Positive, source-bound authority for newly detected plans. Model labels are
// necessary, never sufficient: exact governing span and a supported assertion
// shape must corroborate them. Unsupported grammar abstains, not defaults.
import {normalizeEvidence as norm,findDetectedEvidenceContexts} from './detectedEvidenceContext.js?v=1.4.6';
const esc=s=>s.replace(/[.*+?^${\}()|[\]\\]/g,'\\$&');
const comparable=s=>norm(s).replace(/[.!?;。！？；]+$/,'').trim();
const modal="(?:will|shall|(?:is|are) going to|plans? to|intends? to|(?:has |had )?decided to|(?:has |had )?agreed to|(?:has |had )?arranged to|(?:has |had )?promised to|(?:is|are) scheduled to|(?:is|are) due to)";
const first="(?:i|we)(?:'ll| will| shall| (?:am|are) going to| (?:plan|intend|decided|agreed|promised) to)";
const report="(?:said|says|promised|replied|declared|announced|answered|confirmed|stated|whispered|told)";
const relativeFrame=/^(\s*(?:(?:exactly|just)\s+)?([\p{L}\d-]+)\s+(days?|weeks?)\s+(ago|before today|earlier|beforehand|previously)\s*[, :–—-]\s*)/u;
export function semanticAuthority(event,messages,actor){
    const a=event?.semanticAuthority;
    if(!a||typeof a!=='object'||Array.isArray(a)||typeof a.proposition!=='string'||!a.proposition.trim()||
       typeof a.actor!=='string'||norm(a.actor)!==norm(actor)||!['asserted','conditional'].includes(a.actuality)||
       !['present','dated','relative_past','absolute_target','unresolved'].includes(a.frame)||
       typeof a.frameEvidence!=='string'||!Array.isArray(messages))return null;
    const q=norm(event.futureEvidence),p=norm(a.proposition);
    if(!q||!p.includes(q))return null;
    // Use the full declared proposition to identify one exact source span.
    // This forbids a clipped main clause from silently bypassing its governor.
    const matches=findDetectedEvidenceContexts(messages,p).filter(c=>comparable(c.span)===comparable(p));
    if(matches.length!==1)return null;
    const c=matches[0];
    const relative=c.body.match(relativeFrame);
    const partialDate=!c.anchorText&&!relative?c.body.match(/^on\s+[^,.;]{1,45}\d{1,2}\s*,\s*/u):null;
    const body=(relative?c.body.slice(relative[0].length):partialDate?c.body.slice(partialDate[0].length):c.body).trim().replace(/^(?:but|whereas|while)\s+/,'');
    const name=esc(norm(actor));
    const direct=new RegExp('^'+name+'\\s+'+modal+'\\b','u');
    const speech=new RegExp('^'+name+'\\s+'+report+'(?:\\s+(?:that|to [\\p{L} ]+?))?\\s*[, :]*\\s*["\']?'+first+'\\b','u');
    const indirect=new RegExp('^'+name+'\\s+'+report+'\\s+(?:that\\s+)?(?:he|she|they|'+name+')\\s+(?:'+modal+'|would)\\b','u');
    const own=new RegExp('^["\']?'+first+'\\b','u');
    const trailing=new RegExp('^["\']?'+first+'\\b[\\s\\S]*?["\']?[, ]+'+name+'\\s+'+report+'\\s*[.!?;]*$','u');
    const user=!!c.message?.is_user&&norm(c.message.name)===norm(actor);
    const supports=t=>{
        if(direct.test(t)||indirect.test(t)||(user&&own.test(t))||trailing.test(t))return true;
        if(!speech.test(t))return false;
        // A quoted undertaking with trailing narrative commentary is not
        // the simple assertion shape. The semantic label cannot override it.
        const quoted=t.match(/["“][\s\S]*["”]/u);
        if(quoted&&!/^[\s.!?;]*$/.test(t.slice(quoted.index+quoted[0].length)))return false;
        return true;
    };
    const question=/[?？]["'”’]*$/.test(body);
    // Full conditional proposals are allowed only when the condition is
    // retained in the supplied public description, not a clipped assertion.
    const clause=body.match(/^(?:if|unless|provided(?: that)?|assuming(?: that)?|in the event(?: that)?|should)\b[^,]+,\s*(.+)$/u);
    const suffix=body.match(/^(.+?)[, ]+(?:if|unless|provided(?: that)?|assuming(?: that)?|in the event(?: that)?|should|when|once)\b.+$/u);
    const conditionalShape=Boolean(clause&&supports(clause[1])||suffix&&supports(suffix[1]));
    if(a.actuality==='conditional'){
        if(question||comparable(q)!==comparable(p)||comparable(event.description)!==comparable(p)||!conditionalShape)return null;
        return {...c,body,authority:a,frame:'unresolved',conditional:true};
    }
    if(question||c.rejected||((clause||suffix)&&conditionalShape&&!/\b(?:when|once)\b/.test(body))||!supports(body))return null;
    // Only the source can authorize a frame. A label alone cannot make
    // historical narration current. Relative "earlier" lacks a reference;
    // the calendar resolver can use only explicitly today-relative anchors.
    const frameText=norm(a.frameEvidence);
    if(a.frame==='dated' && (relative||!c.anchorText||frameText!==norm(c.anchorText)))return null;
    if(a.frame==='relative_past' && (!relative||frameText!==norm(relative[0].replace(/[, :–—-]+$/,'').trim())))return null;
    if(a.frame==='present' && (c.anchorText||relative||partialDate||c.historical||frameText!==''))return null;
    if(a.frame==='absolute_target' && (!frameText||!body.includes(frameText)||c.anchorText||relative))return null;
    return {...c,body,authority:a,relative,frame:a.frame,conditional:false};
}
