// ART owns the narration selector; an empty legacy value inherits Planning.
export function populateNarrationProfileSelect(select) {
    const settings = globalThis.SillyTavern?.getContext?.()?.extensionSettings;
    const configured = settings?.nwst?.connections?.ambientRiskNarrationLLM || '__planning__';
    const profiles = settings?.connectionManager?.profiles || [];
    select.replaceChildren();
    const ids = new Set();
    const add = (id, label) => {
        ids.add(id);
        const option = document.createElement('option');
        option.value = id;
        option.textContent = label;
        select.append(option);
    };
    add('__planning__', 'Use Planning LLM');
    for (const profile of profiles) {
        const id = profile.id || profile.name;
        if (id && !ids.has(id)) add(id, profile.name || id);
    }
    if (!ids.has(configured)) {
        const legacy = profiles.find(profile => profile.name === configured);
        add(configured, legacy ? legacy.name + ' (saved name)' : 'Unavailable profile: ' + configured);
    }
    select.value = configured;
}
export function syncNarrationProfileSelects() {
    const select = document.getElementById('nwst-art-narration-profile');
    if (select) populateNarrationProfileSelect(select);
    refreshNarrationNoThink();
}

// Keep the existing per-profile maps, including sharing with other roles.
export function narrationNoThinkProfile(settings) {
    const conns = settings?.nwst?.connections || {};
    const configured = conns.ambientRiskNarrationLLM;
    const key = !configured || configured === '__planning__' ? conns.planningLLM : configured;
    if (!key) return '';
    const profile = (settings?.connectionManager?.profiles || []).find(p => p.id === key || p.name === key);
    return profile?.id || '';
}
export function refreshNarrationNoThink() {
    document.getElementById('nwst-art-narration-nothink')?.nwstRefreshNoThink?.();
}
export function wireNarrationNoThink(container, isCurrent) {
    const render = () => {
        const ctx = globalThis.SillyTavern?.getContext?.();
        const settings = ctx?.extensionSettings;
        const pid = narrationNoThinkProfile(settings);
        container.replaceChildren();
        for (const [key, label] of [['noThinkProfiles', 'Soft'], ['noThinkHardProfiles', 'Hard']]) {
            const wrapper = document.createElement('label');
            wrapper.className = 'nwst-cl-field nwst-cl-check';
            const input = document.createElement('input');
            input.type = 'checkbox';
            input.disabled = !pid;
            input.checked = !!(pid && settings?.nwst?.[key]?.[pid]);
            const caption = document.createElement('span');
            caption.textContent = label;
            wrapper.append(caption, input);
            container.append(wrapper);
            input.onchange = () => {
                const live = globalThis.SillyTavern?.getContext?.();
                if (!isCurrent() || !pid || narrationNoThinkProfile(live?.extensionSettings) !== pid || !live?.extensionSettings?.nwst) { render(); return; }
                const map = {...live.extensionSettings.nwst[key]};
                if (input.checked) map[pid] = true; else delete map[pid];
                live.extensionSettings.nwst[key] = map;
                live.saveSettingsDebounced?.();
                document.getElementById('nwst-nothink-rows')?.nwstRefreshNoThink?.();
                render();
            };
        }
    };
    container.nwstRefreshNoThink = render;
    render();
}
