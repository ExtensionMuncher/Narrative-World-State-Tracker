// Allowlisted processed-record projection. This is a data-side boundary, not
// a chat extractor. It returns primitive copies, never the original records.
import { normalizeClaim, dependencyKey, normalizeRumorControls } from './rumorSchema.js?v=1.4.6';
import { makePrivateProjectionFilter } from './rumorPrivacy.js?v=1.4.6';

export async function rumorFingerprint(value) {
    if (!globalThis.crypto?.subtle) throw new Error('Secure rumor fingerprinting is unavailable in this browser context.');
    const bytes = new TextEncoder().encode(normalizeClaim(value));
    const result = await globalThis.crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(result), b => b.toString(16).padStart(2,'0')).join('');
}
// Version covers all author-controlled secret facts/knowledge, not injection
// counters or other transient state. This fingerprint is never a secret hint.
export async function fingerprintSecret(secret) {
    if (!secret) return null;
    const shape = {};
    for (const key of ['id','type','title','secret','whoKnows','whoDoesNotKnow','evidenceShown','pressureRisk','revealConditions','status'])
        shape[key] = secret[key] ?? null;
    // Do not normalize case/whitespace when checking a permission version.
    if (!globalThis.crypto?.subtle) return null;
    const digest=await globalThis.crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(shape)));
    return Array.from(new Uint8Array(digest), b=>b.toString(16).padStart(2,'0')).join('');
}
const FIELDS = {core:['unresolvedDetail','promiseThreatDeadline','offscreenPressure'],
    mystery:['establishedFacts','currentToneAtmosphere']};
const CONDITIONS = ['political','social','spiritual','environmental'];
const DAY_FIELDS = ['dateDisplay','dateSub','season','weatherToday','flora','fauna','spiritualClimate'];
const text = (v, max=600) => typeof v === 'string' ? v.trim().slice(0,max) : '';
const activeSecret = s => s && (!s.status || s.status==='active') && !s.archived && !s.flaggedForArchive;
function excluded(controls, source) {
    return (controls.exclusions || []).some(e =>
        (!e.profileId || e.profileId===source.profileId) &&
        (!e.kind || e.kind===source.kind) &&
        (!e.key || e.key===source.key || e.key===source.category) &&
        (!e.revision || e.revision===source.revision));
}
// Only this data-side adapter may inspect the secret body/version.
export async function validSecretGrants(notebook,controls,profileId=null) {
    const safe=makePrivateProjectionFilter(notebook), result=[];
    for(const p of Object.values(controls.secretPermissions||{})){
        if(!p.enabled||!p.grantId||!p.approvedHint||!p.profileId||
           (profileId!==null&&p.profileId!==profileId)||controls.revokedSecretGrants?.includes(p.grantId))continue;
        const s=(notebook?.secrets||[]).find(s=>s.id===p.secretId);
        if(!activeSecret(s)||!safe(p.approvedHint)||await fingerprintSecret(s)!==p.versionFingerprint)continue;
        result.push(p);
    }
    return result;
}
// Monotonic retirement at the native save boundary; an old snapshot/import
// cannot resurrect an approval once removed or invalidated.
export async function reconcileSecretGrants(previous,proposed,beforeNotebook,afterNotebook) {
    const next=normalizeRumorControls(proposed);
    const revoked=new Set([...previous.revokedSecretGrants,...next.revokedSecretGrants]);
    const before=await validSecretGrants(beforeNotebook,previous);
    const after=await validSecretGrants(afterNotebook,next);
    const matching=(a,b)=>a.profileId===b.profileId&&dependencyKey(a)===dependencyKey(b)&&a.approvedHint===b.approvedHint;
    for(const p of Object.values(previous.secretPermissions)){
        if(p.grantId&&(!before.some(g=>matching(g,p))||!after.some(g=>matching(g,p))))revoked.add(p.grantId);
    }
    for(const p of Object.values(next.secretPermissions)){
        if(p.grantId&&!after.some(g=>matching(g,p)))revoked.add(p.grantId);
    }
    next.revokedSecretGrants=[...revoked];
    for(const [k,p] of Object.entries(next.secretPermissions)){
        if(p.grantId&&revoked.has(p.grantId))delete next.secretPermissions[k];
    }
    return normalizeRumorControls(next);
}
export const secretDependency = ({secretId,versionFingerprint,grantId})=>({secretId,versionFingerprint,grantId});
export async function projectRumorRecords({profileId, setting, world, communities, notebook, events, art=null, day=null}, controls) {
    const safe = makePrivateProjectionFilter(notebook);
    const result = [], communityIds = [];
    async function add(kind,key,category,value,limit=600,approved=false) {
        if (typeof value !== 'string' || !value.trim()) return;
        if (!approved && ((controls.strictVisibility && !/^\s*\[public\]/i.test(value)) || !safe(value))) return;
        // Hash exact excerpt actually presented. Never mark unseen full prose evaluated.
        const excerpt = text(value,kind==='setting'?Math.min(limit,1200):Math.min(limit,500));
        const revision=await rumorFingerprint(excerpt);
        const source={kind,key,category,revision,profileId,text:excerpt};
        if (!excluded(controls,source)) result.push(source);
    }
    await add('setting','active','setting',setting,1600);
    for (const k of DAY_FIELDS) {
        if (k==='spiritualClimate' && world?.conditions?.spiritual?.enabled!==true) continue;
        await add('day',k,'day',world?.currentDay?.[k],300);
    }
    for (const k of CONDITIONS) {
        if (world?.conditions?.[k]?.enabled===true) await add('condition',k,k,world.conditions[k].content,700);
    }
    for (const c of Array.isArray(communities)?communities:[]) {
        if (!c?.id || !safe(c.name)) continue;
        const fields=[c.name,c.members,c.summary].filter(x=>typeof x==='string' && x.trim());
        if (!fields.every(safe)) continue;
        const n=result.length;
        await add('community',String(c.id),'community',fields.join('\n'),700);
        if (result.length>n) communityIds.push(String(c.id));
    }
    for (const [section,fields] of Object.entries(FIELDS)) {
        for (const field of fields) {
            for (const value of Array.isArray(notebook?.[section]?.[field])?notebook[section][field]:[]) {
                if (typeof value!=='string' || !safe(value)) continue;
                const key=section+'.'+field+':'+await rumorFingerprint(value);
                await add('notebook',key,section+'.'+field,value,600);
            }
        }
    }
    for (const e of Array.isArray(events)?events:[]) {
        // Status is necessary, not sufficient. Unactualized generated events,
        // known asymmetry, NPC-private plans and private provenance stay out.
        if (!e?.id || !['resolved','inprogress'].includes(e.status) || e.origin!=='detected' ||
            e.isNPC || e.promotedSecretId || e.sourceIntentionIds?.length || e.knowledgeSummary) continue;
        const fields=[e.title,e.description].filter(x=>typeof x==='string' && x.trim());
        if (!fields.length || !fields.every(safe)) continue;
        await add('event',String(e.id),'event',fields.join(': '),700);
    }
    // ART is narrator-only by default. Only a committed, explicitly
    // world-observable excerpt may cross this boundary, never raw history.
    if(art?.controls?.enabled===true&&Number.isSafeInteger(day)&&day>=0&&art.state?.cursor===day&&art.state.seed===art.controls.seed){
        const suppressed=new Set(art.controls.suppressed||[]);
        const rows=[...(art.state.incidents||[])].sort((a,b)=>(b.rumorDisclosure?.day??-1)-(a.rumorDisclosure?.day??-1)||b.elapsedDay-a.elapsedDay);
        for(const r of rows){
            const d=r.rumorDisclosure;
            if(!d||!['public','indirect'].includes(d.visibility)||d.profileId!==profileId||r.settingProfileId!==profileId||
                r.status!=='accepted'||r.deliveryState!=='offscreen'||suppressed.has(r.id)||
                !Number.isSafeInteger(d.day)||d.day>day||d.day<Math.max(r.elapsedDay,r.approvedAtDay??0,r.deliveryDay??0)||
                typeof d.text!=='string'||!d.text.trim()||d.text.length>500||!safe(d.text))continue;
            // Visibility is explicit, including in strict mode. No raw fields,
            // occurrence dates, IDs or private labels appear in prompt excerpts.
            await add('art',r.id,d.visibility==='public'?'public incident':'observable clue',d.text,500,true);
        }
    }
    const valid=await validSecretGrants(notebook,controls,profileId);
    for(const permission of valid){
        const source={kind:'sanitized_secret',key:permission.secretId,category:'sanitized_secret',
            revision:await rumorFingerprint(JSON.stringify([permission.grantId,permission.approvedHint])),
            profileId,text:permission.approvedHint,dependency:secretDependency(permission)};
        if(!excluded(controls,source))result.push(source);
    }
    return {profileId,communityIds,records:result,validSecretDependencies:valid.map(secretDependency)};
}
