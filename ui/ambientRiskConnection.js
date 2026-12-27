// The general Settings pane and ART settings edit the same global connection
// role; an empty legacy value is equivalent to the Planning inheritance token.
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
    for (const id of ['nwst-art-narration-profile', 'nwst-setting-ambientRiskNarrationLLM']) {
        const select = document.getElementById(id);
        if (select) populateNarrationProfileSelect(select);
    }
    document.getElementById('nwst-setting-ambientRiskNarrationLLM')?.dispatchEvent(new Event('nwst-art-profile-sync'));
}
