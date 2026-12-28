/* eslint-disable */
// =============================================================================
// NWST Prompt Injector — inject/promptInjector.js
// =============================================================================
// Handles injection of world state blocks into the main ST prompt.
// Uses ST's native prompt injection API (extension_prompt_types and roles).
//
// What gets injected:
//   • Current Day block (date, season, weather, flora, fauna, spiritual climate)
//   • 7-day forecast + moon phases
//   • Active upcoming events (pending + in-progress only)
//   • Active world conditions (eye-on only)
//   • Selective secret blocks
//   • Scene-relevant Hidden Intention plan guidance when no active Event owns it
//
// What NEVER gets injected:
//   • Notebook contents (bullets, core fields, mystery fields)
//   • Community summaries
//   • Secrets (except selective scored blocks)
//   • Hidden Intentions except scene-relevant executable plans selected by the dedicated scorer
//
// ── OUTPUT DENSITY MODES ──────────────────────────────────────────────────
//
//   Three modes controlled by injection.densityMode setting:
//
//   'atmospheric' — Full narrative prose. Rich descriptions, evocative
//                   language, full detail on all fields. Current default
//                   behaviour — no changes to existing output.
//                   Estimated injection: 600-1,400 tokens/message.
//
//   'combined'    — Balanced prose. Short paragraphs, 1-2 sentences per
//                   field, events as title + one sentence, conditions
//                   trimmed to 2-3 sentences max. Default for new installs.
//                   Estimated injection: 300-600 tokens/message.
//
//   'token-budget' — Structured key-value format. No prose. All fields
//                    as labeled single-line entries. Conditions truncated
//                    to one sentence. Events as title only or title + brief
//                    clause. Spiritual climate omitted if not set.
//                    Estimated injection: 120-300 tokens/message.
//
// =============================================================================

// setExtensionPrompt is exported by SillyTavern's root module; it is not
// reliably exposed by SillyTavern.getContext(). Import both prompt APIs from
// their authoritative source so a refresh cannot fail before registration.
import { extension_prompt_roles, setExtensionPrompt } from '../../../../../script.js';
import { getCurrentDay, getForecast, getMoonPhases, getExtraMoons,
         getEnabledConditions, getSeasonConfig, getCalendarConfig } from '../data/worldState.js?v=1.4.7';
import { getWeatherNarrativeContext } from '../data/severeWeather.js?v=1.4.7';
import { getActiveEvents } from '../data/events.js?v=1.4.7';
import {
    isInjectCurrentDay, isInjectEvents, isInjectWorldConditions,
    getInjectionPlacement, getInjectionDepth, getInjectionDepthRole,
    isEnabled, isPaused, getDensityMode
} from '../settings.js?v=1.4.7';
import { getChatId, captureChatScope, isChatScopeActive } from '../utils.js?v=1.4.7';
import { captureAmbientRiskDelivery } from './ambientRiskInjection.js?v=1.4.7';
import { buildRumorInjection, warmRumorInjection, rumorInjectionRequested } from './rumorInjection.js?v=1.4.7';
import { buildSecretsInjection } from '../llm/secretsInjection.js?v=1.4.7';
import { buildHiddenIntentionsInjection } from '../llm/hiddenIntentionsInjection.js?v=1.4.7';
import { computeSeason, normalizeMoonPhenomena } from '../llm/dayAdvancement.js?v=1.4.7';
import { projectMoonStrips } from '../lib/moonIdentity.js?v=1.4.7';
import { getMoonConfig } from '../data/moons.js?v=1.4.7';
import { buildNagerHolidayPromptBlock } from '../data/nagerDate.js?v=1.4.7';
import { dlog } from "../lib/debug.js?v=1.4.7";
import { parseCurrentCalendarDate } from '../lib/calendarMath.js?v=1.4.7';

// ── Role string → numeric mapper ──────────────────────────────────────────

const ROLE_MAP = {
    'system':    extension_prompt_roles.SYSTEM,
    'user':      extension_prompt_roles.USER,
    'assistant': extension_prompt_roles.ASSISTANT,
};

// ── Utility: trim prose to first N sentences ─────────────────────────────

/**
 * Trim a prose string to at most N sentences.
 * Used by Combined and Token-Budget modes to constrain field length.
 * @param {string} text
 * @param {number} maxSentences
 * @returns {string}
 */
function trimToSentences(text, maxSentences) {
    if (!text) return '';
    // Split on sentence-ending punctuation followed by a space or end of string
    const sentences = text.match(/[^.!?]+[.!?]+(\s|$)/g) || [text];
    return sentences.slice(0, maxSentences).join('').trim();
}

/**
 * Trim a prose string to at most N words.
 * Used by Token-Budget mode for single-line field truncation.
 * @param {string} text
 * @param {number} maxWords
 * @returns {string}
 */
function trimToWords(text, maxWords) {
    if (!text) return '';
    const words = text.trim().split(/\s+/);
    if (words.length <= maxWords) return text.trim();
    return words.slice(0, maxWords).join(' ') + '…';
}

// ── Build the injection block ─────────────────────────────────────────────

/**
 * Build the complete world state injection block for the current chat.
 * Called on every message to the main LLM.
 *
 * @param {string} chatId
 * @returns {string} The injection text, or empty string if disabled
 */
export function buildInjectionBlock(chatId, includeRumor = true) {
    if (!isEnabled()) return '';
    if (!chatId) chatId = getChatId();
    if (!chatId) return '';

    const mode = getDensityMode();
    const parts = [];

    // ── Current Day ──────────────────────────────────────────────
    const day = isInjectCurrentDay() ? getCurrentDay(chatId) : null;
    if (day) {
        const dayBlock = buildCurrentDayBlock(day, chatId, mode);
        if (dayBlock) parts.push(dayBlock);
        const severeWeather = day ? getWeatherNarrativeContext(chatId, day.elapsedStoryDays || 0, mode) : '';
        if (severeWeather) parts.push(severeWeather);
    }

    // Real-world holidays have their own per-chat injection toggle. They are
    // intentionally independent of the broader Current Day injection switch.
    const holidayBlock = buildNagerHolidayPromptBlock(chatId);
    if (holidayBlock) parts.push(holidayBlock);

    // ── Forecast + Moon Phases ───────────────────────────────────
    // Token-Budget: today only, including active phenomena
    // Combined: 3-day weather outlook, moon strip with today’s phenomena
    // Atmospheric: full 7-day with phenomena (current behavior)
    if (day) {
        const forecast  = getForecast(chatId);
        const moonPhases = getMoonPhases(chatId);
        const weatherBlock = buildWeatherBlock(forecast, moonPhases, chatId, mode);
        if (weatherBlock) parts.push(weatherBlock);
    }

    // ── Active Events ────────────────────────────────────────────
    if (isInjectEvents()) {
        const events = getActiveEvents(chatId);
        const eventsBlock = buildEventsBlock(events, mode);
        if (eventsBlock) parts.push(eventsBlock);
    }

    // ── World Conditions ─────────────────────────────────────────
    if (isInjectWorldConditions()) {
        const conditions = getEnabledConditions(chatId);
        const conditionsBlock = buildConditionsBlock(conditions, mode);
        if (conditionsBlock) parts.push(conditionsBlock);
    }

    // ── Scene-relevant Hidden Intention plan injection ───────────
    // Pure-JS relevance selection. Active Events generated from the same
    // intention suppress this path to prevent duplicate narrative pressure.
    const hiddenIntentionsBlock = buildHiddenIntentionsInjection(chatId);
    if (hiddenIntentionsBlock) parts.push(hiddenIntentionsBlock);

    // ── Selective Secret Injection ───────────────────────────────
    // Always instant JS lookup — no API call, no density difference.
    // Secrets are injected as-is in all modes; they're already concise.
    const secretBlock = buildSecretsInjection(chatId);
    if (secretBlock) parts.push(secretBlock);

    if (includeRumor && !isPaused()) {
        const rumorBlock=buildRumorInjection(chatId);
        if(rumorBlock)parts.push(rumorBlock);
    }

    if (parts.length === 0) return '';

    // Token-Budget uses a compact wrapper; others use the full header
    return `---\n\n# WORLD STATE\n\n${parts.join('\n\n')}\n\n---`;
}

// ── Current Day block builders ────────────────────────────────────────────

function buildCurrentDayBlock(day, chatId, mode) {
    if (!day || (!day.dateDisplay && !day.season && !day.weatherToday)) return '';

    const seasonConfig  = getSeasonConfig(chatId);
    const calendarConfig = getCalendarConfig(chatId);
    const parsedDate = parseCurrentCalendarDate(day.dateDisplay || '', day.dateSub || '', calendarConfig, false);
    const computedSeason = computeSeason(day.dayCount || 0, seasonConfig);
    const displaySeason  = (computedSeason !== null && computedSeason !== undefined)
        ? computedSeason : day.season;

    const spiritualEnabled = (() => {
        const conditions = getEnabledConditions(chatId);
        return Object.prototype.hasOwnProperty.call(conditions, 'spiritual');
    })();

    if (mode === 'token-budget') {
        // Minimal key: value lines — no prose, no flavor
        let block = '';
        if (day.dateDisplay)    block += `Date: ${day.dateDisplay}\n`;
        if (day.dateSub)        block += `Era: ${day.dateSub}\n`;
        if (displaySeason)      block += `Season: ${displaySeason}\n`;
        if (day.weatherToday)   block += `Weather: ${trimToWords(day.weatherToday, 15)}\n`;
        // Flora and fauna omitted in token-budget — low narrative value per token
        if (day.spiritualClimate && spiritualEnabled) {
            block += `Spiritual: ${trimToWords(day.spiritualClimate, 15)}\n`;
        }
        return block.trim();

    } else if (mode === 'combined') {
        // Short labeled fields — 1 sentence max per prose field
        let block = '';
        if (day.dateDisplay) block += `Date: ${day.dateDisplay}\n`;
        if (day.dateSub)     block += `Era: ${day.dateSub}\n`;
        if (displaySeason)   block += `Season: ${displaySeason}\n`;
        if (day.weatherToday) block += `Weather: ${trimToSentences(day.weatherToday, 1)}\n`;
        if (day.flora)        block += `Flora: ${trimToSentences(day.flora, 1)}\n`;
        if (day.fauna)        block += `Fauna: ${trimToSentences(day.fauna, 1)}\n`;
        if (day.spiritualClimate && spiritualEnabled) {
            block += `Spiritual Climate: ${trimToSentences(day.spiritualClimate, 1)}\n`;
        }
        return block.trim();

    } else {
        // Atmospheric — full prose (current behavior, unchanged)
        let block = '';
        if (day.dateDisplay)    block += `Date: ${day.dateDisplay}\n`;
        if (day.dateSub)        block += `Era: ${day.dateSub}\n`;
        if (displaySeason)      block += `Season: ${displaySeason}\n`;
        if (day.weatherToday)   block += `Weather: ${day.weatherToday}\n`;
        if (day.flora)          block += `Flora: ${day.flora}\n`;
        if (day.fauna)          block += `Fauna: ${day.fauna}\n`;
        if (day.spiritualClimate && spiritualEnabled) {
            block += `Spiritual Climate: ${day.spiritualClimate}\n`;
        }
        return block.trim();
    }
}

// ── Weather / Moon block builders ─────────────────────────────────────────

function buildWeatherBlock(forecast, moonPhases, chatId, mode) {
    let block = '';
    if (mode !== 'token-budget' && forecast?.length) {
        block += '## 7-Day Forecast:\n';
        for (const day of (mode === 'combined' ? forecast.slice(0,3) : forecast)) {
            const precip = mode === 'combined' ? '' : `, precip: ${day.precipChance}%`;
            block += `  ${day.label}: ${day.description || ''} (${day.highF}°F/${day.lowF}°F${precip})\n`;
        }
        if (mode==='combined' && forecast.length>3) block+=`  (+ ${forecast.length-3} more days)\n`;
    }
    const config=getMoonConfig(chatId);
    const strips=projectMoonStrips(config,moonPhases,getExtraMoons(chatId));
    if (!strips.length) return block.trim();
    if(block) block+='\n';
    block+='## Moon Phases:\n';
    const limit=mode==='token-budget'?1:mode==='combined'?4:7;
    const labeled=strips.length>1 || strips[0].id!=='primary';
    for (const strip of strips) {
        if(labeled)block+=`  ${strip.name}:\n`;
        for (const [dayIndex, moon] of strip.phases.slice(0,limit).entries()) {
            block+=`  ${mode==='token-budget'?'Today':moon.label}: ${moon.phaseName} ${moon.icon}\n`;
            if(config.enableMoonPhenomena!==false && (mode==='atmospheric' || dayIndex===0)) {
                const phenomena=normalizeMoonPhenomena(moon.phenomena||[],{allowStandaloneBloodMoon:Array.isArray(moon.manualPhenomena)&&moon.manualPhenomena.includes('🌕 Blood Moon')});
                if(phenomena.length)block+=`         ⚡ ${phenomena.join(' | ')}\n`;
            }
        }
    }
    return block.trim();
}

// ── Events block builders ─────────────────────────────────────────────────

function buildEventsBlock(events, mode) {
    if (!events || events.length === 0) return '';

    const grouped = {
        immediate:    events.filter(e => e.tier === 'immediate'),
        week:         events.filter(e => e.tier === 'week'),
        month:        events.filter(e => e.tier === 'month'),
        undetermined: events.filter(e => e.tier === 'undetermined'),
        persistent:   events.filter(e => e.tier === 'persistent')
    };

    const tierLabels = {
        immediate: 'Immediate', week: 'This Week',
        month: 'This Month',   undetermined: 'Narratively Timed — Introduce When Appropriate',
        persistent: 'Persistent — Remains Active Until Explicitly Resolved'
    };

    const narrativeTimingInstruction = 'Events under "Narratively Timed" have no fixed schedule. You may introduce or advance them whenever doing so is narratively appropriate, guided by pacing, character agency, and current circumstances.';
    const persistentInstruction = 'Persistent events represent ongoing pressures or states. Keep them active until the listed resolution condition is explicitly shown in the narrative; the passage of time alone does not resolve them.';

    if (mode === 'token-budget') {
        // Title only — no descriptions, but markdown headers preserved
        let block = '## Active Events:\n';
        for (const [tier, tierEvents] of Object.entries(grouped)) {
            if (tierEvents.length === 0) continue;
            block += `### ${tierLabels[tier]}:\n`;
            block += tierEvents.map(e => tier === 'persistent'
                ? `    - ${e.title}${e.resolutionCondition ? ` [Resolves when: ${trimToWords(e.resolutionCondition, 24)}]` : ''}`
                : `    - ${e.title}`).join('\n') + '\n';
        }
        if (grouped.undetermined.length > 0) block += `${narrativeTimingInstruction}\n`;
        if (grouped.persistent.length > 0) block += `${persistentInstruction}\n`;
        return block.trim();

    } else if (mode === 'combined') {
        // Title + one-sentence description max, markdown headers preserved
        let block = '## Active Events:\n';
        for (const [tier, tierEvents] of Object.entries(grouped)) {
            if (tierEvents.length === 0) continue;
            block += `### ${tierLabels[tier]}:\n`;
            for (const event of tierEvents) {
                const desc = event.description
                    ? ` — ${trimToSentences(event.description, 1)}`
                    : '';
                const resolution = tier === 'persistent' && event.resolutionCondition
                    ? ` [Resolves when: ${trimToSentences(event.resolutionCondition, 1)}]`
                    : '';
                block += `    - ${event.title}${desc}${resolution}\n`;
            }
        }
        if (grouped.undetermined.length > 0) block += `${narrativeTimingInstruction}\n`;
        if (grouped.persistent.length > 0) block += `${persistentInstruction}\n`;
        return block.trim();

    } else {
        // Atmospheric — full title + full description (current behavior)
        let block = '## Active Events:\n';
        for (const [tier, tierEvents] of Object.entries(grouped)) {
            if (tierEvents.length === 0) continue;
            block += `### ${tierLabels[tier]}:\n`;
            for (const event of tierEvents) {
                const resolution = tier === 'persistent' && event.resolutionCondition
                    ? ` [Resolves when: ${event.resolutionCondition}]`
                    : '';
                block += `    - ${event.title}: ${event.description}${resolution}\n`;
            }
        }
        if (grouped.undetermined.length > 0) block += `${narrativeTimingInstruction}\n`;
        if (grouped.persistent.length > 0) block += `${persistentInstruction}\n`;
        return block.trim();
    }
}

// ── World Conditions block builders ───────────────────────────────────────

function buildConditionsBlock(conditions, mode) {
    if (!conditions || Object.keys(conditions).length === 0) return '';

    const labels = {
        political:   'Political',
        social:      'Social',
        spiritual:   'Spiritual/Supernatural',
        environmental: 'Environmental'
    };

    if (mode === 'token-budget') {
        // One sentence per condition max, markdown header preserved
        let block = '## World Conditions:\n';
        for (const [key, condition] of Object.entries(conditions)) {
            if (condition.content) {
                block += `  ${labels[key] || key}: ${trimToSentences(condition.content, 1)}\n`;
            }
        }
        return block.trim();

    } else if (mode === 'combined') {
        // Two sentences per condition max, markdown header preserved
        let block = '## World Conditions:\n';
        for (const [key, condition] of Object.entries(conditions)) {
            if (condition.content) {
                block += `  ${labels[key] || key}: ${trimToSentences(condition.content, 2)}\n`;
            }
        }
        return block.trim();

    } else {
        // Atmospheric — full prose (current behavior)
        let block = '## World Conditions:\n';
        for (const [key, condition] of Object.entries(conditions)) {
            if (condition.content) {
                block += `  ${labels[key] || key}: ${condition.content}\n`;
            }
        }
        return block.trim();
    }
}

// ── ST Integration ────────────────────────────────────────────────────────

// Use a fresh native extension-prompt key. v1.3.42 accidentally persisted
// `nwst_world_state` into Prompt Manager, so reusing that identifier can leave
// the host with a stale saved-prompt/runtime collision that Prompt Inspector
// does not reliably represent. Legacy identifiers are actively cleared below.
const INJECTION_KEY = 'nwst_world_state_runtime';
const LEGACY_PROMPT_KEYS = Object.freeze([
    'nwst_world_state',
    'nwst_world_state_preview',
    'nwst-world-state-preview',
]);

function clearLegacyRuntimePrompts() {
    for (const key of LEGACY_PROMPT_KEYS) {
        setExtensionPrompt(key, '', 0, 0, false, extension_prompt_roles.SYSTEM);
    }
}

function buildInjectionBlockWithState(chatId, includeRumor = true) {
    if (!isEnabled()) return '';

    if (isPaused()) {
        const mode  = getDensityMode();
        const parts = [];

        if (isInjectCurrentDay()) {
            const day = getCurrentDay(chatId);
            const dayBlock = buildCurrentDayBlock(day, chatId, mode);
            if (dayBlock) parts.push(dayBlock);
        const severeWeather = day ? getWeatherNarrativeContext(chatId, day.elapsedStoryDays || 0, mode) : '';
        if (severeWeather) parts.push(severeWeather);
            const forecast   = getForecast(chatId);
            const moonPhases = getMoonPhases(chatId);
            const weatherBlock = buildWeatherBlock(forecast, moonPhases, chatId, mode);
            if (weatherBlock) parts.push(weatherBlock);
        }
        if (isInjectEvents()) {
            const eventsBlock = buildEventsBlock(getActiveEvents(chatId), mode);
            if (eventsBlock) parts.push(eventsBlock);
        }
        if (isInjectWorldConditions()) {
            const conditionsBlock = buildConditionsBlock(getEnabledConditions(chatId), mode);
            if (conditionsBlock) parts.push(conditionsBlock);
        }

        if (parts.length === 0) return '';
        return `---\n\n# WORLD STATE\n\n${parts.join('\n\n')}\n\n---`;
    }

    return buildInjectionBlock(chatId, includeRumor);
}

let rumorRegistrationRequested=false;
let cachedBase=null;
function combineRumor(base,chatId){
    const rumor=isPaused()?'':buildRumorInjection(chatId);
    if(!rumor)return base;
    return base ? base.slice(0,-'\n\n---'.length)+'\n\n'+rumor+'\n\n---'
        : '---\n\n# WORLD STATE\n\n'+rumor+'\n\n---';
}
function registerContent(content){
    const config=getInjectionConfig(content);
    if(!config){
        setExtensionPrompt(INJECTION_KEY,'',0,0,false,extension_prompt_roles.SYSTEM);
        return;
    }
    setExtensionPrompt(INJECTION_KEY,config.content,config.position,config.depth||0,false,config.role??extension_prompt_roles.SYSTEM);
}
// Native storage/permission changes update only the rumor portion of the
// existing registered block, not the unrelated HI/Secrets/chat readers.
function refreshRumorOnly(){
    const chatId=getChatId();
    if(!rumorRegistrationRequested&&!rumorInjectionRequested(chatId))return;
    rumorRegistrationRequested=rumorInjectionRequested(chatId);
    if(!cachedBase||!isChatScopeActive(cachedBase.scope)||cachedBase.paused!==isPaused()||!isEnabled()){
        registerContent('');
        return;
    }
    registerContent(combineRumor(cachedBase.text,chatId));
    if(rumorRegistrationRequested)warmRumorInjection(chatId,refreshRumorOnly);
}
export function updateInjection() {
    if(artCapture&&!artCapture.current())clearAmbientRiskPrompt();
    const chatId=getChatId();
    rumorRegistrationRequested=rumorInjectionRequested(chatId);
    clearLegacyRuntimePrompts();
    if(!chatId||!isEnabled()){
        cachedBase=null;registerContent('');return;
    }
    const base=buildInjectionBlockWithState(chatId,false);
    cachedBase={scope:captureChatScope(),paused:isPaused(),text:base};
    registerContent(combineRumor(base,chatId));
    if(rumorRegistrationRequested)warmRumorInjection(chatId,refreshRumorOnly);
}

// Separate native runtime entry so the ART packet never lingers in the cached
// World/HI/Rumor base. Rebuild only at actual RP generation (including native
// dry-run previews); invalidate synchronously on eligibility or owner changes.
const ART_PROMPT_KEY='nwst_ambient_risk_runtime';
let artCapture=null,artLastIssued=null;
function clearAmbientRiskPrompt(){
    artCapture=null;
    setExtensionPrompt(ART_PROMPT_KEY,'',0,0,false,extension_prompt_roles.SYSTEM);
}
function beginAmbientRiskPrompt(type,options={},dryRun=false){
    clearAmbientRiskPrompt();
    if(!['normal','swipe','regenerate','continue'].includes(type)||options?.quiet_prompt||options?.signal?.aborted)return;
    const capture=captureAmbientRiskDelivery(getChatId());if(!capture)return;
    const src={...capture,current:()=>!options?.signal?.aborted&&capture.current()};
    const config=getInjectionConfig(src.text);if(!config)return;
    artCapture=src;artLastIssued=src;
    setExtensionPrompt(ART_PROMPT_KEY,src.text,config.position,config.depth||0,false,extension_prompt_roles.SYSTEM,
        ()=>artCapture===src&&!options?.signal?.aborted&&src.current());
}
// ST 1.19 text/depth collection does not await its async array-filter
// predicate. Clear the registry immediately and also retract only our exact
// already-assembled packet at the native final-prompt hooks if it went stale.
// Do not touch chat, other extensions, or the main provider transport.
function guardAmbientRiskFinalPrompt(event){
    const src=artLastIssued;
    if(!src||artCapture===src&&src.current())return;
    const escaped=src.text.split(/\s+/u).map(part=>part.replace(/[.*+?^\${}()|[\]\\]/g,'\\$&')).join('\\s+');
    const strip=value=>typeof value==='string'?value.replace(new RegExp(escaped,'gu'),''):value;
    if(typeof event?.prompt==='string')event.prompt=strip(event.prompt);
    const chat=event?.chat;
    if(!Array.isArray(chat))return;
    for(let i=chat.length-1;i>=0;i--){
        const msg=chat[i];
        if(typeof msg.content==='string'){const before=msg.content;msg.content=strip(before);if(msg.content!==before&&!msg.content.trim())chat.splice(i,1);}
        else if(Array.isArray(msg.content))for(const part of msg.content)if(typeof part?.text==='string')part.text=strip(part.text);
    }
}
function generationStart(){clearAmbientRiskPrompt();artLastIssued=null;updateInjection();}
function changeChat(){clearAmbientRiskPrompt();updateInjection();}
export function registerPromptInjection() {
    const { eventSource, event_types } = SillyTavern.getContext();
    // Keep the prior module instance's handler reference on window so a true
    // hot reload can detach it; a new import has a different function identity.
    const prior = typeof window !== 'undefined' ? window.__nwstPromptInjectionHandler : null;
    const events = [event_types.MESSAGE_SENT, event_types.MESSAGE_RECEIVED,
        event_types.CHAT_CHANGED, event_types.GENERATION_STARTED,
        event_types.OAI_PRESET_CHANGED_AFTER, event_types.CHATCOMPLETION_SOURCE_CHANGED,
        event_types.APP_READY].filter(Boolean);
    const oldHandlers=typeof window!=='undefined'?window.__nwstArtPromptHandlers:null;
    if(oldHandlers)for(const [event,handler] of oldHandlers)eventSource.removeListener?.(event,handler);
    const handlers=new Map([...new Set(events)].map(event=>[event,event===event_types.GENERATION_STARTED?generationStart:event===event_types.CHAT_CHANGED?changeChat:updateInjection]));
    for(const [event,handler] of [[event_types.GENERATION_AFTER_COMMANDS,beginAmbientRiskPrompt],
        [event_types.GENERATION_ENDED,clearAmbientRiskPrompt],[event_types.GENERATION_STOPPED,clearAmbientRiskPrompt],
        [event_types.GENERATE_AFTER_COMBINE_PROMPTS,guardAmbientRiskFinalPrompt],[event_types.CHAT_COMPLETION_PROMPT_READY,guardAmbientRiskFinalPrompt]])if(event)handlers.set(event,handler);
    for(const [event,handler] of handlers){
        if(prior&&!oldHandlers)eventSource.removeListener?.(event,prior);
        eventSource.on(event,handler);
    }
    if (typeof window !== 'undefined') {
        window.__nwstPromptInjectionHandler = updateInjection;
        window.__nwstArtPromptHandlers=[...handlers];
        window.__nwstInvalidateAmbientRiskInjection=clearAmbientRiskPrompt;
        window.__nwstRefreshRumorInjection=refreshRumorOnly;
    }
    clearAmbientRiskPrompt();updateInjection();

    dlog('[NWST PromptInjector] Prompt injection registered.');
    dlog(`  - Density mode: ${getDensityMode()}`);
    dlog(`  - Inject Current Day: ${isInjectCurrentDay()}`);
    dlog(`  - Inject Events: ${isInjectEvents()}`);
    dlog(`  - Inject World Conditions: ${isInjectWorldConditions()}`);
    dlog(`  - Placement: ${getInjectionPlacement()}`);
}

export function getInjectionConfig(contentOverride = undefined) {
    if (!isEnabled()) return null;
    const placement = getInjectionPlacement();
    const chatId    = getChatId();
    const content   = contentOverride === undefined ? buildInjectionBlockWithState(chatId) : contentOverride;
    if (!content) return null;

    const config = { content, depth: 0 };
    switch (placement) {
        // Static extension-prompt positions become named Prompt Inspector entries
        // in Chat Completion, matching RST/Memory Loom's main injections.
        case 'before_main':
        case 'top_an': // legacy value; settings migration rewrites this to before_main
            config.position = 2;
            config.role = extension_prompt_roles.SYSTEM;
            break;
        case 'after_main':
        case 'bottom_an': // legacy value; settings migration rewrites this to after_main
            config.position = 0;
            config.role = extension_prompt_roles.SYSTEM;
            break;
        case 'at_depth': {
            config.position = 1;
            const requestedDepth = Number(getInjectionDepth());
            config.depth = Number.isFinite(requestedDepth)
                ? Math.max(0, Math.min(999, Math.trunc(requestedDepth)))
                : 2;
            config.role = ROLE_MAP[getInjectionDepthRole()] ?? extension_prompt_roles.SYSTEM;
            break;
        }
        default:
            config.position = 2;
            config.role = extension_prompt_roles.SYSTEM;
    }
    return config;
}
