// Dedicated rumor response validator. Pure, no request dispatch or host access.
// Structural violations reject the entire response; factual escalation is
// deliberately not applied by this layer.
import { SCOPES, TRUTH, PERSISTENCE, normalizeClaim } from '../data/rumorSchema.js?v=1.4.7';
const definitions = {
    create: { required:['op','scope','audienceLabel','communityIds','locationLabel','claim','summary','persistence','initialHeat','initialCredibility','originKind','sourceRefs','note'], optional:[] },
    update: { required:['op','id','heatDelta','credibilityDelta','truthProposal','sourceRefs','evidenceKind','evidenceProposition','note'], optional:['claim','summary'] },
    spread: { required:['op','id','audienceLabel','addCommunityIds','heatDelta','sourceRefs','evidenceKind','note'], optional:['locationLabel','scope'] },
    revive: { required:['op','id','heatDelta','sourceRefs','evidenceKind','evidenceProposition','note'], optional:[] }
};
const object = x=>x && typeof x==='object'&&!Array.isArray(x);
function check(condition,reason){if(!condition)throw Object.assign(new Error('Invalid rumor response: '+reason),{code:'NWST_RUMOR_RESPONSE_INVALID',reason});}
const string=(x,max,empty=false)=>typeof x==='string'&&(empty||!!x.trim())&&x.length<=max;
const bounded=(x,min,max)=>typeof x==='number'&&Number.isFinite(x)&&x>=min&&x<=max;
function array(x,max,allowed){return Array.isArray(x)&&x.length<=max&&new Set(x).size===x.length&&x.every(y=>typeof y==='string'&&allowed.has(y));}
export function parseRumorResponse(raw,contract) {
    check(typeof raw==='string' && new TextEncoder().encode(raw).length<=10000,'empty or oversized output');
    // Accept the same complete JSON fence that other NWST generators accept.
    // Do not extract arbitrary objects from prose, repair invalid JSON, or
    // relax any of the operation, source, capacity, or privacy constraints.
    let json=raw.trim();
    const fence=json.match(/^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*```$/i);
    if(fence)json=fence[1].trim();
    let obj;
    try {obj=JSON.parse(json);} catch {check(false,'expected JSON');}
    check(object(obj)&&Object.keys(obj).length===1&&Array.isArray(obj.ops),'expected exact ops object');
    check(obj.ops.length<=contract.maxOps,'too many operations');
    const sourceMap=new Map(contract.sources.map(x=>[x.ref,x]));
    const communityIds=new Set(contract.allowedCommunityIds);
    const refs=new Set(sourceMap.keys());
    const rumors=new Map(contract.rumors.map(x=>[x.id,x]));
    const used=new Set(), claims=new Set(contract.rumors.map(x=>normalizeClaim(x.claim)));
    const deny=new Set((contract.suppressionClaims||[]).map(normalizeClaim));
    let creates=0;
    for(const op of obj.ops){
        check(object(op)&&Object.hasOwn(definitions,op.op),'unknown operation');
        const def=definitions[op.op];
        check(def.required.every(k=>Object.hasOwn(op,k))&&Object.keys(op).every(k=>def.required.includes(k)||def.optional.includes(k)),'missing or unknown fields');
        check(string(op.note,240,true)&&array(op.sourceRefs,3,refs),'note or source references');
        if(op.op==='create'){
            creates++;
            check(creates<=contract.maxNew && creates<=contract.remainingSlots,'new rumor limit');
            check(SCOPES.includes(op.scope)&&string(op.audienceLabel,120)&&array(op.communityIds,100,communityIds),'scope or audience');
            check(op.scope!=='community'||op.communityIds.length>0,'community association missing');
            check(op.locationLabel===null||string(op.locationLabel,120),'location');
            check(string(op.claim,240)&&string(op.summary,900),'claim or summary');
            const normalized=normalizeClaim(op.claim);
            check(!claims.has(normalized)&&!deny.has(normalized),'duplicate or suppressed claim'); claims.add(normalized);
            check(Object.hasOwn(PERSISTENCE,op.persistence)&&bounded(op.initialHeat,25,65)&&bounded(op.initialCredibility,20,75),'initial scores or persistence');
            check(['canonical_delta','ambient_setting','sanitized_secret'].includes(op.originKind),'origin');
            if(op.originKind==='canonical_delta') check(op.sourceRefs.some(r=>sourceMap.get(r)?.kind!=='sanitized_secret'),'reactive create needs evidence');
            if(op.originKind==='ambient_setting')check(contract.ambientCreationAllowed===true||!!contract.ambientSlot,'ambient slot unavailable');
            const hints=op.sourceRefs.filter(r=>sourceMap.get(r)?.kind==='sanitized_secret');
            check((op.originKind==='sanitized_secret')===!!hints.length,'secret source dependency mismatch');
        } else {
            const r=rumors.get(op.id);
            check(r&&!r.locked&&r.archivedBy!=='user'&&!used.has(op.id),'unknown, locked, archived or duplicate target');used.add(op.id);
            if(op.op==='revive'){
                check(r.status==='dormant'||r.archivedBy==='auto','target cannot be revived');
                check(bounded(op.heatDelta,15,35),'revival delta');
                check(['observed','confirmed','reported','simulated'].includes(op.evidenceKind)&&string(op.evidenceProposition,240,true),'revival basis');
            } else if(op.op==='spread'){
                check(!r.archivedBy&&r.status!=='dormant','inactive spread target');
                check(string(op.audienceLabel,120)&&array(op.addCommunityIds,100,communityIds)&&bounded(op.heatDelta,0,15),'spread audience or delta');
                check(!Object.hasOwn(op,'scope')||SCOPES.includes(op.scope),'spread scope');
                check(!Object.hasOwn(op,'locationLabel')||op.locationLabel===null||string(op.locationLabel,120),'spread location');
                check(['observed','reported','simulated'].includes(op.evidenceKind),'spread basis');
                check((op.scope||r.scope)!=='community'||r.communityIds?.length||op.addCommunityIds.length,'community association missing');
            } else {
                check(!r.archivedBy&&r.status!=='dormant','inactive update target');
                check(bounded(op.heatDelta,-25,25)&&bounded(op.credibilityDelta,-20,20),'update deltas');
                check(op.truthProposal===null||TRUTH.includes(op.truthProposal),'truth proposal');
                check(['observed','confirmed','reported','denied','inferred','simulated'].includes(op.evidenceKind)&&string(op.evidenceProposition,240,true),'update basis');
                if(Object.hasOwn(op,'claim')){
                    check(string(op.claim,240),'claim');
                    const normalized=normalizeClaim(op.claim);
                    check(normalized===normalizeClaim(r.claim)||(!claims.has(normalized)&&!deny.has(normalized)),'duplicate or suppressed rewrite');
                    claims.add(normalized);
                }
                check(!Object.hasOwn(op,'summary')||string(op.summary,900),'summary');
            }
            if(op.evidenceKind==='simulated') check(!!contract.ambientSlot,'simulated operation without ambient slot');
            else check(op.sourceRefs.length>0,'operation needs offered evidence');
        }
    }
    return obj.ops;
}
