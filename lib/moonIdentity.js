// The legacy primary slot owns lunarAngle/moonPhases. Filtering must
// never promote an extra moon into that slot.
export function enabledMoonSlots(config = {}) {
    const configured = Array.isArray(config.moons) && config.moons.length
        ? config.moons
        : [{ id:'primary', name:'The Moon', cycleDays:config.moonCycleDays || 29.53, enabled:true }];
    const primary = configured.find(m => m.id === 'primary') || configured[0];
    if (config.enableMoons === false) return { primary:null, extras:[] };
    return {
        primary: primary.enabled === false ? null : primary,
        extras: configured.filter(m => m !== primary && m.id !== 'primary' && m.enabled !== false)
    };
}

// Read-only projection; preserve historical storage but never expose disabled,
// removed or wrong-cycle extra records. Names come from current configuration.
export function projectMoonStrips(config, primaryPhases, extraStates) {
    const {primary, extras} = enabledMoonSlots(config);
    const result = [];
    if (primary && Array.isArray(primaryPhases) && primaryPhases.length)
        result.push({id:'primary',name:primary.name || 'The Moon',phases:primaryPhases});
    for (const moon of extras) {
        const state = (extraStates || []).find(s => s?.id === moon.id);
        if (state && !state.inactive && Number(state.cycleDays) === Number(moon.cycleDays) && state.phases?.length)
            result.push({id:moon.id,name:moon.name || 'Moon',phases:state.phases});
    }
    return result;
}
