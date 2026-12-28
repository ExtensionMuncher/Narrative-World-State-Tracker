import * as snapshotWorld from '../data/worldState.js?v=1.4.7';
/* eslint-disable */
// =============================================================================
// NWST Time Skip — llm/timeskip.js
// =============================================================================
// Handles the Time Skip process — the heaviest Planning LLM call.
//
// Process:
//   1. Save a FULL pre-skip snapshot (rollback point)
//   2. Call Planning LLM with skip description + full context
//   3. Planning LLM overhauls: Current Day, forecast/moon (via Day Adv LLM),
//      all events, world conditions, notebook
//   4. On ANY failure mid-process → roll back to pre-skip snapshot
//   5. Show error toast, restore UI
//
// The user should be able to retry the skip cleanly from a known good state.
// =============================================================================

import { getChatId, nwstToast, captureChatScope, isChatScopeActive } from '../utils.js?v=1.4.7';
import { getSetting } from '../index.js?v=1.4.7';
import {
    getWorldState, saveWorldState, getCurrentDay, replaceCurrentDay, updateCurrentDay,
    getForecast, replaceMoonPhases,
    getConditions, updateConditionContent, getSettingContext,
    saveSnapshot, getSnapshots, commitTimeSkipSnapshot, deleteSnapshot, getSeasonConfig, getCalendarConfig
} from '../data/worldState.js?v=1.4.7';
import { getAllEvents, saveAllEvents, addEvent, classifyScheduledEventTier } from '../data/events.js?v=1.4.7';
import { getNotebook, saveNotebook } from '../data/notebook.js?v=1.4.7';
import { resolveProfile, generateWithProfile } from './connections.js?v=1.4.7';
import { LLM_TOKEN_BUDGETS } from './tokenBudgets.js?v=1.4.7';
import { getLunarAngle, setLunarAngle, getDegreesPerDay, generateMoonPhases, getPhaseAngle, computeLunarAngleFromDate, getMoonPhaseForAngle, computeSeason, refreshExtraMoons, buildMoonPhenomenaOptions } from './dayAdvancement.js?v=1.4.7';
import { getEraPin } from '../data/worldState.js?v=1.4.7';
import { advanceCurrentCalendarDate, parseCurrentCalendarDate, dayOfYearFor, daysBetweenCalendarDates, wrapDayCount, extractYearFromText, computeDeterministicDate, calendarMonthLayoutFor } from '../lib/calendarMath.js?v=1.4.7';
import { dlog } from "../lib/debug.js?v=1.4.7";
import { acquireStoryOperation, releaseStoryOperation, getStoryOperationEpoch } from '../lib/storyOperationLock.js?v=1.4.7';
import { enabledMoonSlots } from '../lib/moonIdentity.js?v=1.4.7';
import { getMoonConfig } from '../data/moons.js?v=1.4.7';
import { ensureNagerHolidayCacheForCurrentWindow } from '../data/nagerDate.js?v=1.4.7';
import { completeEventParticipants } from './eventParticipants.js?v=1.4.7';
import { filterForwardNovelEvents, isLikelyCurrentOccurrenceEvent } from './eventNovelty.js?v=1.4.7';
import { captureRumorReader, recordText, protectReplacement, socialField } from './rumorReader.js?v=1.4.7';
import { isNarrativeChatMessage } from './detectedEventValidation.js?v=1.4.7';
import { getWeatherProfilesState, restoreWeatherRuntime, prepareSevereWeatherAdvance, commitPreparedWeather } from '../data/severeWeather.js?v=1.4.7';

// ── Internal prompt ───────────────────────────────────────────────────────

const TIMESKIP_SYSTEM_PROMPT_TEMPLATE = `You are a time skip assistant for a narrative roleplay. The user wants to skip forward in time. Your job is to perform a complete overhaul of the world state to reflect the passage of time described.

You will receive:
- The time skip description (what the user wants to skip)
- The current world state (date, season, weather, conditions)
- The current moon phase
- All active events
- The full notebook
- Visible chat context

You must update ALL of the following:

1. CURRENT DAY BLOCK: New date, new season, new weather, new moon phase appropriate to the new time period
2. ALL EVENTS: Natural hazard formation is reserved to NWST Natural Hazards, never invent a new occurrence as an event. Human response and supported durable consequences are allowed. Mark past-due ordinary events as resolved or missed. Update surviving ordinary events to correct tiers. Generate new dated/ordinary events where the skip context warrants them. Adjust NPC events based on what would plausibly have occurred. PERSISTENT events are excluded from time-skip maintenance: never resolve, miss, re-tier, or create Persistent events merely because time passed; their explicit narrative resolution is handled by the cadence scanner and player review.

NEW-EVENT TEMPORAL CONTRACT — STRICT:
- eventUpdates.newEvents contains ONLY genuinely NEW, FORWARD-FACING events that are still ahead of the LANDING POINT after the time skip.
- The supplied recent narrative is HISTORY by the time you land. Do NOT turn actions that already occurred in that narrative, or actions that occurred during the skipped interval, into new Events.
- Do NOT summarize recent scenes as Events. If an occurrence already happened, its consequence belongs in Notebook/current state or in maintenance of an existing Event — not newEvents.
- Existing Events are an anti-duplication ledger across active and concluded history. Never create a renamed/reworded copy of one.
- A prior action may INSPIRE a later consequence, but newEvents must state the NEXT occurrence. Example: WRONG: "The group has gathered for karaoke." RIGHT: "After the outing, a participant schedules a still-future follow-up meeting" only if current context supports that projection.
- Example: WRONG: "Taro has purchased envelopes and begun writing letters." That already happened. A valid future Event would have to describe a still-unfulfilled next step, such as an actual decision to send something, and only when the supplied state supports that projection.
- scheduledDate must be on or after the landing date. Do NOT emit a date from earlier in the current calendar cycle; NWST must not reinterpret a recap as next year.
- If there is no strong new future event, return fewer newEvents or an empty array. Never pad with recaps.

CRITICAL — NPC vs User Events: Events driven by NPC characters (events about a character's internal struggle, personal relationships, backstory, or decisions) MUST have "isNPC": true. Events that are world-facing or player-facing (faction movements, festivals, environmental changes, rumors the player can investigate) should have "isNPC": false. When in doubt, if a specific NPC name appears in the title or description, set isNPC: true.
EVENT PARTICIPANTS — MANDATORY:
- Every new event must include a participants array.
- NPC events require at least one named participant. Exhaust the supplied cast context. If none can be responsibly identified, preserve the event with [] so NWST can flag it for user review; never invent a name and never omit the event solely for this field.
- Non-NPC meetings, reviews, inspections, assignments, hearings, visits, and obligations must still list the named characters who directly attend, organize, perform, or carry responsibility.
- Use [] only for genuinely ambient world events with no direct named character involvement.

3. WORLD CONDITIONS: Use one of two mental modes for each condition. GROUNDED means the skip description/current state actually establishes the macro condition, with at most ONE conservative inference and no invented actor, reaction, institution, team, rumor, policy, coordination, awareness, or offscreen development. AMBIENT means a restrained low-stakes background condition consistent with Setting Context and the new date/season, independent of the immediate cast. Ambient may introduce modest background motion involving setting-supported institutions/factions/populations/environments, including named overarching institutions, provided it stays something the active cast could plausibly never notice. If an invented development would force immediate plan changes, urgent follow-up, or substantially rewrite the playable world, it is too consequential unless the supplied world state already supports that scale. Keep conditions at macro/durable scale: institutions, factions, populations, districts, regions, cultures, social patterns, or environments. A named character may be identified as the CAUSE of a genuine grounded macro shift, but do not turn their personal actions into the World Condition itself. Do not invent unseen meetings, rumor circulation, institutional reactions, coordination, mutual awareness, policy shifts, resource strain, new teams/details, or faction-wide sentiment to bridge a local fact into a macro consequence. Preserve information asymmetry. Plausible future consequences are not current conditions. Avoid casually inventing plot-forcing upheavals such as war, coups, states of emergency, sweeping nationwide crackdowns/purges, mass civil disorder, economic collapse, catastrophic disasters, mass-casualty events, widespread infrastructure failure. Avoid unsupported unprecedented/historic/system-wide claims.

CATEGORY BOUNDARIES / MACRO THRESHOLDS FOR WORLD CONDITIONS:
- POLITICAL: institutions, factions, governance, territory, policy/regulatory pressure, leadership/hierarchy, organizational posture, or institutional/faction relationships. One case, target, operative, restraining order, arrest, or investigation is not macro by itself. AMBIENT Political may include modest institutional motion such as routine procedural guidance, staffing/budget pressure, promotion cycles, municipal initiatives, enforcement-priority shifts, or low-key faction/corporate maneuvering when background-scale.
- SOCIAL: collective behavior, norms, communities, public routines, workplaces, commerce, social spaces, population habits, or group-level pressures. Private relationships are not Social World State. Season/weather may explain social behavior but should not dominate the paragraph.
{{SPIRITUAL_CATEGORY_RULE}}
- ENVIRONMENTAL: durable climate/seasonal patterns, ecology, landscape, water/air conditions, regional hazards, flora/fauna shifts, or persistent environmental change. The new day's immediate weather belongs in Current Day unless it reflects a wider pattern.
- A GROUNDED FACT is not automatically a GROUNDED WORLD CONDITION. If the skip only establishes case-specific facts, keep/preserve the broader condition or use restrained AMBIENT background rather than inflating those facts into macro state.
4. NOTEBOOK: Maintain the latest coherent Notebook state after the skip — not an archive of every superseded intermediate state. Remove or replace outdated, contradicted, resolved, expired, or no-longer-current bullets across all Notebook fields. characterWhereabouts must contain only one latest-known position per character; offscreenPressure only one current pressure per source; currentToneAtmosphere only the current tone. Preserve durable facts unless the story explicitly corrected them.

NOTEBOOK MOTIVE GROUNDING — applies to every Notebook addition/edit:
- When narration, dialogue, or internal thought explicitly states WHY a character acted, preserve that stated motive as higher-confidence evidence than dramatic presentation.
- Do NOT upgrade fear, desperation, panic, confusion, impulsiveness, self-preservation, or reactive behavior into confidence, strategy, dominance, bravery, or calculated control unless the prose establishes it.
- Do not make characters more competent, composed, sinister, romantic, strategic, or "badass" than the evidence supports.

IMPORTANT — Moon Phase: You must determine the correct moon phase at the new date after the time skip. Consider:
- The current moon phase (provided in the context)
- The skip duration and description (e.g., "three weeks" = ~21 days, "a fortnight" = ~14 days, "a month" = ~29.5 days)
- Each day advances the moon by ~12.19° through the 29.53-day cycle
- The 8 standard phases in order: New Moon (0°) → Waxing Crescent (45°) → First Quarter (85.3°) → Waxing Gibbous (135°) → Full Moon (180°) → Waning Gibbous (225°) → Last Quarter (265.3°) → Waning Crescent (315°) → back to New Moon

Include "moonPhaseName" in the currentDay output to set the exact phase for the new date.

Respond with a JSON object:
{
  "currentDay": {
    "dateDisplay": "new date string",
    "dateSub": "era/calendar context only if changed; never include a city, country, region, or setting label",
    "season": "new season",
    "weatherToday": "weather at the new time",
    "flora": "seasonal flora description",
    "fauna": "seasonal fauna description",
{{SPIRITUAL_CURRENT_DAY_FIELD}}    "moonPhaseName": "exact moon phase name at the new date (e.g. 'Waning Crescent', 'First Quarter', 'Full Moon')",
    "daysSkipped": number — the total whole days elapsed in this skip (e.g. "three weeks" = 21). REQUIRED. Count carefully; the system advances its deterministic calendar by exactly this many days.
  },
  "eventUpdates": {
    "inProgress": ["event_id_started", ...],
    "resolved": ["event_id_1", ...],
    "missed": ["event_id_2", ...],
    "tierChanges": { "event_id_3": "immediate" | "week" | "month" } (never move events in or out of the "undetermined" tier — those are timeless by design),
    "newEvents": [
      {
        "title": "...",
        "description": "...",
        "tier": "immediate"|"week"|"month"|"undetermined",
        "isNPC": true|false,
        "origin": "generated",
        "scheduledDate": "REQUIRED when timing is clear — after a timeskip, events happening on the new date or near future MUST include a scheduledDate. Format: \"Day #\" or \"Month/Date\". OMIT for vague/uncertain timing.",
        "participants": ["REQUIRED named participants; [] only for genuinely ambient world events"]
      }
    ]
  },
  "conditionUpdates": {
    "political": "updated content or empty string",
    "social": "...",
{{SPIRITUAL_CONDITION_FIELD}}    "environmental": "..."
  },
  "notebookUpdates": {
    "removeCoreBullets": { "fieldName": [index1, index2] },
    "addCoreBullets": { "fieldName": ["text1", "text2"] },
    "removeMysteryBullets": { "fieldName": [index1] },
    "addMysteryBullets": { "fieldName": ["text1"] }
  }
}

EVENT UPDATE SAFETY:
- If an EXISTING pending Event has begun by the landing point but is not finished, put its ID in inProgress. Do NOT create a newEvents replacement describing the same occurrence as "underway", "in progress", or already happening.
- Only list an existing ordinary event under inProgress, resolved, missed, or tierChanges when the time skip clearly changes that event. Existing events omitted from eventUpdates remain unchanged; omission does NOT mean resolved.
- Persistent events must NEVER appear under inProgress, resolved, missed, tierChanges, or newEvents; passage of time is not resolution evidence for them.

Write with atmospheric detail. Ground everything in the setting context and the skip description.`;

export function buildTimeskipSystemPrompt(spiritualEnabled) {
    const spiritualRule = spiritualEnabled
        ? `- SPIRITUAL/SUPERNATURAL: durable metaphysical systems/pressures, supernatural factions, ritual cycles, regional phenomena, barriers/realms, or other setting-supported supernatural conditions. One character's aura/encounter/emotion is not world-scale metaphysics. Do not invent supernatural ontology absent setting support.`
        : '';
    return TIMESKIP_SYSTEM_PROMPT_TEMPLATE
        .replace('{{SPIRITUAL_CATEGORY_RULE}}', spiritualRule)
        .replace('{{SPIRITUAL_CURRENT_DAY_FIELD}}', spiritualEnabled ? '    "spiritualClimate": "current metaphysical climate",\n' : '')
        .replace('{{SPIRITUAL_CONDITION_FIELD}}', spiritualEnabled ? '    "spiritual": "...",\n' : '');
}

// ── Execute Time Skip ─────────────────────────────────────────────────────

/**
 * Execute a full time skip.
 *
 * @param {string} skipDescription - Natural language description of the skip
 * @returns {Promise<boolean>} True on success
 */
export async function executeTimeSkip(skipDescription) {
    const chatId = getChatId();
    if (!chatId) {
        nwstToast('No active chat detected.', 'error');
        return false;
    }

    if (!skipDescription || !skipDescription.trim()) {
        nwstToast('Enter a description of the time skip.', 'warning');
        return false;
    }
    const storyLock = acquireStoryOperation(chatId, 'Time Skip');
    if (!storyLock.ok) {
        nwstToast(`${storyLock.active?.kind || 'Another timeline operation'} is already running for this chat.`, 'warning');
        return false;
    }
    const rumorBoundaryScope = captureChatScope();
    const rumorBoundaryEpoch = getStoryOperationEpoch(chatId);
    let rumorBoundaryCommitted = false;

    // ── 1. Save pre-skip snapshot (ROLLBACK POINT) ──────────────
    nwstToast('Processing time skip — this may take a moment...', 'info');
    showTimeskipLoading(true);

    let preSkipSnapshot = null;
    let snapshotKey = null;
    let rollbackPointSaved = false;
    let mutationStarted=false;
    let weatherBeforeCommit = null;
    let weatherCommitted = false;
    let weatherCommittedState = null;

    try {
        preSkipSnapshot = {
            worldState: getWorldState(chatId),
            events: getAllEvents(chatId),
            notebook: getNotebook(chatId),
            weatherProfiles: getWeatherProfilesState(chatId)
        };

        // Snapshot persistence is part of the protected operation. If this
        // write fails, no timeline mutation has begun and finally still clears
        // the foreground lock/loading state.
        snapshotKey = `pre_skip_${Date.now()}`;
        let characterNarrativeCount;
        try{const chat=SillyTavern.getContext().chat;if(Array.isArray(chat))characterNarrativeCount=chat.filter(isNarrativeChatMessage).length;}catch{}
        await saveSnapshot(chatId, snapshotKey, preSkipSnapshot.worldState, preSkipSnapshot.events, preSkipSnapshot.notebook, { pendingTimeSkip: true,characterNarrativeCount });
        rollbackPointSaved = true;
        if(!isChatScopeActive(rumorBoundaryScope))return false;

        // ── 2. Resolve Planning LLM profile ─────────────────────
        const profile = resolveProfile('planningLLM');
        if (!profile) {
            throw new Error('No Planning LLM connection profile configured.');
        }

        // ── 3. Build prompt with full context ──────────────────
        const currentDay = getCurrentDay(chatId);
        const conditions = getConditions(chatId);
        const enabledConditionKeys = Object.entries(conditions)
            .filter(([, condition]) => condition?.enabled === true)
            .map(([key]) => key);
        const spiritualEnabled = enabledConditionKeys.includes('spiritual');
        const events = getAllEvents(chatId);
        const notebook = getNotebook(chatId);
        if(JSON.stringify(getWorldState(chatId))!==JSON.stringify(preSkipSnapshot.worldState)||JSON.stringify(events)!==JSON.stringify(preSkipSnapshot.events)||JSON.stringify(notebook)!==JSON.stringify(preSkipSnapshot.notebook))throw new Error('Time Skip source records changed before request; retry.');
        const settingContext = getSettingContext(chatId);

        // Get visible chat context for the LLM
        const chatContext = getVisibleChatContext();

        // Compute the current season from the pre-skip dayCount so the LLM
        // receives accurate seasonal context for the skip description.
        const currentCalendarConfig = getCalendarConfig(chatId);
        const currentParsedDate = currentDay
            ? parseCurrentCalendarDate(currentDay.dateDisplay || '', currentDay.dateSub || '', currentCalendarConfig, getSetting('dateFormatDMY') === true)
            : null;
        const currentComputedSeason = (currentDay && typeof currentDay.dayCount === 'number')
            ? computeSeason(currentDay.dayCount, getSeasonConfig(chatId))
            : null;

        const eraPinForPrompt = !getCalendarConfig(chatId).enabled ? getEraPin(chatId) : '';
        const reader=captureRumorReader(chatId);
        const userPrompt = buildTimeskipPrompt(
            skipDescription, currentDay, conditions, events,
            notebook, settingContext, chatContext, currentComputedSeason,
            eraPinForPrompt
        );

        // ── 4. Call Planning LLM via connection profile ────────
        const messages = [
            { role: 'system', content: buildTimeskipSystemPrompt(spiritualEnabled) },
            { role: 'user', content: userPrompt+reader.prompt(userPrompt) }
        ];

        dlog('[NWST Timeskip] Calling Planning LLM with full context...');
        const response = await generateWithProfile(profile, messages, { maxTokens: LLM_TOKEN_BUDGETS.BULK });
        if (!isChatScopeActive(rumorBoundaryScope)) {
            dlog('[NWST Timeskip] Discarded stale time-skip result because the active chat changed.');
            return false;
        }

        if (!response) {
            throw new Error('Planning LLM returned empty response.');
        }

        // ── 5. Parse and apply results ─────────────────────────
        const result = parseTimeskipResponse(response);
        if (!result) {
            throw new Error('Failed to parse Planning LLM response.');
        }

        // Apply Current Day updates.
        // Calendar position (dayCount) is cyclical; elapsedStoryDays is a
        // separate duration counter. The calendar advances from the currently
        // displayed date using the chat's own Calendar Config — never from the
        // elapsed counter.
        // Index-based notebook removals and event IDs belong to the exact
        // input snapshot; recheck also inside the first native carrier.
        const inputValid=()=>reader.validate()
            &&JSON.stringify(getNotebook(chatId))===JSON.stringify(notebook)
            &&JSON.stringify(getAllEvents(chatId))===JSON.stringify(events)
            &&JSON.stringify(getCurrentDay(chatId))===JSON.stringify(currentDay)
            &&JSON.stringify(getConditions(chatId))===JSON.stringify(conditions);
        if(!inputValid())throw new Error('Time Skip source records changed; retry.');
        let appliedDaysSkipped = null;
        if (result.currentDay) {
            nwstToast('Current Day updated.', 'info');

            const preDay = preSkipSnapshot.worldState?.currentDay || {};
            const oldDayCount = Number.isInteger(preDay.dayCount) && preDay.dayCount > 0 ? preDay.dayCount : 1;
            const oldElapsedStoryDays = Number.isInteger(preDay.elapsedStoryDays) && preDay.elapsedStoryDays >= 0 ? preDay.elapsedStoryDays : 0;
            const seasonConfig = getSeasonConfig(chatId);
            const calCfg = getCalendarConfig(chatId);
            const dmy = getSetting('dateFormatDMY') === true;

            let reportedDaysSkipped = Number(result.currentDay.daysSkipped);
            if (!Number.isInteger(reportedDaysSkipped) || reportedDaysSkipped < 0) reportedDaysSkipped = Math.floor(reportedDaysSkipped);
            if (!Number.isInteger(reportedDaysSkipped) || reportedDaysSkipped < 0 || reportedDaysSkipped > 36500) {
                reportedDaysSkipped = null;
            }

            // If the LLM omitted daysSkipped, derive it from the old and new
            // calendar dates using the configured custom month structure.
            if (!Number.isInteger(reportedDaysSkipped)) {
                const oldDate = parseCurrentCalendarDate(preDay.dateDisplay || '', preDay.dateSub || '', calCfg, dmy);
                const newDate = parseCurrentCalendarDate(result.currentDay.dateDisplay || '', result.currentDay.dateSub || '', calCfg, dmy);
                if (oldDate && newDate) {
                    const diff = daysBetweenCalendarDates(oldDate, newDate, calCfg);
                    if (Number.isInteger(diff) && diff >= 0) {
                        reportedDaysSkipped = diff;
                        dlog(`[NWST Timeskip] daysSkipped missing/invalid — derived ${diff} day(s) from configured calendar dates.`);
                    }
                }
            }
            appliedDaysSkipped = reportedDaysSkipped;

            let newDayCount = oldDayCount;
            let newElapsedStoryDays = oldElapsedStoryDays;
            if (Number.isInteger(appliedDaysSkipped)) {
                newElapsedStoryDays = oldElapsedStoryDays + appliedDaysSkipped;
                const advanced = advanceCurrentCalendarDate(preDay, appliedDaysSkipped, calCfg, dmy);
                if (advanced) {
                    result.currentDay.dateDisplay = advanced.dateDisplay;
                    newDayCount = advanced.dayOfYear;

                    // Preserve player-authored custom era labels. For other
                    // calendars the LLM's dateSub remains authoritative.
                    const codeEraWins = calCfg.enabled && (calCfg.eraName || '').trim();
                    if (codeEraWins) {
                        const eraSub = computeDeterministicDate(advanced.date, newDayCount, newDayCount, calCfg).eraSub || '';
                        result.currentDay.dateSub = eraSub;
                    }
                } else {
                    // If the pre-skip date itself cannot be parsed, trust the
                    // LLM-written new date when it can be parsed; otherwise wrap
                    // the cyclical counter by the configured year length.
                    const parsedNew = parseCurrentCalendarDate(result.currentDay.dateDisplay || '', result.currentDay.dateSub || '', calCfg, dmy);
                    if (parsedNew) {
                        newDayCount = dayOfYearFor(parsedNew, calCfg);
                    } else {
                        const currentYear = extractYearFromText(preDay.dateSub || '') ?? extractYearFromText(preDay.dateDisplay || '') ?? 1;
                        newDayCount = wrapDayCount(oldDayCount + appliedDaysSkipped, calCfg, currentYear);
                    }
                }
            } else {
                // No trustworthy elapsed duration: keep elapsedStoryDays as-is,
                // but if the LLM supplied a parseable new date, keep dayCount in
                // sync with that displayed calendar position.
                const parsedNew = parseCurrentCalendarDate(result.currentDay.dateDisplay || '', result.currentDay.dateSub || '', calCfg, dmy);
                if (parsedNew) newDayCount = dayOfYearFor(parsedNew, calCfg);
            }

            const newSolarDayCount = currentDay.solarDayCount;
            let parsedForSeason = parseCurrentCalendarDate(
                result.currentDay.dateDisplay || '', result.currentDay.dateSub || '', calCfg, dmy
            );
            const computedSeason = computeSeason(newDayCount, seasonConfig, newSolarDayCount, parsedForSeason, calCfg);
            for(const field of ['weatherToday','flora','fauna','spiritualClimate','season']){
                if(typeof result.currentDay[field]==='string')result.currentDay[field]=protectReplacement(reader,result.currentDay[field],preDay[field]||'');
            }
            const finalSeason = computedSeason !== null ? computedSeason : (result.currentDay.season || preDay.season || '');
            const mergedCurrentDay = mergeTimeskipCurrentDay(preDay, result.currentDay, { spiritualEnabled });
            await replaceCurrentDay(chatId, {
                ...mergedCurrentDay,
                season: finalSeason,
                dayCount: newDayCount,
                elapsedStoryDays: newElapsedStoryDays,
                moonForecastStale: true
            },inputValid);
            mutationStarted=true;

            if (Number.isInteger(appliedDaysSkipped)) {
                dlog(`[NWST Timeskip] +${appliedDaysSkipped} story day(s) → dayCount ${newDayCount}, elapsedStoryDays ${newElapsedStoryDays}.`);
            } else {
                console.warn('[NWST Timeskip] No trustworthy skip length — elapsedStoryDays preserved.');
            }
        }

        // Apply event updates
        if (result.eventUpdates) {
            await applyEventUpdates(chatId, result.eventUpdates,reader,events);
            nwstToast('Events updated.', 'info');
        }

        // Apply condition updates
        if (result.conditionUpdates) {
            await applyConditionUpdates(chatId, result.conditionUpdates, new Set(enabledConditionKeys),reader,conditions);
            nwstToast('World conditions updated.', 'info');
        }

        // Apply notebook updates
        if (result.notebookUpdates) {
            await applyNotebookUpdates(chatId, result.notebookUpdates,reader,notebook);
            nwstToast('Notebook updated.', 'info');
        }

        reader.report();
        // Severe Weather: a time skip is still a legitimate story-date advance.
        // We roll once for the landing day (not once per skipped day) so long skips
        // do not become a hidden weather-gacha loop. Forecast regeneration below
        // then renders the stored system without rerolling it.
        let landedPreparedWeather = null;
        try {
            const landed = getCurrentDay(chatId);
            if ((landed?.elapsedStoryDays || 0) > (preSkipSnapshot.worldState?.currentDay?.elapsedStoryDays || 0)) {
                weatherBeforeCommit = getWeatherProfilesState(chatId);
                landedPreparedWeather = prepareSevereWeatherAdvance(chatId, {
                    targetElapsedDay: Number.isInteger(landed?.elapsedStoryDays) ? landed.elapsedStoryDays : 0,
                    fromElapsedDay: preSkipSnapshot.worldState?.currentDay?.elapsedStoryDays,
                    priorDay: preSkipSnapshot.worldState?.currentDay,
                    season: landed?.season || '',
                    dayCount: landed?.dayCount || 1,
                });
                await commitPreparedWeather(chatId, landedPreparedWeather);
                weatherCommitted = landedPreparedWeather?.changed === true;
                weatherCommittedState = landedPreparedWeather?.state;
                if (landedPreparedWeather?.toast) nwstToast(landedPreparedWeather.toast, landedPreparedWeather.system?.source === 'override' ? 'info' : 'warning');
            }
        } catch (weatherErr) {
            console.error('[NWST Timeskip] Severe-weather update failed; rolling back the time skip:', weatherErr);
            throw weatherErr;
        }

        // ── 8. Regenerate weather forecast ──────────────────────────
        if (!isChatScopeActive(rumorBoundaryScope)) {
            dlog('[NWST Timeskip] Active chat changed before forecast regeneration; abandoning stale time skip.');
            return false;
        }
        let landingForecastReady = false;
        try {
            const { regenerateForecast } = await import('./dayAdvancement.js?v=1.4.7');
            const forecastUpdated = await regenerateForecast('forecast', {reconcileMoons: false});
            if (!forecastUpdated) throw new Error('Landing-day forecast regeneration did not complete.');
            landingForecastReady = true;
            // Time Skip chooses the landing date before Severe Weather can roll.
            // If the landed system is active/recovering today, synchronize the
            // Current Day weather from the newly constrained Day-1 forecast so
            // the Home journal cannot contradict the simulator until the next
            // atmospheric synthesis pass.
            if (landedPreparedWeather?.state?.affectForecast && ['active', 'recovery'].includes(landedPreparedWeather?.status)) {
                const todayForecast = getForecast(chatId)?.[0];
                if (todayForecast?.description) {
                    await updateCurrentDay(chatId, { weatherToday: todayForecast.description });
                }
            }
            nwstToast('Forecast updated.', 'info');
        } catch (forecastErr) {
            console.warn('[NWST Timeskip] Forecast regeneration failed (non-fatal):', forecastErr);
            // The preserved pre-skip forecast is not evidence for the landing date.
            if (isChatScopeActive(rumorBoundaryScope)) await updateCurrentDay(chatId, { moonForecastStale: true });

        }

        if (!isChatScopeActive(rumorBoundaryScope)) return false;
        // ── 9. Recalculate moon phases from final landing weather ───────────────────────────────
        // Priority 1: Use LLM-provided moonPhaseName (exact, no estimation)
        // Priority 2: Use computeLunarAngleFromDate on new dateDisplay
        // Priority 3: Fall back to estimateDaysBetweenDates advancement
        try {
            let newAngle = 0;
            let phaseSource = '';

            const landedCalendarConfig = getCalendarConfig(chatId);
            const landedDay = getCurrentDay(chatId) || result.currentDay || {};
            const landedDate = parseCurrentCalendarDate(
                landedDay.dateDisplay || '', landedDay.dateSub || '', landedCalendarConfig,
                getSetting('dateFormatDMY') === true
            );
            // Priority 0: a validated elapsed-day count advances the stored moon
            // angle directly, regardless of whether the displayed calendar date
            // is deterministic or LLM-owned.
            if (!phaseSource && Number.isInteger(appliedDaysSkipped)) {
                const oldAngleDet = preSkipSnapshot.worldState?.currentDay?.lunarAngle ?? getLunarAngle(chatId) ?? 0;
                newAngle = ((oldAngleDet + appliedDaysSkipped * getDegreesPerDay(chatId)) % 360 + 360) % 360;
                phaseSource = `elapsed +${appliedDaysSkipped}d`;
            }

            // Priority 1: LLM directly specified the moon phase
            const llmPhaseName = result.currentDay?.moonPhaseName;
            if (!phaseSource && llmPhaseName && typeof llmPhaseName === 'string' && llmPhaseName.trim()) {
                const phaseAngle = getPhaseAngle(llmPhaseName.trim());
                // getPhaseAngle returns 0 for unknown phases, but valid phases
                // always return a positive center angle (New Moon = 11.25°)
                if (phaseAngle !== 0) {
                    newAngle = phaseAngle;
                    phaseSource = `LLM-specified phase "${llmPhaseName}"`;
                } else {
                    console.warn(`[NWST Timeskip] LLM provided unknown moonPhaseName "${llmPhaseName}" — falling back to date parsing.`);
                }
            }

            // Priority 2: Parse the new date text from LLM's dateDisplay
            if (!phaseSource) {
                const newDate = result.currentDay?.dateDisplay || '';
                if (newDate) {
                    newAngle = computeLunarAngleFromDate(newDate);
                    if (newAngle !== 0) {
                        phaseSource = `date-parsed from "${newDate}"`;
                    }
                }
            }

            // Priority 3: Fall back to estimating days between old and new dates
            if (!phaseSource) {
                const oldDay = preSkipSnapshot.worldState?.currentDay || {};
                const oldLunarAngle = oldDay.lunarAngle !== undefined ? oldDay.lunarAngle : 0;
                const oldDate = oldDay.dateDisplay || '';
                const newDate = result.currentDay?.dateDisplay || '';
                const estimatedDays = estimateDaysBetweenDates(oldDate, newDate);
                newAngle = ((oldLunarAngle + estimatedDays * getDegreesPerDay(chatId)) % 360 + 360) % 360;
                phaseSource = `estimated ${estimatedDays}d from stored angle`;
            }

            // Normalize and store
            newAngle = ((newAngle % 360) + 360) % 360;
            const primaryEnabled=!!enabledMoonSlots(getMoonConfig(chatId)).primary;
            if (primaryEnabled) await setLunarAngle(chatId, newAngle);

            // Extra moons advance by the best-known skip length: exact when
            // the deterministic engine ran, else estimated from date strings.
            let extraMoonDays = appliedDaysSkipped;
            if (!Number.isInteger(extraMoonDays) || extraMoonDays < 0) {
                const oldDateEm = preSkipSnapshot.worldState?.currentDay?.dateDisplay || '';
                const est = estimateDaysBetweenDates(oldDateEm, result.currentDay?.dateDisplay || '');
                extraMoonDays = (Number.isInteger(est) && est > 0) ? est : 1;
            }

            // Generate new 7-day moon phase strip from the new angle
            // Build phenomena context from the committed landing day
            const cycleDays = getMoonConfig(chatId).moonCycleDays || 29.53058867;
            const phenOptions = buildMoonPhenomenaOptions(chatId, getCurrentDay(chatId), {
                cycleDays,
                // Failed landing forecast: do not borrow pre-skip future weather.
                forecast: landingForecastReady ? getForecast(chatId) : [],
                ...(!landingForecastReady ? {weatherToday: ''} : {})
            });
            if (primaryEnabled) await replaceMoonPhases(chatId, generateMoonPhases(newAngle, 7, 0, phenOptions));
            await refreshExtraMoons(chatId, extraMoonDays, phenOptions);

            const phaseInfo = getMoonPhaseForAngle(newAngle);
            nwstToast(`Moon phases recalculated (${phaseSource}). Anchored as "${phaseInfo.phaseName}" (${newAngle.toFixed(1)}°).`, 'info');
        } catch (moonErr) {
            console.warn('[NWST Timeskip] Moon phase recalculation failed (non-fatal):', moonErr);
        }

        // Refresh the optional real-world holiday cache after the deterministic
        // calendar lands on its new date. Failure is non-fatal and deliberately
        // uncached so the next story-day advancement retries.
        try {
            const holidayResult = await ensureNagerHolidayCacheForCurrentWindow(chatId);
            if (!holidayResult.ok && holidayResult.failedYears?.length) {
                nwstToast(`Nager.Date holiday fetch failed for ${holidayResult.failedYears.join(', ')}. NWST will retry when the story date advances. Check F12 for details.`, 'error');
            }
        } catch (holidayErr) {
            console.error('[NWST Timeskip] Nager.Date holiday refresh failed:', holidayErr);
            nwstToast('Nager.Date holiday fetch failed. NWST will retry when the story date advances. Check F12 for details.', 'error');
        }

        // A multi-day jump is also a day-boundary reconciliation point for
        // persistent NPC agency. Run only after the landing world's objective
        // state, events, Notebook, weather, and date are committed.
        try {
            const { runHiddenIntentionsDayAdvance } = await import('./hiddenIntentions.js?v=1.4.7');
            await runHiddenIntentionsDayAdvance(chatId);
        } catch (intentErr) {
            console.warn('[NWST Timeskip] Hidden Intentions reconciliation failed (non-fatal):', intentErr);
        }

        // Clear the persisted transaction marker only after every required
        // landing-state mutation has completed. This leaves a recoverable
        // checkpoint if the page reloads or the chat changes mid-skip.
        await commitTimeSkipSnapshot(chatId, snapshotKey);
        nwstToast('Time skip complete.', 'success');
        if (typeof window?.nwstRefreshTabs === 'function') window.nwstRefreshTabs('home', 'events', 'world', 'notebook');
        rumorBoundaryCommitted = true;
        return true;

    } catch (err) {
        // ── FAILURE RECOVERY: Roll back to pre-skip snapshot ────
        console.error('[NWST Timeskip] FAILED — rolling back:', err);
        if (!isChatScopeActive(rumorBoundaryScope)) {
            dlog('[NWST Timeskip] Active chat changed; abandoning stale time skip without rollback or UI changes.');
            return false;
        }

        if(err?.code==='NWST_PERSISTENCE_UNCERTAIN'){nwstToast('Time skip save is uncertain. Reopen the chat before retrying.','error');return false;}
        if (!rollbackPointSaved) {
            nwstToast(`Time skip failed before any story state changed: ${err.message}`, 'error');
            return false;
        }

        try {
            if(!mutationStarted && err.code!=='NWST_PERSISTENCE_UNCERTAIN'){await deleteSnapshot(chatId,snapshotKey);nwstToast('Time skip cancelled before updating story state.','warning');return false;}
            await saveWorldState(chatId, preSkipSnapshot.worldState,()=>isChatScopeActive(rumorBoundaryScope),
                {state:getSnapshots(chatId)[snapshotKey]?.characterLibraryStateSnapshot,ambientRiskState:getSnapshots(chatId)[snapshotKey]?.ambientRiskStateSnapshot});
            await saveAllEvents(chatId, preSkipSnapshot.events);
            await saveNotebook(chatId, preSkipSnapshot.notebook);
            if (weatherCommitted) await restoreWeatherRuntime(chatId, weatherBeforeCommit, weatherCommittedState);
            await commitTimeSkipSnapshot(chatId, snapshotKey,{rollback:true});
            nwstToast(`Time skip failed: ${err.message}. State rolled back.`, 'error');
            if (typeof window?.nwstRefreshTabs === 'function') window.nwstRefreshTabs('home', 'events', 'world', 'notebook');
        } catch (rollbackErr) {
            console.error('[NWST Timeskip] CRITICAL: Rollback also failed!', rollbackErr);
            nwstToast('Time skip failed and rollback was incomplete. Check console.', 'error');
        }

        return false;

    } finally {
        releaseStoryOperation(chatId, 'Time Skip');
        // Maintenance is non-fatal and never delays the completed boundary.
        if (rumorBoundaryCommitted && rumorBoundaryScope) {
            void Promise.resolve().then(() => {
                if (getSetting('enabled') && !getSetting('scanPaused'))
                    return import('./rumorMaintenance.js?v=1.4.7').then(({runRumorMaintenance}) =>
                        runRumorMaintenance(chatId, {scope:rumorBoundaryScope, expectedEpoch:rumorBoundaryEpoch}));
            }).catch(() => undefined);
        }
        showTimeskipLoading(false);
    }
}

/**
 * Recover a Time Skip that began mutating but never reached its persisted
 * commit marker (for example, reload/crash/chat switch during the foreground
 * operation). The existing Previous Day restore path is reused so world state,
 * events, Notebook, selected context/weather profile, weather simulation and
 * temporal migrations are restored consistently.
 */
export async function recoverInterruptedTimeSkip(chatId = getChatId()) {
    if (!chatId || getChatId() !== chatId) return false;
    const snapshots = snapshotWorld.getSnapshotHeaders?snapshotWorld.getSnapshotHeaders(chatId,['pendingTimeSkip','savedAt']):getSnapshots(chatId);
    const pending = Object.entries(snapshots || {})
        .filter(([key, value]) => key.startsWith('pre_skip_') && value?.pendingTimeSkip === true)
        .sort((a, b) => Number(b[1]?.savedAt || 0) - Number(a[1]?.savedAt || 0));
    if (pending.length === 0) return false;

    const [snapshotKey] = pending[0];
    console.warn(`[NWST Timeskip] Recovering interrupted Time Skip from ${snapshotKey}.`);
    const { restorePreviousDay } = await import('./dayAdvancement.js?v=1.4.7');
    const restored = await restorePreviousDay(snapshotKey, { silent: true });
    if (!restored) return false;
    await commitTimeSkipSnapshot(chatId, snapshotKey,{rollback:true});
    nwstToast('Recovered the pre-skip state from an interrupted Time Skip.', 'warning');
    return true;
}

// ── Date estimation helper ─────────────────────────────────────────────────

/**
 * Estimate the number of days between two freeform date strings.
 * Extracts the first numeric value from each string and computes the difference.
 * Falls back to 1 (minimum shift) if dates can't be parsed numerically.
 *
 * @param {string} oldDate - Previous dateDisplay string
 * @param {string} newDate - New dateDisplay string from LLM
 * @returns {number} Estimated days between the two dates (at least 1)
 */
function estimateDaysBetweenDates(oldDate, newDate) {
    if (!oldDate || !newDate) return 1;
    const oldNum = parseInt(oldDate.match(/\d+/)?.[0], 10);
    const newNum = parseInt(newDate.match(/\d+/)?.[0], 10);
    if (!isNaN(oldNum) && !isNaN(newNum) && newNum > oldNum) {
        return newNum - oldNum;
    }
    // Fallback: if dates contain month names or qualitative indicators,
    // default to a reasonable skip. Since we can't reliably parse
    // freeform narrative dates, 1 day is the safest minimum.
    return 1;
}

// ── Prompt building ───────────────────────────────────────────────────────

export function buildTimeskipPrompt(skipDesc, currentDay, conditions, events, notebook, settingContext, chatContext, computedSeason, eraPin = '') {
    let prompt = '';

    prompt += `TIME SKIP DESCRIPTION:\n"${skipDesc}"\n\n`;

    prompt += `=== CURRENT WORLD STATE ===\n`;
    prompt += `Date: ${currentDay.dateDisplay || '(not set)'}\n`;
    prompt += `Sub-Date: ${currentDay.dateSub || ''}\n`;
    prompt += `Sub-Date rule: era/calendar context only. Never append a city, country, region, or setting label such as a city or region name.\n`;
    if (eraPin) {
        prompt += `PLAYER-VERIFIED ERA: the player manually confirmed the era system ("${eraPin}"). Keep the new dateSub in this same era system — update era-relative year numbers for the elapsed time, but do NOT switch to a different era system.\n`;
    }
    prompt += `Stored Season: ${currentDay.season || '(not set)'}\n`;
    if (computedSeason) {
        prompt += `System-computed climatic season: ${computedSeason}\n`;
    }
    prompt += `Weather: ${currentDay.weatherToday || '(not set)'}\n`;
    prompt += `Flora: ${currentDay.flora || ''}\n`;
    prompt += `Fauna: ${currentDay.fauna || ''}\n`;
    if (conditions?.spiritual?.enabled === true && currentDay.spiritualClimate) {
        prompt += `Spiritual Climate: ${currentDay.spiritualClimate}\n`;
    }

    // Get current moon phase info for LLM context
    const chatId = getChatId();
    let moonPhaseName = '(not tracked)';
    let moonPhaseAngle = 0;
    let moonDay = 0;
    try {
        moonPhaseAngle = getLunarAngle(chatId);
        const phaseInfo = getMoonPhaseForAngle(moonPhaseAngle);
        moonPhaseName = phaseInfo.phaseName;
        moonDay = Math.round((moonPhaseAngle / 360) * 29.53);
    } catch (e) {
        // ignore
    }
    prompt += `Moon Phase: ${moonPhaseName} (${moonPhaseAngle.toFixed(1)}°, approximately Day ${moonDay} of the lunar cycle)\n\n`;

    // ── CALENDAR SYSTEM (date format reference) ─────────────────
    const calConfig = getCalendarConfig(chatId);
    if (calConfig.enabled) {
        const parsed = parseCurrentCalendarDate(
            currentDay?.dateDisplay || '', currentDay?.dateSub || '', calConfig,
            getSetting('dateFormatDMY') === true
        );
        const layout = calendarMonthLayoutFor(calConfig, parsed?.year || 1);
        const dayList = calConfig.weekDays.join(', ');
        prompt += `=== CALENDAR SYSTEM ===
`;
        prompt += `  Months (${layout.length} this year): ${layout.map(month => `${month.name} (${month.days} days)`).join(', ')}
`;
        prompt += `  Days of the week (${calConfig.weekDays.length} total): ${dayList}
`;
        prompt += `  Use these month and day names when generating scheduledDate values.

`;
    }

    // Conditions
    prompt += `=== WORLD CONDITIONS ===\n`;
    for (const [key, cond] of Object.entries(conditions)) {
        if (cond?.enabled !== true) continue;
        prompt += `[${key}]: ${cond.content || '(empty)'}\n`;
    }
    prompt += '\n';

    // Events
    prompt += `=== ALL EVENTS (${events.length}) ===\n`;
    for (const event of events) {
        const dateStr = event.scheduledDate ? ` [scheduled: ${event.scheduledDate}]` : '';
        prompt += `[${event.id}] [${event.tier}] [${event.status}]${dateStr} ${event.title}: ${event.description}\n`;
    }
    prompt += '\n';

    // Notebook summary
    prompt += `=== NOTEBOOK ===\n`;
    prompt += `Core - Unresolved: ${(notebook.core?.unresolvedDetail || []).join(' | ')}\n`;
    prompt += `Core - Promises: ${(notebook.core?.promiseThreatDeadline || []).join(' | ')}\n`;
    prompt += `Core - Offscreen: ${(notebook.core?.offscreenPressure || []).join(' | ')}\n`;
    prompt += `Core - Don't Forget: ${(notebook.core?.doNotForget || []).join(' | ')}\n`;
    prompt += `Mystery - Facts: ${(notebook.mystery?.establishedFacts || []).join(' | ')}\n`;
    prompt += `Mystery - Planted: ${(notebook.mystery?.plantedDetails || []).join(' | ')}\n`;
    prompt += `Mystery - Whereabouts: ${(notebook.mystery?.characterWhereabouts || []).join(' | ')}\n`;
    prompt += '\n';

    if (settingContext) {
        prompt += `=== SETTING CONTEXT ===\n${settingContext}\n\n`;
    }

    if (chatContext) {
        prompt += `=== RECENT NARRATIVE HISTORY — ALREADY OCCURRED / CONTEXT ONLY ===\n`;
        prompt += `(Narrated actions below are history at the landing point. Do not copy or paraphrase them into eventUpdates.newEvents. Explicit unfulfilled future commitments may inform a genuinely later projection, but the Event must describe what still comes next.)\n`;
        prompt += `${chatContext}\n\n`;
    }

    prompt += `Perform a complete time skip overhaul. For newEvents, run one final mental check: "Has this occurrence already happened anywhere above?" If yes, delete it. Respond with valid JSON only.`;

    return prompt;
}

// ── Chat context ──────────────────────────────────────────────────────────

function getVisibleChatContext(count = 20) {
    try {
        const ctx = SillyTavern.getContext();
        const chat = ctx.chat || [];
        const visibleMessages = chat.filter(isNarrativeChatMessage);

        return visibleMessages.slice(-count).map(msg => {
            const sender = msg.is_user ? 'USER/PC' : 'NARRATION';
            return `[${sender}]: ${msg.mes}`;
        }).join('\n');
    } catch (e) {
        console.warn('[NWST Timeskip] Could not gather recent visible chat context:', e);
        return '';
    }
}

// ── Response parsing ──────────────────────────────────────────────────────

export function parseTimeskipResponse(response) {
    if (!response || typeof response !== 'string') return null;

    let jsonStr = response.trim();
    const fenceMatch = jsonStr.match(/```(?:json)?\s*([\s\S]*?)```/);
    if (fenceMatch) jsonStr = fenceMatch[1].trim();
    const objMatch = jsonStr.match(/\{[\s\S]*\}/);
    if (objMatch) jsonStr = objMatch[0];

    try {
        const parsed = JSON.parse(jsonStr);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;

        // A time skip without a Current Day landing point is not a valid skip.
        // Accept either a new date label or a usable elapsed-day count because
        // the deterministic calendar can compute the other from the old date.
        const day = parsed.currentDay;
        if (!day || typeof day !== 'object' || Array.isArray(day)) return null;
        const daysSkipped = Number(day.daysSkipped);
        const hasDate = typeof day.dateDisplay === 'string' && day.dateDisplay.trim().length > 0;
        const hasDuration = Number.isInteger(daysSkipped) && daysSkipped >= 0 && daysSkipped <= 36500;
        if (!hasDate && !hasDuration) return null;

        for (const key of ['eventUpdates', 'conditionUpdates', 'notebookUpdates']) {
            if (parsed[key] !== undefined && (parsed[key] === null || typeof parsed[key] !== 'object' || Array.isArray(parsed[key]))) {
                console.warn(`[NWST Timeskip] Ignoring malformed response: ${key} was not an object.`);
                return null;
            }
        }
        return parsed;
    } catch (e) {
        console.error('[NWST Timeskip] JSON parse error:', e);
        return null;
    }
}

/**
 * Merge model-authored descriptive Current Day fields onto the canonical
 * pre-skip state. Response-only control fields (daysSkipped, moonPhaseName)
 * never belong in persistent world state, and omitted model fields must not
 * erase existing canonical data.
 */
export function mergeTimeskipCurrentDay(preDay = {}, modelDay = {}, options = {}) {
    const merged = { ...(preDay && typeof preDay === 'object' ? preDay : {}) };
    const spiritualEnabled = options.spiritualEnabled !== false;
    const stringFields = ['dateDisplay', 'dateSub', 'season', 'weatherToday', 'flora', 'fauna'];
    for (const key of stringFields) {
        if (typeof modelDay?.[key] === 'string') merged[key] = modelDay[key];
    }
    if (spiritualEnabled) {
        if (typeof modelDay?.spiritualClimate === 'string') merged.spiritualClimate = modelDay.spiritualClimate;
    } else {
        merged.spiritualClimate = '';
    }
    return merged;
}

// ── Apply helpers ─────────────────────────────────────────────────────────

async function applyEventUpdates(chatId, updates, reader = captureRumorReader(chatId), expectedEvents = null) {
    reader.assert();
    const events = getAllEvents(chatId);
    if(expectedEvents&&JSON.stringify(events)!==JSON.stringify(expectedEvents))throw new Error('Time Skip events changed; retry.');
    const currentDay = getCurrentDay(chatId);
    const currentDayCount = (currentDay && typeof currentDay.dayCount === 'number') ? currentDay.dayCount : null;
    const currentElapsedDay = (currentDay && Number.isInteger(currentDay.elapsedStoryDays)) ? currentDay.elapsedStoryDays : 0;

    // Only explicit LLM decisions mutate existing events. Omission means
    // "unchanged", not "resolved" — otherwise a truncated or incomplete
    // response can silently close unrelated future events.
    // Existing events that have started but not concluded should advance in
    // place. This gives the planner a correct destination for "the meetup is
    // underway" instead of forcing it to invent a duplicate new Event.
    for (const id of (updates.inProgress || [])) {
        const event = events.find(e => e.id === id);
        if (event && event.tier !== 'persistent' && event.status === 'pending' && reader.allow(recordText(event),'status')) {
            event.status = 'inprogress';
        }
    }

    for (const id of (updates.resolved || [])) {
        const event = events.find(e => e.id === id);
        if (event && event.tier !== 'persistent' && reader.allow(recordText(event),'status')) {
            event.status = 'resolved';
            event.resolveDay = currentDayCount;
            event.resolveElapsedDay = currentElapsedDay;
        }
    }

    for (const id of (updates.missed || [])) {
        const event = events.find(e => e.id === id);
        if (event && event.tier !== 'persistent' && reader.allow(recordText(event),'status')) {
            event.status = 'missed';
            event.resolveDay = currentDayCount;
            event.resolveElapsedDay = currentElapsedDay;
        }
    }

    // The undetermined tier is protected — deliberately timeless — so it is
    // neither a valid source nor a valid target for automated tier changes.
    const VALID_TIERS = ['immediate', 'week', 'month'];
    const tierChanges = (updates.tierChanges && typeof updates.tierChanges === 'object') ? updates.tierChanges : {};
    for (const [id, tier] of Object.entries(tierChanges)) {
        const event = events.find(e => e.id === id);
        if (event && event.tier !== 'undetermined' && event.tier !== 'persistent' && VALID_TIERS.includes(tier) && event.tier !== tier && reader.allow(recordText(event),'status')) {
            event.tier = tier;
            event.tierSetDay = currentDayCount;
            event.tierSetElapsedDay = currentElapsedDay;
        }
    }

    // Re-apply structural placement to every concretely dated active event.
    // Time Skip may change the current month by many days at once; dated events
    // therefore move into/out of the internal Future Scheduled queue based on
    // the new canonical date. Omission still does NOT auto-resolve or auto-miss
    // an event; only explicit LLM decisions can conclude one here.
    for (const event of events) {
        if (event.status !== 'pending' && event.status !== 'inprogress') continue;
        if (event.tier === 'persistent') continue;
        if (event.tier === 'undetermined' && typeof event.scheduledElapsedStart !== 'number') continue;
        const structuralTier = classifyScheduledEventTier(chatId, event.scheduledElapsedStart, event.scheduledElapsedEnd);
        if (structuralTier && structuralTier !== 'missed' && event.tier !== structuralTier) {
            event.tier = structuralTier;
            event.tierSetDay = currentDayCount;
            event.tierSetElapsedDay = currentElapsedDay;
        }
    }

    // Time Skip historically trusted newEvents blindly, allowing the Planning
    // LLM to turn recent history into a second copy of an already-completed
    // occurrence. Fail closed at the persistence boundary just like normal Event
    // Generation: reject duplicates/near-duplicates against the entire event
    // ledger (including concluded history) and reject retrospective summaries.
    const forwardNovelEvents = filterForwardNovelEvents((Array.isArray(updates.newEvents) ? updates.newEvents : []).filter(event=>reader.allow(recordText(event),'status')), events, {
        currentDay,
        calendarConfig: getCalendarConfig(chatId),
        onReject: (event, reason, details = {}) => {
            if (reason === 'duplicate') {
                const reference = details?.referenceEvent;
                // Fail-safe for models that still emit a current occurrence in
                // newEvents. If the matching tracked Event is pending and the
                // duplicate says the occurrence is already underway, advance the
                // tracked record instead of merely throwing the model output away.
                if (reference?.status === 'pending' && reference?.tier !== 'persistent' && isLikelyCurrentOccurrenceEvent(event) && reader.allow(recordText(reference),'status')) {
                    reference.status = 'inprogress';
                    dlog(`[NWST Timeskip] Rejected duplicate current-occurrence event and advanced existing Event to inprogress: "${reference?.title || '(untitled)'}"`);
                } else {
                    dlog(`[NWST Timeskip] Rejected duplicate/near-duplicate new event: "${event?.title || '(untitled)'}"`);
                }
            }
            else if (reason === 'past_schedule') dlog(`[NWST Timeskip] Rejected new event scheduled before the landing day: "${event?.title || '(untitled)'}"`);
            else if (reason === 'retrospective') dlog(`[NWST Timeskip] Rejected retrospective new event (already happened): "${event?.title || '(untitled)'}"`);
        }
    });

    // Persist the modified event ledger after duplicate/current-occurrence
    // recovery has had a chance to advance matching existing Events.
    await saveAllEvents(chatId, events,reader.validate);

    // Add only validated new events after participant completion. NPC events that
    // still lack a resolvable named participant are preserved and surfaced for review.
    const participantResult = await completeEventParticipants(chatId, forwardNovelEvents, {
        notebook: getNotebook(chatId),
        reviewAll: true
    });
    for (const newEvent of participantResult.events) {
        // Time skips may create ordinary future events, but never Persistent
        // trackers. Persistent additions require the scanner/generation approval path.
        if (newEvent?.tier === 'persistent' || !reader.allow(recordText(newEvent),'status')) continue;
        reader.assert();
        await addEvent(chatId, {
            ...newEvent,
            status: 'pending',
            origin: 'generated'
        },reader.validate);
    }
    if (participantResult.invalidNPC.length) {
        console.warn('[NWST TimeSkip] Preserved NPC event(s) that still need participant review:', participantResult.invalidNPC);
        nwstToast(`${participantResult.invalidNPC.length} NPC event(s) failed to generate with a named participant. They were preserved; review them in Events.`, 'warning');
    }
}

async function applyConditionUpdates(chatId, updates, enabledKeys = null, reader = captureRumorReader(chatId), expectedConditions = null) {
    if(expectedConditions&&JSON.stringify(getConditions(chatId))!==JSON.stringify(expectedConditions))throw new Error('Time Skip conditions changed; retry.');
    for (const [key, content] of Object.entries(updates)) {
        if (enabledKeys instanceof Set && !enabledKeys.has(key)) continue;
        if (typeof content === 'string' && content.trim()) {
            reader.assert();
            if(reader.allow(content,'fact',getConditions(chatId)[key]?.content||''))await updateConditionContent(chatId, key, content,reader.validate);
        }
    }
}

async function applyNotebookUpdates(chatId, updates, reader = captureRumorReader(chatId), expectedNotebook = null) {
    reader.assert();
    const notebook = getNotebook(chatId);
    if(expectedNotebook && JSON.stringify(notebook)!==JSON.stringify(expectedNotebook))throw new Error('Time Skip notebook changed; retry.');
    const CORE_FIELDS = ['unresolvedDetail', 'promiseThreatDeadline', 'offscreenPressure', 'doNotForget'];
    const MYSTERY_FIELDS = ['establishedFacts', 'plantedDetails', 'characterWhereabouts', 'inconsistenciesFlagged', 'currentToneAtmosphere'];

    const applyRemovals = (section, removals, allowedFields) => {
        if (!removals || typeof removals !== 'object') return;
        for (const [fieldName, indexes] of Object.entries(removals)) {
            if (!allowedFields.includes(fieldName) || !Array.isArray(indexes) || !Array.isArray(section[fieldName])) continue;
            const validIndexes = [...new Set(indexes)]
                .filter(index => Number.isInteger(index) && index >= 0 && index < section[fieldName].length)
                .sort((a, b) => b - a);
            for (const index of validIndexes) {
                if(reader.allow(section[fieldName][index],'destructive'))section[fieldName].splice(index, 1);
            }
        }
    };

    const applyAdditions = (section, additions, allowedFields) => {
        if (!additions || typeof additions !== 'object') return;
        for (const [fieldName, bullets] of Object.entries(additions)) {
            if (!allowedFields.includes(fieldName) || !Array.isArray(bullets) || !Array.isArray(section[fieldName])) continue;
            for (const bullet of bullets) {
                if (typeof bullet !== 'string') continue;
                const trimmed = bullet.trim();
                if (trimmed && !section[fieldName].includes(trimmed) && reader.allow(trimmed,socialField(fieldName))) {
                    section[fieldName].push(trimmed);
                }
            }
        }
    };

    applyRemovals(notebook.core, updates.removeCoreBullets, CORE_FIELDS);
    applyAdditions(notebook.core, updates.addCoreBullets, CORE_FIELDS);
    applyRemovals(notebook.mystery, updates.removeMysteryBullets, MYSTERY_FIELDS);
    applyAdditions(notebook.mystery, updates.addMysteryBullets, MYSTERY_FIELDS);

    await saveNotebook(chatId, notebook,reader.validate);
    dlog('[NWST Timeskip] Notebook updates applied.');
}

// ── Loading UI ────────────────────────────────────────────────────────────

function showTimeskipLoading(show) {
    const homePane = document.getElementById('nwst-pane-home');
    if (homePane) {
        homePane.classList.toggle('nwst-loading', show);
    }

    const jumpBtn = document.getElementById('nwst-timeskip-jump');
    if (jumpBtn) {
        jumpBtn.disabled = show;
        jumpBtn.textContent = show ? 'Processing...' : 'Jump →';
    }
}
