// Evidence-bound timing for automatic detected NPC plans only. No LLM calendar
// coordinates are authoritative. All offsets use NWST's configured calendar.
import {addDaysToDate, daysBetweenCalendarDates, dayOfYearFor, monthLengthsFor,
    monthNamesFor, parseCurrentCalendarDate, weekdayIndexFromDisplay,
    parseUserDate, configuredDateFormatDMY, resolveCalendarDateElapsedWindow} from '../lib/calendarMath.js?v=1.4.6';

import {findDetectedEvidenceContexts,normalizeEvidence} from './detectedEvidenceContext.js?v=1.4.6';
import {semanticAuthority} from './detectedSemanticAuthority.js?v=1.4.6';
import {isForwardDetectedEvent,detectedEventActor} from './detectedEventValidation.js?v=1.4.6';
const norm=normalizeEvidence;
const escape = s => String(s).replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
const words = ['zero','one','two','three','four','five','six','seven','eight','nine','ten','eleven','twelve','thirteen','fourteen','fifteen','sixteen','seventeen','eighteen','nineteen','twenty'];
const ord = ['','first','second','third','fourth','fifth','sixth','seventh','eighth','ninth','tenth','eleventh','twelfth','thirteenth','fourteenth','fifteenth','sixteenth','seventeenth','eighteenth','nineteenth','twentieth','twenty-first','twenty-second','twenty-third','twenty-fourth','twenty-fifth','twenty-sixth','twenty-seventh','twenty-eighth','twenty-ninth','thirtieth','thirty-first'];
const numPattern = '(?:\\d{1,4}(?:st|nd|rd|th)?|'+[...new Set([...words,...ord.slice(1),'a','an'])].sort((a,b)=>b.length-a.length).join('|')+')';
const number = s => /^\d/.test(s) ? parseInt(s,10) : ['a','an'].includes(s)?1:words.includes(s)?words.indexOf(s):ord.indexOf(s);
const same = (a,b,cfg) => daysBetweenCalendarDates(a,b,cfg) === 0;
function valid(date,cfg) {
    return date && Number.isSafeInteger(date.year) && date.year!==0 && Math.abs(date.year)<=999999 &&
        Number.isSafeInteger(date.month) && Number.isSafeInteger(date.day) && date.day>=1 &&
        date.day<=monthLengthsFor(cfg,date.year)[date.month-1];
}
function monthShift(date,count,cfg) {
    if(!Number.isInteger(count)||count<0||count>1200)return null;
    let next={...date,day:1};
    for(let i=0;i<count;i++)next=addDaysToDate(next,monthLengthsFor(cfg,next.year)[next.month-1],cfg);
    return next;
}
function yearShift(date,count,cfg) {
    if(!Number.isInteger(count)||count<0||count>100)return null;
    let year=date.year;
    for(let i=0;i<count;i++)year=year===-1?1:year+1;
    return {year,month:1,day:1};
}
function windowOf(start,end=start){return {start,end};}
function monthWindow(date,cfg){return windowOf(date,{...date,day:monthLengthsFor(cfg,date.year)[date.month-1]});}
function exactDate(text,year,cfg,dmy) {
    const numeric=parseUserDate(text,dmy,cfg);
    if(valid(numeric,cfg))return numeric;
    return parseCurrentCalendarDate(text,`Year ${year}`,cfg,dmy);
}
function currentContext(day,cfg,dmy) {
    const date=parseCurrentCalendarDate(day?.dateDisplay||'',day?.dateSub||'',cfg,dmy);
    if(!valid(date,cfg)||!Number.isSafeInteger(day?.elapsedStoryDays)||day.elapsedStoryDays<0||
        day.dayCount!==dayOfYearFor(date,cfg))return null;
    return {date,elapsed:day.elapsedStoryDays,weekday:weekdayIndexFromDisplay(day.dateDisplay,cfg)};
}
function fullEvidenceDate(text,cfg,dmy){
    const value=norm(text).replace(/\s+(?:ad|ce)$/,'');
    const direct=parseUserDate(value,dmy,cfg);
    if(valid(direct,cfg)&&(!cfg?.enabled||/^\d{1,4}[/.\-]\d{1,2}[/.\-]/.test(value)))return direct;
    const parsed=parseCurrentCalendarDate(value,'',cfg,dmy);
    if(!valid(parsed,cfg))return null;
    const name=escape(norm(monthNamesFor(cfg,parsed.year)[parsed.month-1]||''));
    if(!name)return null;
    const day='\\d{1,3}(?:st|nd|rd|th)?',yr='(?:year\\s+-?\\d{1,6}|\\d{3,6}|\\d+\\s*(?:bc|bce))';
    const exact=new RegExp('^(?:'+name+'\\s+'+day+'|'+day+'\\s+(?:of\\s+)?'+name+')[, ]+'+yr+'$','iu');
    return exact.test(value)?parsed:null;
}
// An explicit full source date governs relative speech. A historical or
// ambiguous frame cannot fall through to Current Day.
function evidenceAnchor(context,current,cfg,dmy,latest) {
    if(context.frame==='dated' && context.anchorText){
        const text=context.anchorText;
        const full=/\b(?:year\s*-?\d+|\d{3,6}|\d+\s*(?:BC|BCE|AD|CE))\b/i.test(text);
        const date=full?fullEvidenceDate(text,cfg,dmy):null;
        if(!valid(date,cfg))return null;
        const delta=daysBetweenCalendarDates(current.date,date,cfg);
        if(!Number.isInteger(delta)||delta>0)return null;
        const week=cfg?.weekDays?.length||7;
        return {date,elapsed:current.elapsed+delta,weekday:Number.isInteger(current.weekday)?((current.weekday+delta)%week+week)%week:null};
    }
    if(context.frame==='relative_past'&&context.relative){
        const reference=context.relative[4];
        // An exact same-message scene date can ground a relative reported
        // statement even in backlog. Without one, only explicitly today-
        // relative language in a nonhistorical latest scene is supported.
        const base=context.anchorText?fullEvidenceDate(context.anchorText,cfg,dmy):
            latest&&!context.inheritedHistorical&&/^(?:ago|before today)$/.test(reference)?current.date:null;
        if(!valid(base,cfg)||daysBetweenCalendarDates(current.date,base,cfg)>0)return null;
        const n=number(context.relative[2]),k=context.relative[3].startsWith('week')?(cfg?.weekDays?.length||7):1;
        if(!Number.isSafeInteger(n)||n<1||n>10000)return null;
        const date=addDaysToDate(base,-n*k,cfg),delta=daysBetweenCalendarDates(current.date,date,cfg),week=cfg?.weekDays?.length||7;
        if(!valid(date,cfg)||!Number.isInteger(delta))return null;
        return {date,elapsed:current.elapsed+delta,weekday:Number.isInteger(current.weekday)?((current.weekday+delta)%week+week)%week:null};
    }
    return context.frame==='present'&&latest&&!context.historical?current:null;
}
// Parse admitted language, not the generated date. The model can identify an
// exact timing clause but unsupported interpretations are kept narratively timed.
function interpret(text,anchor,cfg,dmy) {
    let t=norm(text);
    // Explicit self-correction overrides earlier timing; do not discard a
    // cancellation of the actual action (that is checked by the plan guard).
    const corrections=t.split(/\b(?:actually[, ]+|rather[, ]+|make that\s+|instead[, ]+|i mean[, ]+)/);
    if(corrections.length>1)t=corrections.at(-1);
    t=t.replace(/\bnot (?:the day after tomorrow|tomorrow|today|tonight)[,; ]+\s*(?:but\s+)?/g,'');
    if(/\b(?:if|unless|whenever|when|provided|depending|once)\b/.test(t))return null;
    if(/\b(?:around|approximately|roughly|about|probably|maybe|perhaps|early|mid|late|toward the end)\b/.test(t)){
        // Preserve a directly stated broad period, but do not guess how many
        // days "around the 15th" or "late" encompasses.
        const broad=t.match(/\b(?:next month|(?:the )?month after next|next year|next week)\b/g);
        if(broad?.length===1&&!/\b(?:tomorrow|today|tonight)\b/.test(t))t=broad[0];else return null;
    }
    const base=anchor?.date;
    const candidates=[];
    const add=(range,match)=>{if(range&&valid(range.start,cfg)&&valid(range.end,cfg))candidates.push({range,match});};
    const dayMatches=t.matchAll(/\b(?:the day after tomorrow|day after tomorrow|the day after(?=\s*(?:[.,;!?]|$))|tomorrow|today|tonight)\b/g);
    if(base)for(const dayMatch of dayMatches){
        const offset=dayMatch[0].includes('after')?2:dayMatch[0]==='tomorrow'?1:0;
        add(windowOf(addDaysToDate(base,offset,cfg)),dayMatch[0]);
    }
    if(base){
        const dur=new RegExp('\\b(?:in|within) ('+numPattern+')(?:\\s*(?:or|to|[-–])\\s*('+numPattern+'))?\\s+(days?|weeks?|months?|years?)(?:\\s+from now)?\\b','g');
        for(const m of t.matchAll(dur)){
            const a=number(m[1]),b=m[2]?number(m[2]):a;
            if(a<0||b<a||b>10000)continue;
            const shift=n=>{
                if(m[3].startsWith('month')){const dst=monthShift(base,n,cfg);return dst&&{...dst,day:Math.min(base.day,monthLengthsFor(cfg,dst.year)[dst.month-1])};}
                if(m[3].startsWith('year')){const dst=yearShift(base,n,cfg);return dst&&valid({...dst,month:base.month,day:base.day},cfg)?{...dst,month:base.month,day:base.day}:null;}
                return addDaysToDate(base,n*(m[3].startsWith('week')?(cfg?.weekDays?.length||7):1),cfg);
            };
            add(windowOf(/^within/.test(m[0])?base:shift(a),shift(b)),m[0]);
        }
        const fromNow=new RegExp('\\b('+numPattern+')(?:\\s*(?:or|to|[-–])\\s*('+numPattern+'))?\\s+(days?|weeks?) from now\\b','g');
        for(const m of t.matchAll(fromNow)){
            if(t.slice(Math.max(0,m.index-3),m.index)==='in ')continue;
            const a=number(m[1]),b=m[2]?number(m[2]):a,k=m[3].startsWith('week')?(cfg?.weekDays?.length||7):1;
            if(a>=0&&b>=a&&b<=10000)add(windowOf(addDaysToDate(base,a*k,cfg),addDaysToDate(base,b*k,cfg)),m[0]);
        }
        const month=t.match(/\b(?:next month|(?:the )?month after next)\b/);
        if(month){
            const target=monthShift(base,month[0].includes('after next')?2:1,cfg);
            const suffix=t.slice(month.index+month[0].length);
            const day=suffix.match(new RegExp('^\\s*[,;]?\\s*(?:on\\s+)?(?:the\\s+)?('+numPattern+')(?:\\s*(?:or|to|[-–])\\s*(?:the\\s+)?('+numPattern+'))?\\b')) ||
                t.slice(0,month.index).match(new RegExp('\\b('+numPattern+')\\s+(?:of\\s+)?(?:the\\s+)?$'));
            if(day){const n=number(day[1]),end=day[2]?number(day[2]):n;if(valid({...target,day:n},cfg)&&valid({...target,day:end},cfg)&&end>=n)add(windowOf({...target,day:n},{...target,day:end}),month[0]);else return null;}
            else add(monthWindow(target,cfg),month[0]);
        }
        const nextYear=t.match(/\bnext year\b/);
        if(nextYear){const y=yearShift(base,1,cfg),lengths=monthLengthsFor(cfg,y.year);add(windowOf(y,{year:y.year,month:lengths.length,day:lengths.at(-1)}),nextYear[0]);}
        if(/\bnext week\b/.test(t)&&Number.isInteger(anchor.weekday)){
            const k=cfg?.weekDays?.length||7, d=addDaysToDate(base,k-anchor.weekday,cfg);
            add(windowOf(d,addDaysToDate(d,k-1,cfg)),'next week');
        }
        if(Number.isInteger(anchor.weekday)){
            const names=cfg?.weekDays?.length?cfg.weekDays:['Monday','Tuesday','Wednesday','Thursday','Friday','Saturday','Sunday'];
            for(let i=0;i<names.length;i++){
                const m=t.match(new RegExp('\\b(?:next|on|this)\\s+'+escape(norm(names[i]))+'\\b'));
                if(m){const delta=(i-anchor.weekday+names.length)%names.length;if(!delta&&!m[0].startsWith('next '))return null;add(windowOf(addDaysToDate(base,delta||names.length,cfg)),m[0]);}
                else if((corrections.length>1&&new RegExp('^'+escape(norm(names[i]))+'\\b').test(t)) || new RegExp('\\b'+escape(norm(names[i]))+'(?=\\s*(?:[.,;!?]|$))').test(t)){
                    const delta=(i-anchor.weekday+names.length)%names.length;add(windowOf(addDaysToDate(base,delta||names.length,cfg)),names[i]);
                }
            }
        }
    }
    // Explicit full numeric or named dates, plus month/day references whose
    // year is anchored. Match configured month names, never host wall clock.
    for(const m of t.matchAll(/\b(?:\d{4}-\d{1,2}-\d{1,2}|\d{1,2}[/.\-]\d{1,2}[/.\-]\d{2,4})\b/g)){
        const date=exactDate(m[0],base?.year,cfg,dmy);if(!valid(date,cfg))return null;add(windowOf(date),m[0]);
    }
    const namedYear=base?(/\bnext year\b/.test(t)?yearShift(base,1,cfg).year:/\b(?:next month|month after next)\b/.test(t)?monthShift(base,/\bmonth after next\b/.test(t)?2:1,cfg).year:base.year):null;
    const names=monthNamesFor(cfg,namedYear||1);
    for(const name of names){
        const n=escape(norm(name));
        const pattern=new RegExp('(?<![\\p{L}])(?:'+n+'\\s+('+numPattern+')|('+numPattern+')\\s+(?:of\\s+)?'+n+')(?:[, ]+(year\\s+-?\\d{1,6}|\\d{3,6}|\\d+\\s*(?:bc|bce|ad|ce)))?(?![\\p{L}])','giu');
        for(const m of t.matchAll(pattern)){
            if(!m[3]&&!base)continue;
            const value=number(m[1]||m[2]);
            const date=exactDate(name+' '+value+(m[3]?', '+m[3]:''),namedYear,cfg,dmy);
            if(!valid(date,cfg))return null;
            if(!m[3]&&daysBetweenCalendarDates(base,date,cfg)<0)return null;
            const tail=t.slice(m.index+m[0].length).match(new RegExp('^\\s*(?:[-–]|to|or)\\s*(?:the\\s+)?('+numPattern+')\\b'));
            const end=tail?{...date,day:number(tail[1])}:date;
            if(!valid(end,cfg)||daysBetweenCalendarDates(date,end,cfg)<0)return null;
            add(windowOf(date,end),m[0]);
        }
    }
    if(!candidates.length)return null;
    // Intersect compatible evidence (month refined by date, duration refined
    // by an explicit matching day); contradictions have no precise schedule.
    let {start,end}=candidates[0].range;
    for(const {range} of candidates.slice(1)){
        if(daysBetweenCalendarDates(start,range.start,cfg)>0)start=range.start;
        if(daysBetweenCalendarDates(range.end,end,cfg)>0)end=range.end;
    }
    return daysBetweenCalendarDates(start,end,cfg)>=0?{start,end}:null;
}

export const detectedTimingContextSignature=(day,cfg)=>JSON.stringify([day,cfg,configuredDateFormatDMY()]);

export const DETECTED_TIMING_PROMPT = 'For detected NPC plans only, return semanticAuthority {"proposition":"verbatim complete source proposition including speaker, conditions, speech-time frame and corrections; never clip governing clauses", "actor":"named committing actor", "actuality":"asserted|conditional|question|conjecture|denial|hypothetical|unresolved", "frame":"present|dated|relative_past|absolute_target|unresolved", "frameEvidence":"exact source date, relative past phrase, or explicit full target date; empty for present/unresolved"}. Asserted means an actual unfulfilled commitment, not prediction, question, joke, quotation of another person, or speculation. Present requires established current narrative frame, not merely latest message; use unresolved when uncertain. For conditional plans preserve the complete condition verbatim in description and futureEvidence, and leave timing conditional. Quote the action in futureEvidence, which must occur within the complete proposition. Return temporalEvidence {"expression":"exact captured timing clause, including corrections and specific days", "kind":"relative|calendar|explicit|window|conditional|unresolved"}. Use absolute_target only for an explicit complete calendar target date independent of speech time; use dated for a full speech/scene date and relative_past for a source-grounded past reference. Do not calculate scheduledDate for detected plans. Missing or unrecognized authority must cause abstention. Generated Events retain normal scheduling instructions.';

export function resolveDetectedEventTiming(event,messages,day,cfg,dmy=configuredDateFormatDMY(),{historical=false}={}) {
    // Discard every model-supplied date, elapsed coordinate or resolution flag.
    const out={...event,detectedAuthorityVersion:1,scheduledDate:null,scheduledElapsedStart:null,scheduledElapsedEnd:null,detectedTimingResolved:false,tier:'undetermined'};
    if(event?.tier==='persistent')return {...out,tier:'persistent'};
    const current=currentContext(day,cfg,dmy);
    if(!current||!Array.isArray(messages)||!isForwardDetectedEvent(event,messages))return out;
    const quote=norm(event.futureEvidence);
    if(!quote)return out;
    const context=semanticAuthority(event,messages,detectedEventActor(event));
    if(!context||context.conditional||context.clippedCorrection||context.frame==='unresolved')return out;
    const anchor=evidenceAnchor(context,current,cfg,dmy,!historical&&context.i===messages.length-1);
    // The quote is merely a locator. Resolve the containing proposition,
    // preserving date refinements and qualifiers omitted by a clipped quote.
    const extracted=event.temporalEvidence;
    if(extracted!=null && (typeof extracted!=='object'||Array.isArray(extracted)||
        typeof extracted.expression!=='string'||!['relative','calendar','explicit','window','conditional','unresolved'].includes(extracted.kind)||
        (!norm(extracted.expression)&&!['conditional','unresolved'].includes(extracted.kind))||
        (extracted.expression&&!norm(context.authority.proposition).includes(norm(extracted.expression)))))return out;
    if(['conditional','unresolved'].includes(extracted?.kind))return out;
    if(!anchor && context.frame!=='absolute_target')return out;
    if(context.frame==='absolute_target'){
        const evidence=context.authority.frameEvidence;
        if(!/\b(?:year\s*-?\d+|\d{3,6}|\d+\s*(?:BC|BCE|AD|CE))\b/i.test(evidence) || !fullEvidenceDate(evidence,cfg,dmy))return out;
        if(/\b(?:tomorrow|today|tonight|next|from now|in \w+ (?:days?|weeks?|months?|years?))\b/i.test(context.body))return out;
    }
    const range=interpret(context.body,anchor,cfg,dmy);
    if(!range)return out;
    const window=resolveCalendarDateElapsedWindow(range.start,range.end,current.date,current.elapsed,cfg);
    if(!window)return out;
    const {start:lo,end:hi}=window;
    if(!Number.isSafeInteger(lo)||!Number.isSafeInteger(hi)||lo<current.elapsed||hi<lo)return out;
    const start=dayOfYearFor(range.start,cfg),end=dayOfYearFor(range.end,cfg);
    // Elapsed coordinates are authoritative. Cyclical labels follow existing
    // Event display format; the stored occurrence window survives later approval.
    return {...out,scheduledDate:start===end&&same(range.start,range.end,cfg)?`Day ${start}`:`Day ${start}-${end}`,
        scheduledElapsedStart:lo,scheduledElapsedEnd:hi,detectedTimingResolved:true,tier:event.tier||'undetermined'};
}
