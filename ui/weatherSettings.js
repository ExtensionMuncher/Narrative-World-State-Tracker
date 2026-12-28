// CP03: presentation and explicit editor transactions only. V1/V2 engine and
// assessment/persistence contracts remain owned by their existing modules.
import { nwstToast, captureChatScope, isChatScopeActive } from '../utils.js?v=1.4.6';
import { getCurrentDay } from '../data/worldState.js?v=1.4.6';
import { captureWeatherAssessmentGuard } from '../data/storage.js?v=1.4.6';
import { getWeatherProfilesState, saveWeatherProfilesState, setActiveWeatherProfile, deleteWeatherProfile, makeDefaultWeatherProfile, upsertWeatherProfile, profileSummary, WEATHER_EVENT_DEFS, REGIONAL_HAZARD_LEVELS } from '../data/severeWeather.js?v=1.4.6';
import { observationSummary, atmosphericProjection, environmentalProjection, geologicalProjection } from '../data/hazardObservations.js?v=1.4.6';
import { NATURAL_HAZARD_DEFS } from '../data/naturalHazards.js?v=1.4.6';
import { ASSESSMENT_IDS, setWeatherAssessment, invalidateWeatherAssessment, missingAssessmentIds } from '../data/weatherAssessments.js?v=1.4.6';
import { analyzeSettingContextToWeatherProfile, analyzeRegionalHazardsForProfiles, planWeatherProfileReconciliation } from '../llm/weatherProfile.js?v=1.4.6';

const tabs = ['Overview','Weather','Geological','Environmental','Profiles','History'];
const slug = s => s.toLowerCase();
const esc = v => String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const tagList = s => [...new Set(String(s||'').split(',').map(v=>v.trim()).filter(Boolean))];
const copy = x => JSON.parse(JSON.stringify(x));
const eq = (a,b) => JSON.stringify(a)===JSON.stringify(b);
const labelFor = id => WEATHER_EVENT_DEFS[id]?.label || ({flood:'Flooding',landslide:'Landslides',debris_flow:'Mudslides / Debris Flows',downburst:'Downbursts / Microbursts',derecho:'Derechos',wildfire:'Wildfires',tornado:'Tornadoes',earthquake:'Earthquakes',aftershock:'Aftershocks',tsunami:'Tsunamis',avalanche:'Avalanches',volcanic_eruption:'Volcanic Eruptions',hail:'Hail'}[id] ?? id.replace(/_/g,' ').replace(/\b\w/g,c=>c.toUpperCase()));
const btn = (id,text,extra='') => `<button type="button" class="menu_button nwst-btn${extra}" id="${id}">${text}</button>`;
const toggle = (id,title,sub='') => `<div class="nwst-setting-row"><div><label class="nwst-setting-label" for="${id}">${title}</label>${sub?`<div class="nwst-setting-sub">${sub}</div>`:''}</div><label class="nwst-toggle"><input type="checkbox" id="${id}" aria-label="${title}"><span class="nwst-slider"></span></label></div>`;
const panel = (name,body) => `<section id="nwst-weather-pane-${name}" role="tabpanel" aria-labelledby="nwst-weather-tab-${name}" data-weather-pane="${name}" ${name==='overview'?'':'hidden'}>${body}</section>`;
const hazardSection = (key,title,subtitle='') => `<div class="nwst-weather-section" data-weather-profile-required><div class="nwst-setting-label">${title}</div>${subtitle?`<div class="nwst-setting-sub">${subtitle}</div>`:''}<div class="nwst-weather-assessment-grid" data-weather-assessments="${key}"></div></div>`;
const field = (key,title,placeholder='') => `<label class="nwst-weather-field"><span>${title}</span><input class="text_pole" id="nwst-weather-${key}" data-weather-field="${key}" type="text" placeholder="${placeholder}"></label>`;

export function weatherSettingsMarkup() {
    return `<div id="nwst-weather-settings" class="nwst-card nwst-weather-settings">
        <label class="nwst-weather-field"><span>Active Weather Profile</span><select class="text_pole" id="nwst-weather-profile-select"></select></label>
        <div class="nwst-tabs nwst-weather-tabs" role="tablist" aria-label="Severe Weather submenus">
            ${tabs.map((name,i)=>`<button type="button" id="nwst-weather-tab-${slug(name)}" class="nwst-tab nwst-cl-tab${i===0?' nwst-tab-on':''}" role="tab" aria-selected="${i===0}" aria-controls="nwst-weather-pane-${slug(name)}" tabindex="${i===0?0:-1}" data-weather-tab="${slug(name)}">${name}</button>`).join('')}
        </div>
        <div id="nwst-weather-regional-hazards">
        ${panel('overview',`
            ${toggle('nwst-weather-enabled','Enable Severe Weather','Roll only on story-day advancement. Regenerating the forecast never rerolls weather.')}
            ${toggle('nwst-weather-affect-forecast','Affect 7-Day Forecast')}
            ${toggle('nwst-weather-show-home','Show current system on Home')}
            ${toggle('nwst-weather-inject-natural','Inject confirmed natural hazards','Independent of forecast impact; requires Current Day injection. No future geological predictions.')}
            <div class="nwst-weather-section"><div class="nwst-setting-label">Current weather system</div><div id="nwst-weather-current-system" class="nwst-setting-sub"></div></div>
            <div class="nwst-weather-section"><div class="nwst-setting-label">Environmental observations</div><div id="nwst-weather-observations" class="nwst-setting-sub"></div></div>
            <div class="nwst-weather-section"><div class="nwst-setting-label">Profile assessments</div><div id="nwst-weather-assessment-summary" class="nwst-setting-sub"></div></div>
            <div class="nwst-setting-sub">Weather is deterministic and per-chat. The forecast model renders the result. Atmospheric, environmental and geological generation are independently opt-in. Confirmed hazards constrain narration; weather-facing hazards constrain forecasts. No future earthquake predictions.</div>
        `)}
        ${panel('weather',`
            <div class="nwst-weather-section" data-weather-profile-required>
                <div class="nwst-setting-label">Weather Overrides</div>
                <div class="nwst-setting-sub">Manual V1 events for this profile. Override edits are saved with the profile.</div>
                <div id="nwst-weather-overrides-list"></div>
                <div class="nwst-btn-row">${btn('nwst-weather-add-override','+ Add Override')}${btn('nwst-weather-clear-system','Clear Generated Weather')}</div>
            </div>
            ${hazardSection('legacy','Severe weather likelihoods','Original 13 event families; Neutral applies no extra multiplier.')}
            <div class="nwst-weather-section" data-weather-profile-required>
                <div class="nwst-setting-label">Atmospheric hazard generation</div>
                <label class="nwst-weather-field"><span>Atmospheric simulation</span><select class="text_pole" data-weather-field="atmosphericEnabled" id="nwst-weather-atmospheric-enabled"><option value="false">Disabled</option><option value="true">Enabled</option></select></label>
                <label class="nwst-weather-field"><span>Atmospheric frequency</span><select class="text_pole" data-weather-field="atmosphericFrequency" id="nwst-weather-atmospheric-frequency"><option value="">Select frequency</option><option value="rare">Rare</option><option value="occasional">Occasional</option><option value="active">Active</option></select></label>
                <div class="nwst-setting-sub">Requires an assessed hazard, eligible active weather parent, and successful story-day advance. Independent of V1 frequency. Turning off formation does not delete existing incidents.</div>
                <div id="nwst-weather-atmospheric-status" class="nwst-setting-sub"></div>
                <div id="nwst-weather-atmospheric-active"></div>
            </div>
            ${hazardSection('atmospheric','Additional atmospheric hazards','Each valid assessment gates its own conditional opportunity.')}
        `)}
        ${panel('geological',`
            <div class="nwst-weather-section" data-weather-profile-required>
                <div class="nwst-setting-label">Geological hazard generation</div>
                <label class="nwst-weather-field"><span>Geological simulation</span><select class="text_pole" data-weather-field="geologicalEnabled" id="nwst-weather-geological-enabled"><option value="false">Disabled</option><option value="true">Enabled</option></select></label>
                <label class="nwst-weather-field"><span>Geological frequency</span><select class="text_pole" data-weather-field="geologicalFrequency" id="nwst-weather-geological-frequency"><option value="">Select frequency</option><option value="rare">Rare</option><option value="occasional">Occasional</option><option value="active">Active</option></select></label>
                <div class="nwst-setting-sub">Independent of weather frequency. Requires a current hazard assessment; local secondary hazards require a recorded eligible parent. No future earthquake predictions. Turning off formation preserves existing incidents.</div>
                <div id="nwst-weather-geological-status" class="nwst-setting-sub"></div>
                <div id="nwst-weather-geological-active"></div>
            </div>
            ${hazardSection('geological','Geological hazards','Each current assessment gates its own opportunity.')}
        `)}
        ${panel('environmental',`
            <div class="nwst-weather-section" data-weather-profile-required>
                <div class="nwst-setting-label">Environmental hazard generation</div>
                <label class="nwst-weather-field"><span>Environmental simulation</span><select class="text_pole" data-weather-field="environmentalEnabled" id="nwst-weather-environmental-enabled"><option value="false">Disabled</option><option value="true">Enabled</option></select></label>
                <label class="nwst-weather-field"><span>Environmental frequency</span><select class="text_pole" data-weather-field="environmentalFrequency" id="nwst-weather-environmental-frequency"><option value="">Select frequency</option><option value="rare">Rare</option><option value="occasional">Occasional</option><option value="active">Active</option></select></label>
                <div class="nwst-setting-sub">Uses committed weather evidence, regional susceptibility and eligible active systems. Unknown observations do not count as dry or wet days. Turning off formation preserves existing incidents.</div>
                <div id="nwst-weather-environmental-status" class="nwst-setting-sub"></div>
                <div id="nwst-weather-environmental-active"></div>
            </div>
            ${hazardSection('environmental','Environmental hazards','Each current assessment gates its own opportunity.')}
        `)}
        ${panel('profiles',`
            <div class="nwst-btn-row nwst-weather-section">${btn('nwst-weather-new-profile','+ New')}${btn('nwst-weather-analyze-setting','Analyze Setting Context')}${btn('nwst-weather-duplicate-profile','Duplicate')}${btn('nwst-weather-delete-profile','Delete',' nwst-btn-danger')}</div>
            <div id="nwst-weather-profile-editor" data-weather-profile-required class="nwst-weather-section">
                ${field('name','Name')}
                <label class="nwst-weather-field"><span>Frequency (V1)</span><select class="text_pole" data-weather-field="frequency" id="nwst-weather-frequency"><option value="rare">Rare</option><option value="occasional">Occasional</option><option value="active">Active</option></select></label>
                ${field('climate','Climate tags','temperate, humid, subtropical')}
                ${field('terrain','Terrain tags','urban, mountainous, coastal')}
                ${field('characteristics','Characteristics','harsh winters, rainy season')}
                <label class="nwst-weather-field"><span>Notes</span><textarea class="text_pole" id="nwst-weather-notes" data-weather-field="notes" rows="3" placeholder="Weather-relevant notes for this region/profile"></textarea></label>
                <div class="nwst-weather-section"><div id="nwst-weather-reconcile-status" class="nwst-setting-sub"></div><div class="nwst-btn-row">${btn('nwst-weather-analyze-hazards','Update Active Profile Hazards')}</div><div class="nwst-setting-sub">Requests only missing or invalidated fields. Save draft edits before updating if they should inform the assessment.</div></div>
            </div>
        `)}
        ${panel('history',`<div class="nwst-setting-label">Weather history</div><div class="nwst-setting-sub">Recorded completed V1 systems for the active profile (up to 30).</div><div id="nwst-weather-history"></div><div class="nwst-setting-label">Completed atmospheric hazards</div><div class="nwst-setting-sub">Up to 90 incidents, including recovery.</div><div id="nwst-weather-atmospheric-history"></div><div class="nwst-setting-label">Completed environmental hazards</div><div class="nwst-setting-sub">Up to 90 incidents, including recovery.</div><div id="nwst-weather-environmental-history"></div><div class="nwst-setting-label">Completed geological hazards</div><div class="nwst-setting-sub">Up to 90 incidents, including recovery.</div><div id="nwst-weather-geological-history"></div>`)}
        </div>
        <div id="nwst-weather-empty" class="nwst-setting-sub" hidden>Create or select a Weather Profile in Profiles.</div>
        <div id="nwst-weather-draft-bar" class="nwst-weather-section" data-weather-profile-required>
            <div id="nwst-weather-draft-status" class="nwst-setting-sub" role="status" aria-live="polite"></div>
            <div class="nwst-btn-row">${btn('nwst-weather-save-profile','Save Weather Profile')}${btn('nwst-weather-discard','Discard Changes')}</div>
        </div>
    </div>`;
}

let view = null;
let busy = null;
let reconciling = null;
let onProfileChange = async()=>{};
let selectedTab = 'overview';
const rootNow = () => document.getElementById('nwst-weather-settings');
const active = state => state.profiles.find(p=>p.id===state.activeProfileId)||null;
const el = id => document.getElementById(id);
const own = scope => !!scope && isChatScopeActive(scope);
const sameView = (scope,profileId) => view && own(view.scope) && own(scope) && view.profileId===profileId;
const fields = r => Array.from(r?.querySelectorAll('[data-weather-field], .nwst-weather-hazard-level, [data-override-field]')||[]);
const fieldKey = x => x.dataset.weatherField ? 'profile:'+x.dataset.weatherField : x.dataset.eventId ? 'hazard:'+x.dataset.eventId : 'override:'+x.closest('[data-override-key]').dataset.overrideKey+':'+x.dataset.overrideField;
const val = x => x.value;
function draftEntries(v=view) {
    const out=new Map();
    if(!v)return out;
    for(const x of fields(v.root)){
        const key=fieldKey(x),base=v.baseline.get(key);
        if(base!==undefined&&val(x)!==base.value)out.set(key,{...base,draft:val(x)});
    }
    return out;
}
function syncDraftStatus() {
    if(!view||view.root!==rootNow())return;
    const count=draftEntries().size;
    const status=el('nwst-weather-draft-status');
    if(status)status.textContent=count?`${count} unsaved ${count===1?'change':'changes'} — Save or Discard.`:'';
    updateControls();
}
function showTab(tab,focus=false) {
    if(!tabs.some(x=>slug(x)===tab))tab='overview';
    selectedTab=tab;
    const r=rootNow();if(!r)return;
    for(const b of r.querySelectorAll('[data-weather-tab]')){
        const on=b.dataset.weatherTab===tab;
        b.classList.toggle('nwst-tab-on',on);b.setAttribute('aria-selected',String(on));b.tabIndex=on?0:-1;
        if(on&&focus)b.focus();
    }
    for(const p of r.querySelectorAll('[data-weather-pane]'))p.hidden=p.dataset.weatherPane!==tab;
    const empty=el('nwst-weather-empty');if(empty)empty.hidden=!!view?.profileId||['overview','profiles','history'].includes(tab);
}
function profileValues(p) {
    const domain=p?.naturalHazards?.schemaVersion===1?p.naturalHazards.domains?.atmospheric:null;
    const env=p?.naturalHazards?.schemaVersion===1?p.naturalHazards.domains?.environmental:null;
    const geo=p?.naturalHazards?.schemaVersion===1?p.naturalHazards.domains?.geological:null;
    return {geologicalEnabled:geo?.enabled===true?'true':'false',geologicalFrequency:['rare','occasional','active'].includes(geo?.frequency)?geo.frequency:'',environmentalEnabled:env?.enabled===true?'true':'false',environmentalFrequency:['rare','occasional','active'].includes(env?.frequency)?env.frequency:'',atmosphericEnabled:domain?.enabled===true?'true':'false',atmosphericFrequency:['rare','occasional','active'].includes(domain?.frequency)?domain.frequency:'',name:p?.name||'',frequency:p?.frequency||'occasional',climate:(p?.climate||[]).join(', '),terrain:(p?.terrain||[]).join(', '),characteristics:(p?.characteristics||[]).join(', '),notes:p?.notes||''};
}
function overrideEntries(p) {
    const list=p?.overrides||[];
    // A missing/duplicate legacy ID cannot identify an override across list
    // changes. Its index fallback is used only against the exact old row.
    return list.map((o,i)=>({o,i,key:o.id && list.filter(x=>x.id===o.id).length===1?'id:'+encodeURIComponent(String(o.id)):'legacy:'+i}));
}
function overrideValues(o,day) {
    return {type:o.type||'severe_thunderstorm',severity:o.severity||'severe',start:String(Math.max(0,Number(o.startElapsedDay??day)-day)),duration:String(Math.max(1,Number(o.durationDays||Math.ceil((o.durationHours||24)/24)))),time:o.timeOfDay||'all day',name:o.customName||'',desc:o.description||''};
}
const option = (id,text,sel) => `<option value="${esc(id)}"${id===sel?' selected':''}>${esc(text)}</option>`;
const overrideField = (name,text,html) => `<label class="nwst-weather-field"><span>${text}</span>${html}</label>`;
function renderOverrides(p,day) {
    const r=el('nwst-weather-overrides-list');if(!r)return;
    r.innerHTML=overrideEntries(p).map(({o,key},idx)=>{
        const v=overrideValues(o,day);
        const typeOptions=Object.entries(WEATHER_EVENT_DEFS).map(([id,d])=>option(id,d.icon+' '+d.label,v.type)).join('')+option('custom','Custom',v.type);
        return `<div class="nwst-card nwst-weather-override-row" data-override-key="${esc(key)}" data-index="${idx}">
          <div class="nwst-weather-override-header"><span>${esc(v.name||labelFor(v.type))}</span><button class="menu_button nwst-btn-danger nwst-weather-ov-remove" type="button" aria-label="Remove override ${idx+1}">×</button></div>
          <div class="nwst-weather-override-grid">
           ${overrideField('type','Event',`<select class="text_pole nwst-weather-ov-type" data-override-field="type">${typeOptions}</select>`)}
           ${overrideField('severity','Severity',`<select class="text_pole nwst-weather-ov-severity" data-override-field="severity">${['moderate','severe','extreme'].map(x=>option(x,x[0].toUpperCase()+x.slice(1),v.severity)).join('')}</select>`)}
           ${overrideField('start','Starts in (days)',`<input class="text_pole nwst-weather-ov-start" data-override-field="start" type="number" min="0" value="${esc(v.start)}">`)}
           ${overrideField('duration','Duration (days)',`<input class="text_pole nwst-weather-ov-duration" data-override-field="duration" type="number" min="1" max="30" value="${esc(v.duration)}">`)}
           ${overrideField('time','Time of day',`<select class="text_pole nwst-weather-ov-time" data-override-field="time">${['morning','afternoon','evening','overnight','all day'].map(x=>option(x,x,v.time)).join('')}</select>`)}
          </div>
          ${overrideField('name','Custom name (optional)',`<input class="text_pole nwst-weather-ov-name" data-override-field="name" value="${esc(v.name)}">`)}
          ${overrideField('desc','Constraint notes',`<textarea class="text_pole nwst-weather-ov-desc" data-override-field="desc" rows="2">${esc(v.desc)}</textarea>`)}
        </div>`;
    }).join('')||'<div class="nwst-setting-sub">No overrides for this profile.</div>';
}
function renderRegionalHazards(p) {
    const r=el('nwst-weather-regional-hazards');if(!r)return;
    r.dataset.profileId=p?.id||'';
    const map=p?.naturalHazards?.schemaVersion===1?p.naturalHazards.assessments:null;
    const statuses={unassessed:'Not assessed',invalid:'Invalid',invalidated:'Pending reassessment',ambiguous_legacy:'Legacy (unverified)'};
    for(const group of r.querySelectorAll('[data-weather-assessments]')){
        const ids=ASSESSMENT_IDS.filter(id=>(NATURAL_HAZARD_DEFS[id]?.domain??'legacy')===group.dataset.weatherAssessments);
        group.innerHTML=!p?'':!map?'<div class="nwst-setting-sub">Unsupported assessment schema; no changes allowed.</div>':ids.map(id=>{
            const a=map[id];
            const status=statuses[a?.status]|| (a?.level===0?(WEATHER_EVENT_DEFS[id]?'Unsuitable (legacy multiplier unchanged)':'Unsuitable'):REGIONAL_HAZARD_LEVELS[a?.level]?.label||'Unknown');
            const source=a?.manualLock?' · locked':a?.provenance?' · '+a.provenance.replace(/_/g,' '):'';
            return `<label class="nwst-weather-assessment"><span>${esc(labelFor(id))}</span><span class="nwst-setting-sub">${esc(status+source)}</span><select class="text_pole nwst-weather-hazard-level" data-event-id="${esc(id)}"><option value="">Keep current</option><option value="invalidate">Request reassessment</option>${Object.entries(REGIONAL_HAZARD_LEVELS).map(([k,v])=>option(k,'Manual: '+v.label,'')).join('')}${WEATHER_EVENT_DEFS[id]?'':option('0','Manual: Unsuitable (0)','')}</select></label>`;
        }).join('');
    }
    const n=p&&map?missingAssessmentIds(p).length:null;
    const text=n===null?(p?'Unsupported assessment schema.':'No active Weather Profile.'):`${ASSESSMENT_IDS.length-n} preserved / assessed · ${n} missing or invalidated`;
    if(el('nwst-weather-assessment-summary'))el('nwst-weather-assessment-summary').textContent=text;
    if(el('nwst-weather-reconcile-status'))el('nwst-weather-reconcile-status').textContent=text;
}
function renderHistory(p) {
    const r=el('nwst-weather-history');if(!r)return;
    r.innerHTML=p?.history?.length?p.history.slice().reverse().map(h=>`<div class="nwst-card nwst-weather-history-entry"><div class="nwst-setting-label">${esc(h.icon||'')} ${esc(h.label||labelFor(h.type||'Weather system'))}</div><div class="nwst-setting-sub">${esc(h.severity||'Unknown severity')} · ${esc(h.source==='override'?'Manual override':'Generated system')}${Number.isFinite(h.startsElapsedDay)?' · Story day '+esc(h.startsElapsedDay):''}${Number.isFinite(h.endedElapsedDay)?' → '+esc(h.endedElapsedDay):''}${Number.isFinite(h.durationHours)?' · '+esc(h.durationHours)+'h':''}</div></div>`).join(''):'<div class="nwst-setting-sub">No recorded weather history for this profile.</div>';
}
function updateControls() {
    const r=rootNow();if(!r)return;
    const blocked=!!busy&&own(busy.scope);
    const assessing=!!reconciling&&own(reconciling.scope);
    const has=!!view?.profileId;
    const connected=!!view?.scope&&own(view.scope);
    for(const x of r.querySelectorAll('input,select,textarea,button:not([data-weather-tab])')){
        const required=x.closest('[data-weather-profile-required]')||['nwst-weather-duplicate-profile','nwst-weather-delete-profile'].includes(x.id);
        x.disabled=!connected||blocked||!!required&&!has||x.id==='nwst-weather-analyze-hazards'&&assessing;
    }
    for(const id of ['nwst-debug-assign-weather-profile','nwst-debug-backfill-weather-hazards']){
        const x=el(id);if(x)x.disabled=!connected||blocked||(id.includes('backfill')&&assessing);
    }
    const discard=el('nwst-weather-discard');if(discard)discard.disabled||=draftEntries().size===0;
    for(const [id,label] of [['nwst-weather-analyze-hazards','Update Active Profile Hazards'],['nwst-debug-backfill-weather-hazards','Backfill Regional Hazards']]){
        const x=el(id);if(x)x.textContent=assessing&&reconciling.buttonId===id?'⏳ Reconciling...':label;
    }
}

export function renderWeatherProfileUI({discard=false}={}) {
    const r=rootNow();if(!r)return;
    const scope=captureChatScope();
    const chatId=scope?.chatId;
    const state=chatId?getWeatherProfilesState(chatId):{profiles:[],activeProfileId:null,enabled:false,affectForecast:true,showOnHome:true};
    const p=active(state);
    const old=view;
    const preserve=!discard&&sameView(scope,p?.id||null);
    const drafts=preserve?draftEntries(old):new Map();
    if(!discard&&old&&!preserve&&draftEntries(old).size)nwstToast('Unsaved weather edits discarded because the active chat or profile changed.','warning');
    if(!old||!own(old.scope))selectedTab='overview';
    view={root:r,scope,profileId:p?.id||null,baseline:new Map(),day:chatId?(getCurrentDay(chatId)?.elapsedStoryDays||0):0,editGuard:preserve&&drafts.size?old.editGuard:(chatId?captureWeatherAssessmentGuard(chatId):()=>false)};
    const select=el('nwst-weather-profile-select');
    select.innerHTML=state.profiles.length?(!p?'<option value="">Select Weather Profile</option>':'')+state.profiles.map(q=>option(q.id,q.name,state.activeProfileId)).join(''):'<option value="">No Weather Profiles</option>';
    select.value=state.activeProfileId||'';
    for(const [id,k,defaultValue] of [['nwst-weather-enabled','enabled',false],['nwst-weather-affect-forecast','affectForecast',true],['nwst-weather-show-home','showOnHome',true],['nwst-weather-inject-natural','injectNaturalHazards',true]]){const control=el(id);if(control)control.checked=state[k]??defaultValue;}
    for(const x of r.querySelectorAll('[data-weather-profile-required]'))x.hidden=!p;
    for(const x of r.querySelectorAll('[data-weather-field]'))x.value=profileValues(p)[x.dataset.weatherField];
    const observationStatus=el('nwst-weather-observations');if(observationStatus)observationStatus.textContent=observationSummary(p,view.day);
    el('nwst-weather-current-system').textContent=!p?'No active Weather Profile.':p.activeSystem?`${p.activeSystem.icon||'⚠️'} ${p.activeSystem.severity} ${p.activeSystem.label}`:`${profileSummary(p)||'No climate/terrain tags yet'} · no severe weather active.`;
    const atmospheric=atmosphericProjection(p,view.day,state.enabled===true);
    const status=el('nwst-weather-atmospheric-status');if(status)status.textContent=atmospheric.status;
    const incidentRows=(rows,empty)=>rows.length?rows.slice().reverse().map(h=>`<div class="nwst-card nwst-weather-history-entry"><div class="nwst-setting-label">${esc(h.label)} · ${esc(h.severity)}</div><div class="nwst-setting-sub">${esc(h.phase)} · Story day ${esc(h.startElapsedDay)} · ${esc(h.durationHours)}h · recovery through day ${esc(h.recoveryEndElapsedDay)} · Parent: ${esc(labelFor(h.parentType))}</div></div>`).join(''):`<div class="nwst-setting-sub">${esc(empty)}</div>`;
    const activeList=el('nwst-weather-atmospheric-active');if(activeList)activeList.innerHTML=incidentRows(atmospheric.active,'No active or recovering atmospheric incidents.');
    const completed=el('nwst-weather-atmospheric-history');if(completed)completed.innerHTML=incidentRows(atmospheric.history,'No completed atmospheric incidents.');
    const environmental=environmentalProjection(p,view.day,state.enabled===true);
    const envStatus=el('nwst-weather-environmental-status');if(envStatus)envStatus.textContent=environmental.status;
    const envRows=(rows,empty)=>rows.length?rows.slice().reverse().map(h=>`<div class="nwst-card nwst-weather-history-entry"><div class="nwst-setting-label">${esc(h.label)} · ${esc(h.severity)}</div><div class="nwst-setting-sub">${esc(h.phase)} · Story day ${esc(h.startElapsedDay)}–${esc(h.endElapsedDay)} · recovery through day ${esc(h.recoveryEndElapsedDay)}</div></div>`).join(''):`<div class="nwst-setting-sub">${esc(empty)}</div>`;
    const envActive=el('nwst-weather-environmental-active');if(envActive)envActive.innerHTML=envRows(environmental.active,'No active or recovering environmental incidents.');
    const envCompleted=el('nwst-weather-environmental-history');if(envCompleted)envCompleted.innerHTML=envRows(environmental.history,'No completed environmental incidents.');
    const geological=geologicalProjection(p,view.day,state.enabled===true);
    const geoStatus=el('nwst-weather-geological-status');if(geoStatus)geoStatus.textContent=geological.status;
    const geoRows=(rows,empty)=>rows.length?rows.slice().reverse().map(h=>`<div class="nwst-card nwst-weather-history-entry"><div class="nwst-setting-label">${esc(h.label)} · ${esc(h.severity)}</div><div class="nwst-setting-sub">${esc(h.phase)} · Story day ${esc(h.startElapsedDay)}–${esc(h.endElapsedDay)} · recovery through day ${esc(h.recoveryEndElapsedDay)}${h.sourceBand?' · Source: '+esc(h.sourceBand)+' ('+esc(h.sourceKind)+')':''}</div></div>`).join(''):`<div class="nwst-setting-sub">${esc(empty)}</div>`;
    const geoActive=el('nwst-weather-geological-active');if(geoActive)geoActive.innerHTML=geoRows(geological.active,'No active or recovering geological incidents.');
    const geoCompleted=el('nwst-weather-geological-history');if(geoCompleted)geoCompleted.innerHTML=geoRows(geological.history,'No completed geological incidents.');
    renderRegionalHazards(p);renderOverrides(p,view.day);renderHistory(p);
    const entries=overrideEntries(p);
    const legacyList=copy(p?.overrides||[]);
    for(const x of fields(r)){
        const key=fieldKey(x),row=x.closest('[data-override-key]');
        const base={value:val(x),...(x.dataset.eventId?{assessment:copy(p?.naturalHazards?.assessments?.[x.dataset.eventId]??null)}:{}),...(row?{override:copy(entries.find(e=>e.key===row.dataset.overrideKey).o),day:view.day,...(row.dataset.overrideKey.startsWith('legacy:')?{legacyList}:{})}:{})};
        const d=drafts.get(key);
        if(d&&(!row||!row.dataset.overrideKey.startsWith('legacy:')||eq(base.override,d.override))){
            // Keep original value/row for conflict detection, even if a
            // concurrent confirmed refresh changed the backing value.
            x.value=d.draft;
            view.baseline.set(key,{...d,value:d.value});
            drafts.delete(key);
        }else view.baseline.set(key,base);
    }
    if(drafts.size)nwstToast('Some unsaved weather edits no longer have a matching field. Review the current profile.','warning');
    showTab(selectedTab);syncDraftStatus();
}

// Sable R1: refresh only assessment badge DOM after successful model work.
// Keep same-owner, same-profile unsaved selections across replacement.
export function refreshReconciledWeatherAssessments() {
    const scope=captureChatScope();if(!scope||!view||!own(view.scope)||view.root!==rootNow())return;
    const p=active(getWeatherProfilesState(scope.chatId));
    if(!p||p.id!==view.profileId)return;
    const drafts=draftEntries();
    renderRegionalHazards(p);
    for(const x of view.root.querySelectorAll('.nwst-weather-hazard-level')){
        const key=fieldKey(x),d=drafts.get(key);
        if(d&&Array.from(x.options).some(o=>o.value===d.draft))x.value=d.draft;
        view.baseline.set(key,d?{...d,value:d.value}:{value:'',assessment:copy(p.naturalHazards?.assessments?.[x.dataset.eventId]??null)});
    }
    syncDraftStatus();
}

function assertView(scope,state) {
    if(!own(scope)||!sameView(scope,state.activeProfileId||null)||view.root!==rootNow())throw Error('Weather editor changed. Reopen Settings and retry.');
}
function current(scope) {
    if(!own(scope))throw Error('Active conversation changed.');
    const state=getWeatherProfilesState(scope.chatId);assertView(scope,state);return state;
}
async function confirmDiscard() {
    if(!draftEntries().size)return true;
    const c=globalThis.SillyTavern.getContext();
    return !!await c.callGenericPopup('Discard unsaved Weather Profile changes and continue?',c.POPUP_TYPE.CONFIRM,'');
}
async function mutate(action,{discard=false}={}) {
    const scope=captureChatScope();
    if(!scope||busy&&own(busy.scope))return;
    const job={scope};busy=job;updateControls();
    try{
        const initialId=current(scope).activeProfileId;
        if(discard&&!await confirmDiscard())return;
        if(!own(scope))return;
        if(current(scope).activeProfileId!==initialId)throw Error('Active Weather Profile changed. Review and retry.');
        await action(scope);
    }catch(e){if(own(scope))nwstToast('Weather: '+(e?.message||e),'error');}
    finally{
        if(busy===job)busy=null;
        if(own(scope)){renderWeatherProfileUI();updateControls();}
    }
}
async function switched(scope,before,action) {
    if(!own(scope))return;
    // After a confirmed selection change, clear only this owner's old draft.
    renderWeatherProfileUI({discard:true});
    await onProfileChange(before,getWeatherProfilesState(scope.chatId),action,scope);
    if(own(scope))refreshHome();
}
function refreshHome(){globalThis.window?.nwstRefreshTabs?.('home');}
export function applyWeatherEditorDraft(state,drafts,elapsedDay) {
    const p=active(state);if(!p)throw Error('Select a Weather Profile first.');
    const values=profileValues(p);
    const entries=overrideEntries(p);
    const originalOverrides=copy(p.overrides||[]);
    for(const [key,d] of drafts){
        if(key.startsWith('profile:')){
            const k=key.slice(8);
            if(values[k]!==d.value)throw Error('A profile field changed since editing. Discard changes and reopen before saving.');
            if(['atmosphericEnabled','atmosphericFrequency','environmentalEnabled','environmentalFrequency','geologicalEnabled','geologicalFrequency'].includes(k)){
                if(p.naturalHazards?.schemaVersion!==1)throw Error('Unsupported assessment schema.');
                const domain=k.startsWith('atmospheric')?'atmospheric':k.startsWith('environmental')?'environmental':'geological', enabled=k.endsWith('Enabled');
                if(enabled&&!['true','false'].includes(d.draft)||!enabled&&!['','rare','occasional','active'].includes(d.draft))throw Error('Invalid hazard domain setting.');
                p.naturalHazards.domains??={};
                p.naturalHazards.domains[domain]??={enabled:false,frequency:null};
                if(enabled)p.naturalHazards.domains[domain].enabled=d.draft==='true';
                else p.naturalHazards.domains[domain].frequency=d.draft||null;
            }else if(k==='frequency')p.frequency=d.draft;
            else if(['climate','terrain','characteristics'].includes(k))p[k]=tagList(d.draft);
            else p[k]=k==='name'?(d.draft.trim()||p.name):d.draft.trim();
        }
    }
    for(const [key,d] of drafts){
        if(key.startsWith('hazard:')){
            const id=key.slice(7);if(!ASSESSMENT_IDS.includes(id))continue;
            if(p.naturalHazards?.schemaVersion!==1)throw Error('Unsupported assessment schema.');
            // A manual choice may intentionally supersede the one fresh LLM
            // assessment of this missing field, but never a newer manual edit
            // or explicit invalidation. Preserve the rendered record through
            // every redraw, including focused reconciliation.
            const latest=p.naturalHazards.assessments[id]??null;
            if(Object.hasOwn(d,'assessment')&&!eq(latest,d.assessment)){
                const base=d.assessment;
                const oneModelUpdate=latest?.provenance==='llm'&&!latest.manualLock
                    && ['assessed','unsuitable'].includes(latest.status)
                    && !base?.manualLock
                    && latest.fieldRevision===(base?.fieldRevision??0)+1;
                if(!oneModelUpdate)throw Error('A hazard assessment changed since editing. Discard changes and reopen before saving.');
            }
            if(d.draft==='invalidate')invalidateWeatherAssessment(p,id);
            else setWeatherAssessment(p,id,d.draft==='0'?0:d.draft,'manual');
        }
    }
    // Preserve untouched override fields, enabled flags, exact sub-day
    // duration and absolute start. Only explicit edits change those values.
    for(const entry of entries){
        const prefix='override:'+entry.key+':';
        const edits=[...drafts].filter(([key])=>key.startsWith(prefix));
        if(!edits.length)continue;
        if(edits.some(([,d])=>!eq(entry.o,d.override)||(entry.key.startsWith('legacy:')&&Object.hasOwn(d,'legacyList')&&!eq(originalOverrides,d.legacyList))))throw Error('An override changed since editing. Discard changes and reopen before saving.');
        for(const [key,d] of edits){
            const k=key.slice(prefix.length),v=d.draft;
            if(k==='start'){entry.o.startElapsedDay=elapsedDay+Math.max(0,parseInt(v,10)||0);}
            else if(k==='duration'){const n=Math.max(1,Math.min(30,parseInt(v,10)||1));entry.o.durationDays=n;entry.o.durationHours=n*24;}
            else if(k==='time')entry.o.timeOfDay=v;
            else if(k==='name')entry.o.customName=v.trim();
            else if(k==='desc')entry.o.description=v.trim();
            else entry.o[k]=v;
        }
    }
    for(const key of drafts.keys())if(key.startsWith('override:')&&!entries.some(e=>key.startsWith('override:'+e.key+':')))throw Error('An edited override no longer exists.');
    return drafts.size;
}
async function reconcile(all,button) {
    const scope=captureChatScope();if(!scope||reconciling&&own(reconciling.scope)||busy&&own(busy.scope))return;
    const job={scope,buttonId:button.id};reconciling=job;updateControls();
    try{
        const state=current(scope),p=active(state);
        const ids=all?undefined:p?[p.id]:[];
        const count=planWeatherProfileReconciliation(state,ids).reduce((n,x)=>n+x.hazardIds.length,0);
        if(!count){nwstToast('Weather Profiles are up to date. No LLM requests needed.','info');return;}
        const updated=await analyzeRegionalHazardsForProfiles(scope.chatId,{...(all?{}:{profileIds:ids}),silent:true});
        if(!own(scope))return;
        refreshReconciledWeatherAssessments();
        const remaining=planWeatherProfileReconciliation(getWeatherProfilesState(scope.chatId),ids).reduce((n,x)=>n+x.hazardIds.length,0);
        nwstToast(`Updated ${updated.length} profile(s); ${remaining} assessment(s) remaining.`,remaining?'warning':'success');
    }catch(e){if(own(scope))nwstToast('Regional Hazards reconciliation failed: '+e.message,'error');}
    finally{if(reconciling===job)reconciling=null;updateControls();}
}

export function wireWeatherSettings({recordProfileChange}={}) {
    const r=rootNow();if(!r||r.dataset.wired)return;
    r.dataset.wired='1';onProfileChange=recordProfileChange||onProfileChange;
    const bind=(id,event,fn)=>el(id)?.addEventListener(event,fn);
    for(const b of r.querySelectorAll('[data-weather-tab]')){
        b.addEventListener('click',()=>showTab(b.dataset.weatherTab));
        b.addEventListener('keydown',e=>{
            const i=tabs.findIndex(t=>slug(t)===b.dataset.weatherTab);
            const next=e.key==='ArrowRight'?(i+1)%tabs.length:e.key==='ArrowLeft'?(i+tabs.length-1)%tabs.length:e.key==='Home'?0:e.key==='End'?tabs.length-1:null;
            if(next!==null){e.preventDefault();showTab(slug(tabs[next]),true);}
        });
    }
    r.addEventListener('input',syncDraftStatus);r.addEventListener('change',syncDraftStatus);
    for(const [id,key] of [['nwst-weather-enabled','enabled'],['nwst-weather-affect-forecast','affectForecast'],['nwst-weather-show-home','showOnHome'],['nwst-weather-inject-natural','injectNaturalHazards']])bind(id,'change',e=>{
        const checked=e.target.checked;
        mutate(async scope=>{const state=current(scope);state[key]=checked;await saveWeatherProfilesState(scope.chatId,state);if(own(scope))refreshHome();});
    });
    bind('nwst-weather-profile-select','change',e=>{
        const target=e.target.value;
        mutate(async scope=>{const before=current(scope);if(target===before.activeProfileId)return;if(!before.profiles.some(p=>p.id===target))throw Error('Profile no longer exists.');
            if(!await setActiveWeatherProfile(scope.chatId,target))throw Error('Profile no longer exists.');await switched(scope,before,'Weather Profile changed');
        },{discard:true});
    });
    bind('nwst-weather-new-profile','click',()=>mutate(async scope=>{
        const original=current(scope).activeProfileId;
        const c=globalThis.SillyTavern.getContext(),name=await c.callGenericPopup('Name this Weather Profile:',c.POPUP_TYPE.INPUT,'New Weather Region');
        if(!name||!own(scope))return;
        const before=current(scope);if(before.activeProfileId!==original)throw Error('Active Weather Profile changed. Review and retry.');
        const p=makeDefaultWeatherProfile(String(name).trim()||'New Weather Region');
        await upsertWeatherProfile(scope.chatId,p,{activate:true});await switched(scope,before,'Weather Profile created');
    },{discard:true}));
    const assign=debug=>mutate(async scope=>{
        const before=current(scope);
        nwstToast('Analyzing Setting Context for climate and terrain...','info');
        const p=await analyzeSettingContextToWeatherProfile(scope.chatId,{activate:true,silent:debug});
        if(!p||!own(scope))return;
        await switched(scope,before,debug?'Debug Weather Profile assignment':'Weather Profile generated');
        if(debug&&own(scope))nwstToast('Debug Weather Profile assigned: '+p.name,'success');
    },{discard:true});
    bind('nwst-weather-analyze-setting','click',()=>assign(false));
    bind('nwst-debug-assign-weather-profile','click',()=>assign(true));
    bind('nwst-weather-analyze-hazards','click',e=>reconcile(false,e.currentTarget));
    bind('nwst-debug-backfill-weather-hazards','click',e=>reconcile(true,e.currentTarget));
    bind('nwst-weather-duplicate-profile','click',()=>mutate(async scope=>{
        const before=current(scope),p=active(before);if(!p)return;
        const clone=copy(p);clone.id=makeDefaultWeatherProfile().id;clone.name=p.name+' Copy';clone.activeSystem=null;clone.history=[];delete clone.naturalHazardRuntime;
        await upsertWeatherProfile(scope.chatId,clone,{activate:true});await switched(scope,before,'Weather Profile duplicated');
    },{discard:true}));
    bind('nwst-weather-delete-profile','click',()=>mutate(async scope=>{
        const before=current(scope),p=active(before);if(!p)return;
        const c=globalThis.SillyTavern.getContext();
        if(!await c.callGenericPopup('Delete Weather Profile <b>'+esc(p.name)+'</b>?',c.POPUP_TYPE.CONFIRM,'')||!own(scope))return;
        const fresh=current(scope);
        if(!eq(fresh,before))throw Error('Profile changed before deletion. Review and retry.');
        await deleteWeatherProfile(scope.chatId,p.id);await switched(scope,before,'Weather Profile deleted');
    },{discard:true}));
    bind('nwst-weather-save-profile','click',()=>mutate(async scope=>{
        const state=current(scope),drafts=draftEntries();if(!drafts.size){nwstToast('No unsaved Weather Profile changes.','info');return;}
        const editGuard=view.editGuard;if(!editGuard())throw Error('Weather profile lifetime or story chronology changed. Discard changes and reopen before saving.');
        applyWeatherEditorDraft(state,drafts,getCurrentDay(scope.chatId)?.elapsedStoryDays||0);
        await saveWeatherProfilesState(scope.chatId,state,editGuard);
        if(own(scope)){renderWeatherProfileUI({discard:true});refreshHome();nwstToast('Weather Profile saved.','success');}
    }));
    bind('nwst-weather-discard','click',()=>{if(view&&own(view.scope))renderWeatherProfileUI({discard:true});});
    bind('nwst-weather-add-override','click',()=>mutate(async scope=>{
        const state=current(scope),p=active(state);if(!p)return;
        p.overrides.push({id:'weather_override_'+Date.now()+'_'+Math.random().toString(36).slice(2,7),enabled:true,type:'severe_thunderstorm',severity:'severe',startElapsedDay:getCurrentDay(scope.chatId)?.elapsedStoryDays||0,durationDays:1,durationHours:24,recoveryDays:0,timeOfDay:'afternoon',customName:'',description:''});
        await saveWeatherProfilesState(scope.chatId,state);if(own(scope))refreshHome();
    }));
    r.addEventListener('click',e=>{
        const button=e.target.closest('.nwst-weather-ov-remove');if(!button)return;
        const key=button.closest('[data-override-key]').dataset.overrideKey;
        mutate(async scope=>{
            const state=current(scope),p=active(state),target=overrideEntries(p).find(x=>x.key===key);if(!target)return;
            const baseline=[...view.baseline].find(([k])=>k.startsWith('override:'+key+':'))?.[1];
            if(!baseline||!eq(target.o,baseline.override)||(key.startsWith('legacy:')&&!eq(p.overrides,baseline.legacyList)))throw Error('Override changed; refresh before removing.');
            if([...draftEntries().keys()].some(k=>k.startsWith('override:'+key+':'))){
                const c=globalThis.SillyTavern.getContext();if(!await c.callGenericPopup('Remove this override and discard its unsaved edits?',c.POPUP_TYPE.CONFIRM,'')||!own(scope))return;
                if(!eq(current(scope),state))throw Error('Profile changed before removal. Review and retry.');
            }
            p.overrides.splice(target.i,1);await saveWeatherProfilesState(scope.chatId,state);if(own(scope))refreshHome();
        });
    });
    bind('nwst-weather-clear-system','click',()=>mutate(async scope=>{
        const state=current(scope),p=active(state);if(!p?.activeSystem){nwstToast('No generated severe weather is active.','info');return;}
        p.activeSystem=null;await saveWeatherProfilesState(scope.chatId,state);if(own(scope)){refreshHome();nwstToast('Generated severe weather cleared.','info');}
    }));
    renderWeatherProfileUI();
}
