// A conservative, timeline-independent reservation ledger. No chat extraction,
// prompt construction, or consumer activation here.
import { normalizeClaim, normalizeRumorControls, isRumorSuppressed, RUMOR_MAX_BYTES, dependenciesAllowed } from './rumorSchema.js?v=1.4.7';
import { rumorFingerprint, validSecretGrants, secretDependency } from './rumorProjection.js?v=1.4.7';
import { makePrivateProjectionFilter } from './rumorPrivacy.js?v=1.4.7';

const key = e => JSON.stringify([e.profileId,e.rumorId,normalizeClaim(e.claimVariant),e.consumer]);
const size = x => new TextEncoder().encode(JSON.stringify(x)).length;
export function isPotentiallyExposable(r,controls,safe=()=>false,valid=[]) {
    return !r.archivedBy && r.status !== 'dormant' && !isRumorSuppressed(r,controls)
        && dependenciesAllowed(r,valid) && safe(r.claim);
}
export function hasExposureReservation(r,controls) {
    return controls.exposureLedger.some(e => e.consumer==='potential' && e.profileId===r.profileId && e.rumorId===r.id
        && normalizeClaim(e.claimVariant)===normalizeClaim(r.claim) && /^[a-f0-9]{64}$/.test(e.claimHash));
}
// Preserve existing historic entries even if the current notebook now restricts
// their wording. They are for local guard matching, not future prompt disclosure.
export async function reservePotentialExposure(state,nextControls,previousControls,notebooks=[]) {
    const controls=normalizeRumorControls(nextControls);
    const filters=notebooks.map(makePrivateProjectionFilter);
    const safe=text=>filters.length>0&&filters.every(filter=>filter(text));
    const byKey=new Map(previousControls.exposureLedger.map(e=>[key(e),e]));
    // Imported entries cannot overwrite earlier local history or supply a fake
    // hash. A full explicit Clear All remains the existing destructive action.
    for(const e of controls.exposureLedger) {
        if(byKey.has(key(e)))continue;
        if(!safe(e.claimVariant))throw new Error('Imported rumor exposure may contain restricted text. Review the backup before importing.');
        if(e.claimHash!==await rumorFingerprint(e.claimVariant))throw new Error('Invalid rumor exposure fingerprint.');
        byKey.set(key(e),e);
    }
    controls.exposureLedger=[...byKey.values()];
    // A union that cannot be saved must never silently evict old records.
    normalizeRumorControls(controls);
    const grants=await Promise.all(notebooks.map(n=>validSecretGrants(n,controls)));
    for(const r of state.rumors) {
        const valid=(grants[0]||[]).filter(p=>p.profileId===r.profileId&&grants.every(g=>g.some(x=>x.grantId===p.grantId&&x.secretId===p.secretId&&x.versionFingerprint===p.versionFingerprint&&x.profileId===p.profileId))).map(secretDependency);
        if(!isPotentiallyExposable(r,controls,safe,valid))continue;
        const e={rumorId:r.id,profileId:r.profileId,claimVariant:r.claim,claimHash:'',
            consumer:'potential',firstStoryDay:r.lastEvaluatedDay,lastStoryDay:r.lastEvaluatedDay,firstObservedBoundary:null};
        if(byKey.has(key(e)))continue;
        if(!globalThis.crypto?.subtle)continue; // unreserved => ineligible for any consumer
        e.claimHash=await rumorFingerprint(r.claim);
        controls.exposureLedger.push(e);
        if(size(controls)>RUMOR_MAX_BYTES){controls.exposureLedger.pop();continue;}
        byKey.set(key(e),e);
    }
    return normalizeRumorControls(controls);
}
