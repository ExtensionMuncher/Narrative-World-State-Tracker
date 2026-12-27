// Shared conservative automatic admission boundary. Legacy roster text is
// display prose, not a list of arbitrary entity IDs. Explicit user-created
// characters remain authoritative, including unnamed recurring individuals.
const pairs={'(':')','[':']','{':'}','（':'）','【':'】','「':'」','『':'』','“':'”','"':'"'};
const ends=new Set(Object.values(pairs));
export function splitMemberText(value){
    if(typeof value!=='string')return [];
    const rows=[];let stack=[],start=0,bad=false;
    for(let i=0;i<value.length;i++){
        const c=value[i],top=stack.at(-1);
        if(c===top)stack.pop();
        else if(top==='"'||top==='”'||top==='」'||top==='』')continue;
        else if(pairs[c])stack.push(pairs[c]);
        else if(ends.has(c))bad=true;
        else if((c===','||c==='，'||c==='、')&&!stack.length){
            const raw=value.slice(start,i).trim();if(raw)rows.push({raw,balanced:!bad});start=i+1;bad=false;
        }
    }
    const raw=value.slice(start).trim();if(raw)rows.push({raw,balanced:!bad&&!stack.length});
    return rows;
}
// Positive name-like shape plus structural holds and grammatical collective
// indicators; not a claim to recognize all languages or arbitrary prose.
const descriptor=/^(?:a|an|the|some|several|many|few|all|various|multiple|other|unknown|unnamed|unidentified|anonymous|passing|random|nearby|local|remaining|unresolved|nobody|someone|everyone|narrator|assistant|user|system|you|me)\b/iu;
const collective=/\b(?:people|persons|friends|accomplices|operatives|servants|pedestrians|dockworkers|members|staff|guards|students|workers|residents|civilians|bystanders|crowd|group|team|committee|council|organization|association|family|collective|police|company|guild|syndicate|corporation|department|school|club|etc)\b/iu;
// A bare occupation or description of one anonymous person is not a
// positive identity anchor, even when a model capitalizes it.
const roleOnly=/^(?:(?:masked|hooded|tall|short|young|old|older|elderly|armed|unarmed|unknown|unnamed)\s+)*(?:guard|sentry|servant|operative|accomplice|pedestrian|bystander|dockworker|worker|resident|stranger|person|man|woman|boy|girl|child|guy|courier|merchant|shopkeeper|waiter|customer|officer)(?:\s*\d+)?$/iu;
const linkWords=/\b(?:and|or|of|with|including|among|potentially|possibly)\b/iu;
export function clearlyNonIndividual(label){
    if(typeof label!=='string'||!label.trim())return true;
    const parsed=splitMemberText(label);
    return parsed.length!==1||!parsed[0].balanced||(descriptor.test(label.trim())&&!/^A(?:$|\s+[^\p{Script=Latin}\p{Script=Cyrillic}\p{Script=Greek}])/u.test(label.trim()))||collective.test(label)||roleOnly.test(label.trim())||linkWords.test(label);
}
export function automaticIndividual(label){
    if(typeof label!=='string'||!label.trim()||label.length>160||clearlyNonIndividual(label))return false;
    // A positive lexical name shape, not a mere nonempty string. Allow
    // honorific punctuation, digits in identifiers and uncased scripts.
    const n=label.trim().normalize('NFKC');
    if(!/^[\p{L}\p{N}\p{M}][\p{L}\p{N}\p{M} .’'\-·!]*$/u.test(n)||! /\p{L}/u.test(n))return false;
    if(/\p{Ll}/u.test(n)&&! /\p{Lu}/u.test(n)&&! /[^\p{Script=Latin}\p{Script=Cyrillic}\p{Script=Greek}\p{N}\p{M}\p{P}\p{Z}]/u.test(n))return false;
    return true;
}
export function rosterLabels(value){
    return splitMemberText(value).flatMap(({raw,balanced})=>{
        if(!balanced)return [];
        // Parenthetical status annotations belong to roster prose, not names.
        const name=raw.replace(/\s*[（(][\s\S]*[）)]\s*$/u,'').trim();
        return name&&name.length<=160?[name]:[];
    });
}

// Lexical suggestions are display-only, never admission authority.
export function individualMemberLabels(value){return rosterLabels(value).filter(automaticIndividual);}
