// Derive only from committed mechanics, never narration, names, private context,
// witnesses or inferred locations. Existing records are deliberately not backfilled.
const publicEvidence = Object.freeze({
    transport:'A transport disruption occurred.',
    infrastructure:'An infrastructure disruption occurred.',
    environmental:'An environmental hazard occurred.',
});
const indirectEvidence = Object.freeze({
    propertyDamage:'Signs of property damage may be discoverable.',
    equipment:'Signs of equipment failure may be discoverable.',
    accident:'Signs of an accident may be discoverable.',
});
export function establishRiskObservability(row,controls,profile,day){
    const next={...row,settingProfileId:profile,rumorAutomatic:true};
    delete next.rumorDisclosure;
    if(controls.rumorOverrides?.includes(row.id)){
        next.rumorAutomatic=false;
        return next;
    }
    if(row.status!=='accepted'||row.deliveryState!=='offscreen'||['none','unresolved'].includes(row.outcomeClass)||row.scope!=='background')return next;
    const direct=Object.hasOwn(publicEvidence,row.type), indirect=Object.hasOwn(indirectEvidence,row.type);
    if(direct||indirect)next.rumorDisclosure={profileId:profile,day,visibility:direct?'public':'indirect',text:(direct?publicEvidence:indirectEvidence)[row.type]};
    return next;
}
