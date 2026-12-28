import {isNaturalHazardOwnedText} from './hazardOwnership.js?v=1.4.7';
// Built-in fictional event variants. These are thematic names and optional
// circumstances, never outcomes, targets, new categories or permission rules.
// A stable variant key is persisted on the incident so later preset changes
// cannot rewrite its identity. Catalog keys must not be reused for other events.
const definitions={
    fantasy:{
        hostileEncounter:[
            ['monsterEncounter','Monster encounter','near an isolated woodland trail'],
            ['creatureIncursion','Creature incursion','near the outer village palisade'],
            ['wildBeastThreat','Wild beast encounter','along a remote mountain pass'],
        ],
        supernatural:[
            ['spellMishap','Magical mishap','amid an unstable spell working'],
            ['cursedArtifact','Cursed artifact disturbance','near an ancient enchanted relic'],
            ['ritualDisruption','Ritual disruption','during a warding ceremony'],
            ['wildMagic','Wild magic surge','along a shifting ley line'],
        ],
        environmental:[
            ['enchantedWeather','Enchanted weather disturbance','under an unusual magical storm'],
            ['shiftingTerrain','Shifting terrain','near an enchanted forest crossing'],
            ['unstableLeyline','Ley line instability','amid a volatile magical landscape'],
        ],
        illness:[
            ['ManaSickness','Mana sickness','near unstable ambient magic'],
            ['HerbalBlight','Unusual herbal blight','near a village apothecary'],
        ],
        theft:[
            ['relicTheft','Relic theft','at a caravan trading post'],
            ['spellbookTheft','Spellbook theft','near an arcane library'],
        ],
        transport:[
            ['caravanDisruption','Caravan disruption','along a remote trade route'],
            ['portalDisruption','Portal disruption','near an old transit gate'],
        ],
        financial:[
            ['guildSetback','Guild trade setback','at a guild market'],
            ['titheDispute','Tithe dispute','during a regional levy collection'],
        ],
        social:[
            ['guildDispute','Guild dispute','amid a guildhall gathering'],
            ['courtRivalry','Court rivalry','during a noble reception'],
        ],
        betrayal:[
            ['oathBreach','Oath breach','among rival sworn retainers'],
            ['guildBetrayal','Guild betrayal','within a contested guild alliance'],
        ],
        institutional:[
            ['templeScrutiny','Temple scrutiny','near a temple council'],
            ['guildInquiry','Guild inquiry','during a guild tribunal'],
        ],
    },
    urbanFantasy:{
        supernatural:[
            ['concealmentBreach','Magical concealment breach','near a concealed city enclave'],
            ['rogueSpirit','Rogue spirit disturbance','around a crowded subway station'],
            ['wardFailure','Urban ward failure','near a protected apartment block'],
            ['occultAnomaly','Occult anomaly','amid a late night street market'],
        ],
        hostileEncounter:[
            ['hiddenCreature','Hidden creature encounter','near an ordinary city alley'],
            ['occultRival','Occult rival encounter','outside a concealed meeting place'],
        ],
        accident:[
            ['enchantedDeviceAccident','Enchanted device accident','near a mundane workplace'],
            ['glamourInterference','Glamour interference','amid a busy shopping district'],
        ],
        illness:[
            ['curseExposure','Curse exposure','around a seemingly ordinary antique shop'],
            ['paranormalMalaise','Paranormal malaise','near a spiritually active district'],
        ],
        theft:[
            ['charmTheft','Protective charm theft','at a covert occult bazaar'],
            ['talismanTheft','Talisman theft','near a private collection'],
        ],
        transport:[
            ['hiddenPassageDisruption','Hidden passage disruption','near a city transit threshold'],
            ['hauntedTransit','Haunted transit disturbance','inside an overnight train'],
        ],
        financial:[
            ['occultMarketSetback','Occult market setback','at an underground exchange'],
            ['enchantedContractDispute','Enchanted contract dispute','within a clandestine business district'],
        ],
        social:[
            ['secretSocietyDispute','Secret society dispute','at a discreet gathering'],
            ['mundaneCoverStrain','Mundane cover identity strain','amid a neighborhood event'],
        ],
        institutional:[
            ['occultOversight','Occult oversight inquiry','near a hidden authority office'],
            ['concealmentInquiry','Concealment inquiry','during a discreet investigation'],
        ],
        infrastructure:[
            ['wardGridInstability','Ward grid instability','under a densely populated district'],
            ['thresholdDisruption','Threshold disruption','near a concealed urban crossing'],
        ],
    },
    scienceFiction:{
        equipment:[
            ['lifeSupportInstability','Life-support instability','near a pressurized habitat module'],
            ['cyberneticMalfunction','Cybernetic malfunction','at a maintenance station'],
            ['sensorFailure','Sensor array failure','inside a survey vessel'],
            ['droneFault','Service drone malfunction','inside a docking bay'],
        ],
        infrastructure:[
            ['habitatGridFailure','Habitat power-grid failure','within a residential station sector'],
            ['communicationsFailure','Communications relay disruption','near a planetary relay station'],
            ['stationSystemsFault','Station systems fault','along a habitat service corridor'],
        ],
        environmental:[
            ['orbitalDebris','Orbital debris hazard','near a populated orbital corridor'],
            ['solarStorm','Solar storm disturbance','around a shielded orbital habitat'],
            ['alienEnvironment','Alien environmental hazard','near a surveyed frontier region'],
        ],
        accident:[
            ['airlockAccident','Airlock accident','near a vessel transfer point'],
            ['gravityAccident','Artificial-gravity accident','within a station habitat'],
        ],
        illness:[
            ['alienContamination','Alien contamination exposure','near a quarantine laboratory'],
            ['spaceAdaptationIllness','Space-adaptation illness','during an extended voyage'],
        ],
        transport:[
            ['dockingDisruption','Docking disruption','at an interplanetary terminal'],
            ['jumpRouteDisruption','Jump route disruption','along a busy interstellar route'],
        ],
        financial:[
            ['colonySupplySetback','Colony supply setback','at an interstellar trade hub'],
            ['fabricationShortage','Fabrication resource shortage','within a frontier colony'],
        ],
        social:[
            ['colonyTension','Colony social tension','amid a habitat assembly'],
            ['syntheticRightsDispute','Synthetic rights dispute','near a civic forum'],
        ],
        work:[
            ['stationDutySetback','Station duty setback','during an orbital shift rotation'],
            ['researchSetback','Research setback','inside a frontier research station'],
        ],
        institutional:[
            ['colonialAudit','Colonial oversight inquiry','near a planetary administration office'],
            ['transitInspection','Interstellar transit inspection','at a border terminal'],
        ],
    },
};
const entries=new Map();
const pools=new Map();
for(const [genre,types] of Object.entries(definitions))for(const [type,rows] of Object.entries(types)){
    const pool=rows.map(([id,label,cue])=>{
        const event=Object.freeze({key:genre+'_'+id,genre,type,label,cue});
        if(entries.has(event.key))throw Error('Duplicate ART preset event key');
        entries.set(event.key,event);return event;
    });
    pools.set(genre+'|'+type,Object.freeze(pool));
}
export const genreLabels=Object.freeze({fantasy:'Fantasy',urbanFantasy:'Urban Fantasy',scienceFiction:'Science Fiction'});
export function genrePool(genre,type){return typeof genre==='string'&&typeof type==='string'?pools.get(genre+'|'+type)??[]:[];}
export function presetEvent(key,type){const event=typeof key==='string'?entries.get(key):null;return event?.type===type?event:null;}
export function choosePresetEvent(category,unit){
    const pool=genrePool(category.presetGenre,category.type).filter(e=>!isNaturalHazardOwnedText(e.label)&&!isNaturalHazardOwnedText(e.cue)&&e.key!=='fantasy_enchantedWeather');
    return pool.length?pool[Math.floor(unit*pool.length)]:null;
}

// One authoritative membership table for built-in profiles. No cross-profile
// rows are eligible merely because they existed in the previously active list.
export const PRESET_TYPES=Object.freeze(Object.fromEntries(Object.entries({
    modern:['theft','propertyDamage','accident','illness','transport','financial','social','work','institutional','infrastructure'],
    fantasy:['supernatural','hostileEncounter','environmental','illness','theft','transport','financial','social','betrayal','institutional'],
    urbanFantasy:['supernatural','hostileEncounter','accident','illness','theft','transport','financial','social','institutional','infrastructure'],
    scienceFiction:['equipment','infrastructure','environmental','accident','illness','transport','financial','social','work','institutional'],
}).map(([name,types])=>[name,Object.freeze(types)])));
export const PRESET_NAMES=Object.freeze({modern:'Modern / Slice of Life',...genreLabels,custom:'Imported preset'});
export const GENERATED_PRESET_LIMIT=20;
export const isGeneratedPreset=name=>typeof name==='string'&&/^generated_[1-9][0-9]{0,5}$/.test(name);
export const isPresetName=name=>typeof name==='string'&&(Object.hasOwn(PRESET_NAMES,name)||isGeneratedPreset(name));
export const isUserPreset=name=>name==='custom'||isGeneratedPreset(name);
export const presetName=(name,controls)=>controls?.presetLabels?.[name]??(isGeneratedPreset(name)?'Generated preset '+name.slice('generated_'.length):PRESET_NAMES[name]);
export function generatedPresetCount(controls){
    return [controls.activePreset,...Object.keys(controls.presetProfiles??{})].filter(isGeneratedPreset).length;
}
export function presetOptions(controls){
    const generated=[...new Set([controls.activePreset,...Object.keys(controls.presetProfiles??{})].filter(isGeneratedPreset))].sort((a,b)=>Number(a.slice(10))-Number(b.slice(10)));
    const builtins=Object.keys(PRESET_TYPES);
    // The legacy singleton is not a creation option. Preserve it only when it
    // actually owns a saved profile, under an ordinary editable name.
    const legacy=controls.activePreset==='custom'||(!controls.activePreset&&!builtins.some(name=>matchesPreset(name,controls.categories)))||Object.hasOwn(controls.presetProfiles??{},'custom')&&(controls.presetProfiles.custom.length||controls.presetLabels?.custom);
    return [...builtins,...(legacy?['custom']:[]),...generated].map(name=>[name,presetName(name,controls)]);
}
export function matchesPreset(name,categories){
    if(name==='custom'||isGeneratedPreset(name))return true;
    const expected=Object.hasOwn(PRESET_TYPES,name)?PRESET_TYPES[name]:null;
    return !!expected&&categories.length===expected.length&&expected.every(type=>categories.filter(c=>c.type===type).length===1)&&categories.every(c=>name==='modern'?!Object.hasOwn(c,'presetGenre'):c.presetGenre===name);
}
