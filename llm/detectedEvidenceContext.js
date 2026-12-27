// Shared source authority for automatic detected plans. A model quote locates
// evidence; the containing proposition, not model-chosen clip, governs it.
// Conservative bounded parsing: unclear compound/report contexts hold rather
// than invent a date. No host state or LLM requests here.
export const normalizeEvidence = value => String(value||'').normalize('NFKC').toLowerCase().replace(/[’‘]/g,"'").replace(/\s+/g,' ').trim();
const normalize=normalizeEvidence;
const abbreviations=/\b(?:mr|mrs|ms|dr|prof|st|sr|jr|e\.g|i\.e|vs|etc|jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec)\.$/i;
const closeMarks=/["'”’»）)\]]/;
function propositionSpans(text){
    const result=[];let start=0;
    for(let i=0;i<text.length;i++){
        const c=text[i];
        // A contrasting named subject can introduce a genuinely independent
        // proposition, but do not split a governing if-clause or a pronoun
        // correction from the action it qualifies.
        if(c===','&&/^,\s*(?:but|whereas|while)\s+(?!(?:i|we|he|she|they|it|you|not)\b)[\p{L}][\p{L}'-]*(?:\s+[\p{L}][\p{L}'-]*){0,2}\s+(?:will|shall|won't|would|wouldn't|can|can't|cannot|is|was|said|denied|plans?|intends?)\b/u.test(text.slice(i))&&
            !/\b(?:if|unless|provided|assuming|in case)\b/.test(text.slice(start,i))){
            result.push({start,end:i+1});start=i+1;
            while(start<text.length&&/\s/.test(text[start]))start++;
            i=start-1;continue;
        }
        if(!'.!?;。！？；'.includes(c))continue;
        if(c==='.'&&(/\d/.test(text[i-1]||'')&&/\d/.test(text[i+1]||'')||abbreviations.test(text.slice(Math.max(start,i-12),i+1))))continue;
        let end=i+1;
        while(end<text.length&&closeMarks.test(text[end]))end++;
        // Punctuation within a quote followed by attribution belongs to the
        // same proposition, not an independent sentence.
        if(end>i+1&&/^\s*[, ]*\s*(?:said|says|replied|asked|whispered|called|answered|declared|promised)\b/.test(text.slice(end)))continue;
        if(end<text.length&&!/\s/.test(text[end])&&!/[。！？；]/.test(c))continue;
        result.push({start,end});start=end;
        while(start<text.length&&/\s/.test(text[start]))start++;
        i=start-1;
    }
    if(start<text.length)result.push({start,end:text.length});
    return result;
}
const temporalCorrection=/^\s*[,;.!?]*\s*(?:actually|rather|make that|instead|i mean|but not|not tomorrow|not today)\b/;
// A conditional/granted premise or denial in the governing proposition must
// not be clipped by model evidence. A narrow timing-only negation is not a
// denial of the obligation itself.
export function actionPolarity(text){
    return normalize(text).replace(/\bnot (?:today|tomorrow|tonight)[,; ]+(?:but\s+)?(?=(?:today|tomorrow|tonight|the day after|day after tomorrow|next\s+|on\s+))/g,'');
}
const conditional=/\b(?:if|unless|provided(?: that)?|assuming(?: that)?|on condition that|in case|only if|subject to|contingent (?:on|upon)|maybe|might|could|perhaps|hypothetical|imagine|suppose|wish)\b/i;
const negation=/\b(?:not|never|no longer|cancel(?:led|ed|s)?|called off|abandon(?:ed|s)?|won't|wouldn't|can't|cannot|didn't|decided against|den(?:y|ies|ied|ying)|refut(?:e|es|ed)|disput(?:e|es|ed)|retract(?:s|ed)?|disavow(?:s|ed)?|false(?:ly)? (?:claim|claimed|said)|no intention of)\b/i;
const speculativeReport=/\b(?:rumou?r(?:ed|s)?|alleg(?:e|es|ed)|speculat(?:e|es|ed)|wonder(?:s|ed)|fantasiz(?:e|es|ed)|dream(?:s|ed|t)|(?:pretend|pretended)(?: that| to))\b/i;
const timingCondition=/\b(?:when|whenever|once|depending on|after (?:the|a|an)\s+[^,.!?;]{1,80})\b/i;
const historicalCue=/\b(?:flashback|recollect(?:ed|ion)?|recall(?:ed|s|ing)?|remember(?:ed|s|ing)?|previously|earlier that (?:day|week|month|year)|(?:days?|weeks?|months?|years?) ago|yesterday|last (?:night|week|month|year)|at the time|back then|in the past|had (?:said|promised|told|planned)|used to)\b/i;
const currentReset=/^\s*(?:back (?:to|in) the present|in the present|nowadays|present day|current day|back to today)\b/i;

// Extract a leading dated speech/scene frame, not an arbitrary date elsewhere
// in a sentence. Calendar validation is performed by the caller. The date
// may be custom; require a full year before trusting it.
const fullYear=/\b(?:year\s*-?\d+|\d{3,6}|\d+\s*(?:bc|bce|ad|ce))\b/i;
const datedPrefix=/^\s*(?:(?:on|back on|as of|dated|date:|scene date:|flashback(?: to)?[: ]*)\s+)?([^!?;]{1,100}?(?:\byear\s*-?\d{1,6}\b|\b\d{3,6}(?:\s*(?:bc|bce|ad|ce))?\b|\b\d{1,2}\s*(?:bc|bce|ad|ce)\b))\s*(?:[, :]\s*|\s*[–—-]\s*)/i;
const dateShape=/\d/;
function leadingDate(text){
    // Numeric full dates include an ISO year before the month/day.
    const numeric=text.match(/^\s*(?:(?:on|back on|as of)\s+)?(\d{4}-\d{1,2}-\d{1,2}|\d{1,2}[/.\-]\d{1,2}[/.\-]\d{2,4})\s*[, :]\s*/i);
    if(numeric)return {value:numeric[1],length:numeric[0].length};
    const m=text.match(datedPrefix);
    if(!m||!fullYear.test(m[1])||!dateShape.test(m[1]))return null;
    // Do not reinterpret any narrative containing an arbitrary four-digit
    // number as a heading. Require a date-shaped leading phrase.
    if(!/^(?:(?:[\p{L}][\p{L}\s-]{0,32}\s+\d{1,3}(?:st|nd|rd|th)?|\d{1,3}(?:st|nd|rd|th)?\s+(?:of\s+)?[\p{L}][\p{L}\s-]{0,32})[, ]+)(?:year\s+-?\d{1,6}|\d{3,6}(?:\s*(?:bc|bce|ad|ce))?|\d{1,2}\s*(?:bc|bce|ad|ce))$/iu.test(m[1].trim()))return null;
    return {value:m[1],length:m[0].length};
}

export const splitDetectedPropositions=value=>{const text=normalize(value);return propositionSpans(text).map(s=>text.slice(s.start,s.end));};

export function findDetectedEvidenceContexts(messages,rawQuote){
    const quote=normalize(rawQuote);
    if(!quote||!Array.isArray(messages))return [];
    const result=[];
    for(let i=0;i<messages.length;i++){
        const message=messages[i], text=normalize(message?.mes);
        const spans=propositionSpans(text);
        for(let at=text.indexOf(quote);at>=0;at=text.indexOf(quote,at+quote.length)){
            // Match word boundaries, not snippets inside a larger word.
            if((/[\p{L}\p{N}]/u.test(quote[0])&&/[\p{L}\p{N}]/u.test(text[at-1]||''))||
               (/[\p{L}\p{N}]/u.test(quote.at(-1))&&/[\p{L}\p{N}]/u.test(text[at+quote.length]||'')))continue;
            const ending=at+quote.length;
            const first=spans.findIndex(s=>s.start<=at&&at<s.end);
            const last=spans.findLastIndex(s=>s.start<ending&&ending<=s.end);
            if(first<0||last<first)continue;
            const start=spans[first].start,end=spans[last].end;
            const span=text.slice(start,end),prefix=text.slice(start,at),suffix=text.slice(ending,end);
            const next=spans[last+1]?text.slice(spans[last+1].start,spans[last+1].end):'';
            const header=String(message?.mes||'').match(/^\s*(?:\[\s*)?(?:date|scene date)\s*:\s*([^\n\]]+)(?:\]|\n)/i);
            const headerText=header?normalize(header[0]):'';
            const withoutHeader=headerText&&start===0&&span.startsWith(headerText)?span.slice(headerText.length).trim():span;
            const frame=leadingDate(withoutHeader);
            // A valid leading frame belongs to this proposition. Body timing
            // is parsed separately to avoid intersecting the speech date with
            // the appointment date. A full header remains message-wide.
            const anchorText=frame?.value||(header?header[1].trim():null);
            const body=frame?withoutHeader.slice(frame.length):withoutHeader;
            const governing=actionPolarity(body);
            const clippedTimingCondition=timingCondition.test(prefix)||timingCondition.test(suffix);
            const rejected=conditional.test(governing)||negation.test(governing)||speculativeReport.test(governing)||clippedTimingCondition;
            // Unsupported historical frames must not fall through to Current
            // Day. A preceding *independent dated action* is not a scene
            // anchor; a flashback marker is. Explicit return-to-present resets.
            let inheritedHistorical=false;
            for(let j=0;j<first;j++){
                const previous=text.slice(spans[j].start,spans[j].end);
                if(currentReset.test(previous))inheritedHistorical=false;
                else if(/^\s*(?:flashback|back then|years? ago|earlier that day|in the past)\b/i.test(previous))inheritedHistorical=true;
            }
            const historical=historicalCue.test(prefix)||historicalCue.test(body)||
                /(?:^|\b)(?:on|back on|as of|during|since)\s+[^,.;]{1,70}\d[^;]*,/.test(prefix)||inheritedHistorical;
            // If the model stopped before a correction we cannot silently
            // change the plan text; retain no precise date. A complete quote
            // that includes a correction remains eligible for the R2 resolver.
            const clippedCorrection=temporalCorrection.test(suffix)||temporalCorrection.test(next);
            result.push({message,i,at,text,span,prefix,suffix,body,anchorText,historical,inheritedHistorical,
                rejected,clippedCorrection,start,end,quote});
        }
    }
    return result;
}
