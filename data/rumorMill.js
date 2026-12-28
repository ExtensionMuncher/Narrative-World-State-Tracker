// Native rumor state access and guarded mutations. Semantic maintenance uses
// this transaction boundary; downstream consumers are not connected.
import { rumorFingerprint, fingerprintSecret, validSecretGrants, secretDependency } from './rumorProjection.js?v=1.4.7';
import { makePrivateProjectionFilter } from './rumorPrivacy.js?v=1.4.7';
import { getChatData, setAllChatData, isRumorExposureDurable } from './storage.js?v=1.4.7';
import { getCurrentDay, getSettingContextProfiles } from './worldState.js?v=1.4.7';
import { captureChatScope, isChatScopeActive } from '../utils.js?v=1.4.7';
import { getActiveStoryOperation, getStoryOperationEpoch } from '../lib/storyOperationLock.js?v=1.4.7';
import { normalizeRumorMill, normalizeRumorControls, normalizeRumor,
    decayRumors, restoreRumorMill, validStoryDay, normalizeClaim, deriveRumorStatus, heatBelow, isRumorSuppressed, isSecretDependent, dependenciesAllowed } from './rumorSchema.js?v=1.4.7';

export function getRumorState(chatId) { return normalizeRumorMill(getChatData(chatId, 'rumorMill')); }
export function getRumorControls(chatId) { return normalizeRumorControls(getChatData(chatId, 'rumorControls')); }
export function getRumorProfile(chatId) { return getSettingContextProfiles(chatId).activeProfileId || 'setting_unconfigured'; }
export function getRumorDay(chatId) {
    const day = getCurrentDay(chatId)?.elapsedStoryDays;
    return validStoryDay(day) ? day : null;
}

// Local invalidation is immediate, even while a user mutation waits for the
// native save slot. Durable revisions/CAS still protect the actual write.
const jobEpochs = new WeakMap();
export function getRumorJobEpoch(scope = captureChatScope()) {
    return scope?.metadataRef ? jobEpochs.get(scope.metadataRef) || 0 : 0;
}
export function invalidateRumorJobs(scope = captureChatScope()) {
    if (isChatScopeActive(scope) && scope.metadataRef)
        jobEpochs.set(scope.metadataRef, getRumorJobEpoch(scope) + 1);
}
function authorMutation(chatId, update, validate = () => true) {
    const scope = captureChatScope();
    const epoch = getStoryOperationEpoch(chatId), profile = getRumorProfile(chatId);
    const current = () => isChatScopeActive(scope) && getStoryOperationEpoch(chatId) === epoch && getRumorProfile(chatId) === profile && validate() === true;
    if (!scope || scope.chatId !== String(chatId) || !current()) throw new Error('Rumor view changed. Reopen the editor.');
    if (getActiveStoryOperation(chatId)) throw new Error('A story operation is running.');
    invalidateRumorJobs(scope);
    return mutateRumors(chatId, update, {validate:current});
}

// CAS across both stores prevents an old edit from overtaking a deletion,
// permission revocation, competing edit or timeline restoration.
export async function mutateRumors(chatId, update, { allowDuringForeground = false, validate = () => true } = {}) {
    if (validate() !== true) throw new Error('Rumor request is stale.');
    const scope = captureChatScope();
    if (!scope || scope.chatId !== String(chatId)) throw new Error('Active chat changed.');
    if (!allowDuringForeground && getActiveStoryOperation(chatId)) throw new Error('A story operation is running.');
    const expected = { rumorMill: getChatData(chatId, 'rumorMill'), rumorControls: getChatData(chatId, 'rumorControls') };
    const state = normalizeRumorMill(expected.rumorMill);
    const controls = normalizeRumorControls(expected.rumorControls);
    const beforeState = JSON.stringify(state), beforeControls = JSON.stringify(controls);
    const result = update(state, controls);
    if (result?.then) throw new Error('Rumor mutations must be synchronous.');
    const changes = {};
    if (JSON.stringify(state) !== beforeState) {
        state.revision = Math.max(state.revision, normalizeRumorMill(expected.rumorMill).revision + 1);
        changes.rumorMill = normalizeRumorMill(state);
    }
    if (JSON.stringify(controls) !== beforeControls) {
        controls.revision = Math.max(controls.revision, normalizeRumorControls(expected.rumorControls).revision + 1);
        changes.rumorControls = normalizeRumorControls(controls);
    }
    if (!isChatScopeActive(scope)) throw new Error('Active chat changed.');
    if (Object.keys(changes).length) await setAllChatData(chatId, changes, expected, () => validate() === true && isChatScopeActive(scope) && (allowDuringForeground || !getActiveStoryOperation(chatId)));
    return result;
}
export { isRumorSuppressed };
function countRumorSlots(state, controls, archived) {
    return state.rumors.filter(r => Boolean(r.archivedBy) === archived && !isRumorSuppressed(r, controls)).length;
}
export function getVisibleRumors(state, controls, profileId, validDependencies=[]) {
    return state.rumors.filter(r => r.profileId === profileId &&
        !isRumorSuppressed(r, controls) && dependenciesAllowed(r,validDependencies));
}
export {isSecretDependent, dependenciesAllowed};
export async function captureRumorPermissions(chatId,{forMutation=false}={}) {
    const scope=captureChatScope(), notebook=getChatData(chatId,'notebook'), controls=getRumorControls(chatId);
    if(!isRumorExposureDurable(chatId))throw new Error('Rumor permission persistence is uncertain or pending.');
    const stamp=JSON.stringify([notebook,controls]), profileId=getRumorProfile(chatId);
    const isCurrent=()=>isChatScopeActive(scope)&&(forMutation||isRumorExposureDurable(chatId))&&getRumorProfile(chatId)===profileId&&
        JSON.stringify([getChatData(chatId,'notebook'),getRumorControls(chatId)])===stamp;
    const valid=(await validSecretGrants(notebook,controls,profileId)).map(secretDependency);
    if(!isCurrent())throw new Error('Rumor permissions changed.');
    return {valid,isCurrent,safe:makePrivateProjectionFilter(notebook)};
}
export async function restoreRumorTimeline(chatId, snapshot) {
    const scope=captureChatScope();
    const existing = getChatData(chatId, 'rumorMill');
    const communities=getChatData(chatId,'communities');
    // Legacy snapshots intentionally remove the future registry, but leave
    // timeline-independent suppressions and potential exposure records intact.
    const state = restoreRumorMill(snapshot, existing);
    // Communities live outside NWST's rewind snapshot. Existing summaries
    // are not fresh evidence on the restored branch, even across profiles.
    for(const c of Array.isArray(communities)?communities:[]){
        if(!c?.id)continue;
        const excerpt=[c.name,c.members,c.summary].filter(x=>typeof x==='string'&&x.trim()).join('\n').trim().slice(0,500);
        if(!excerpt)continue;
        try{state.processed['rewindCommunity:'+JSON.stringify([String(c.id),await rumorFingerprint(excerpt)])]=true;}
        catch{state.processed['rewindCommunityBlocked']=true;}
    }
    await setAllChatData(chatId, { rumorMill: state }, { rumorMill: existing, communities },
        ()=>isChatScopeActive(scope));
}
export async function maintainRumorDecay(chatId, {validate = () => true} = {}) {
    const profileId = getRumorProfile(chatId), day = getRumorDay(chatId);
    return mutateRumors(chatId, (state, controls) => {
        if (!controls.enabled) return { changed: false, blocked: false };
        const result = decayRumors(state, controls, profileId, day);
        if (result.changed) Object.assign(state, result.state);
        return { changed: result.changed, blocked: result.blocked };
    }, {validate});
}
export async function seedRumor(chatId, input, {validate = () => true} = {}) {
    const profileId = getRumorProfile(chatId), day = getRumorDay(chatId);
    const communities = getChatData(chatId, 'communities') || [];
    return authorMutation(chatId, (state, controls) => {
        const id = globalThis.crypto?.randomUUID?.() || `rumor_${Date.now()}_${Math.random().toString(36).slice(2)}`;
        const r = normalizeRumor({ ...input, summary: input.summary?.trim() || input.claim, id, profileId, createdDay: day, lastEvaluatedDay: day,
            lastReinforcedDay: day, heat: 40, credibility: 30, truth: 'unknown', persistence: 'sustained',
            origin: { kind: 'user_seed', note: 'Manually seeded.', refs: [] }, provenance: [],
            secretDependencies: [], lineage: [], archivedBy: null, pinned: false, locked: false,
            recordRevision: 0, userEdited: true });
        if (r.communityIds.some(id => !communities.some(c => c.id === id))) throw new Error('Unknown community.');
        if (isRumorSuppressed(r, controls)) throw new Error('This rumor was previously deleted.');
        if (state.rumors.some(x => x.profileId === profileId && normalizeClaim(x.claim) === normalizeClaim(r.claim))) throw new Error('This rumor already exists.');
        if (countRumorSlots(state, controls, false) >= controls.maxLive) throw new Error('Live rumor capacity reached.');
        state.rumors.push(r);
        return r;
    }, validate);
}
export async function changeRumor(chatId, id, action, patch = {}, {validate = () => true} = {}) {
    const candidate=getRumorState(chatId).rumors.find(r=>r.id===id);
    const capture=candidate&&isSecretDependent(candidate)&&action!=='delete'?await captureRumorPermissions(chatId,{forMutation:true}):null;
    const guard=()=>validate()===true&&(!capture||capture.isCurrent());
    const day = getRumorDay(chatId);
    const communities = getChatData(chatId, 'communities') || [];
    return authorMutation(chatId, (state, controls) => {
        const r = state.rumors.find(x => x.id === id);
        if (!r || r.profileId !== getRumorProfile(chatId) || isRumorSuppressed(r, controls) || (action!=='delete'&&!dependenciesAllowed(r,capture?.valid))) throw new Error('Rumor no longer exists or is restricted.');
        if (action === 'delete') {
            controls.suppressions.push({ rumorId: id, profileId: r.profileId,
                normalizedClaimHashes: [...new Set([normalizeClaim(r.claim), ...r.lineage])],
                claimPreview: r.claim, secretDependent:isSecretDependent(r), sourceRefs: r.origin.refs, deletedDay: day });
            state.rumors = state.rumors.filter(x => x.id !== id);
            return;
        }
        if (action === 'pin') r.pinned = !r.pinned;
        else if (action === 'lock') {
            r.locked = !r.locked;
            if (!r.locked) {
                if (r.dormantSinceDay !== null && day !== null && r.lastEvaluatedDay !== null)
                    r.dormantSinceDay += Math.max(0, day - r.lastEvaluatedDay);
                r.lastEvaluatedDay = day;
            }
        }
        else if (action === 'archive') {
            if (countRumorSlots(state, controls, true) >= controls.maxArchive && !r.archivedBy) throw new Error('Archive capacity reached.');
            r.archivedBy = 'user';
        }
        else if (action === 'restore') {
            if (r.archivedBy && countRumorSlots(state, controls, false) >= controls.maxLive) throw new Error('Live rumor capacity reached.');
            r.archivedBy = null; r.lastEvaluatedDay = day;
            r.dormantSinceDay = heatBelow(r.heat, 15) ? day : null;
        }
        else if (action === 'edit') {
            const allowed = ['claim','summary','scope','audienceLabel','communityIds','locationLabel','truth','heat','credibility','persistence'];
            const changes = Object.fromEntries(allowed.filter(k => Object.hasOwn(patch,k)).map(k => [k,patch[k]]));
            const candidate = normalizeRumor({ ...r, ...changes });
            if (candidate.communityIds.some(id => !communities.some(c => c.id === id))) throw new Error('Unknown community.');
            if (state.rumors.some(x => x.id !== id && x.profileId === r.profileId && normalizeClaim(x.claim) === normalizeClaim(candidate.claim))) throw new Error('This rumor already exists.');
            if (isRumorSuppressed(candidate, controls)) throw new Error('This claim was previously deleted.');
            if (normalizeClaim(candidate.claim) !== normalizeClaim(r.claim)) {
                candidate.lineage = [...new Set([...candidate.lineage, normalizeClaim(r.claim)])];
            }
            candidate.userEdited = true;
            candidate.lastEvaluatedDay = day;
            candidate.dormantSinceDay = heatBelow(candidate.heat, 15) ? day : null;
            Object.assign(r, candidate);
        } else throw new Error('Unsupported rumor action.');
        r.recordRevision++;
        r.status = deriveRumorStatus(r, day);
        return r;
    }, guard);
}

// Author controls are intentionally separate from downstream activation.
export async function updateRumorControls(chatId, patch, {validate = () => true} = {}) {
    const allowed = ['enabled','automatic','ambientIntervalDays','strictVisibility','influenceEvents','influenceHI','inject','maxLive','maxArchive','maxNew','maxOps'];
    return authorMutation(chatId, (_state, controls) => {
        for (const key of allowed) if (Object.hasOwn(patch,key)) controls[key]=patch[key];
        Object.assign(controls,normalizeRumorControls(controls));
    },validate);
}
export async function changeRumorExclusion(chatId, rule, remove=false, {validate=()=>true}={}) {
    return authorMutation(chatId, (_state,controls)=>{
        const match=e=>e.kind===rule.kind&&e.key===rule.key&&e.profileId===rule.profileId&&e.revision===(rule.revision||null);
        if(remove) controls.exclusions=controls.exclusions.filter(e=>!match(e));
        else if(!controls.exclusions.some(match)){
            if(!['setting','day','condition','community','notebook','event','art','sanitized_secret'].includes(rule.kind)||!rule.profileId)throw new Error('Invalid exclusion.');
            controls.exclusions.push({kind:rule.kind,key:String(rule.key||''),profileId:rule.profileId,revision:rule.revision||null});
        }
    },validate);
}
export async function clearRumorSuppression(chatId, rumorId, profileId, {validate=()=>true}={}) {
    return authorMutation(chatId, (_state,controls)=>{
        controls.suppressions=controls.suppressions.filter(s=>s.rumorId!==rumorId||s.profileId!==profileId);
    },validate);
}
export function captureRumorSecretEditor(chatId) {
    // Author-only editor; selected secret is available only to explicit interpretation generation.
    const notebook=getChatData(chatId,'notebook');
    const scope=captureChatScope(), snapshot=JSON.stringify(notebook);
    const choices=(Array.isArray(notebook?.secrets)?notebook.secrets:[]).filter(s=>s?.id)
        .map(s=>({id:s.id,title:String(s.title||'Untitled secret'),active:(!s.status||s.status==='active')&&!s.archived&&!s.flaggedForArchive}));
    const isCurrent=()=>isChatScopeActive(scope)&&JSON.stringify(getChatData(chatId,'notebook'))===snapshot;
    return {choices,isCurrent,interpretationSource:id=>{
        if(!isCurrent()||!choices.some(c=>c.id===id&&c.active))throw Error('Secret unavailable or changed.');
        const secret=notebook.secrets.find(s=>s.id===id);
        return {data:{title:String(secret.title??''),secret:String(secret.secret??''),evidenceShown:typeof secret.evidenceShown==='string'?secret.evidenceShown:''},isSafe:makePrivateProjectionFilter(notebook)};
    }};
}
export async function setRumorSecretPermission(chatId, secretId, hint, enabled, {validate=()=>true}={}) {
    const scope=captureChatScope(), profileId=getRumorProfile(chatId), epoch=getStoryOperationEpoch(chatId);
    const notebook=getChatData(chatId,'notebook');
    const fingerprint=JSON.stringify(notebook);
    const current=()=>isChatScopeActive(scope)&&getRumorProfile(chatId)===profileId&&getStoryOperationEpoch(chatId)===epoch&&
        JSON.stringify(getChatData(chatId,'notebook'))===fingerprint&&validate()===true;
    if(!scope||scope.chatId!==String(chatId)||!current())throw new Error('Secret editor is stale.');
    const key=JSON.stringify([profileId,secretId]);
    if(!enabled){
        return authorMutation(chatId,(_state,controls)=>{
            for(const [id,p] of Object.entries(controls.secretPermissions))
                if(p.secretId===secretId&&p.profileId===profileId) delete controls.secretPermissions[id];
        },current);
    }
    const secret=notebook?.secrets?.find(s=>s.id===secretId);
    if(!secret||secret.archived||secret.flaggedForArchive||(secret.status&&secret.status!=='active'))throw new Error('Only active secrets can be approved.');
    const text=String(hint??'').trim();
    if(!text||text.length>240||!makePrivateProjectionFilter(notebook)(text))throw new Error('Provide a sanitized hint of 1–240 characters, without copying private text.');
    const versionFingerprint=await fingerprintSecret(secret);
    if(!versionFingerprint||!current())throw new Error('Secret changed or fingerprint unavailable. Reopen the editor.');
    return authorMutation(chatId,(_state,controls)=>{
        for(const [id,p] of Object.entries(controls.secretPermissions))
            if(p.secretId===secretId&&p.profileId===profileId)delete controls.secretPermissions[id];
        controls.secretPermissions[key]={secretId,profileId,approvedHint:text,versionFingerprint,enabled:true,grantId:globalThis.crypto.randomUUID()};
    },current);
}
