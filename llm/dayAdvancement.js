import * as snapshotWorld from '../data/worldState.js?v=1.4.7';
import {ADVISORY_WEATHER_INSTRUCTION,naturalHazardForecastAuthority} from '../data/weatherEvidence.js?v=1.4.7';
/* eslint-disable */
// =============================================================================
// NWST Day Advancement LLM — llm/dayAdvancement.js
// =============================================================================
// Handles the "Next Day" process:
//   1. Calls Day Advancement LLM with current date + setting context + forecast + moon phase
//   2. Receives updated date strings, new 7-day forecast, updated 7-day moon phases
//   3. Saves results to storage
//   4. Then triggers currentDaySynth.js to rewrite the Current Day narrative block
//   5. Rolls event horizon forward
//   6. Saves a per-day snapshot for Previous Day restoration
//
// Previous Day: NO API calls — restores saved snapshot exactly.
// =============================================================================

import { getChatId, nwstToast, captureChatScope, isChatScopeActive } from '../utils.js?v=1.4.7';
import { getSetting } from '../index.js?v=1.4.7';
import { getSettingContext, getCurrentDay, updateCurrentDay,
         getForecast, replaceForecast, getMoonPhases, replaceMoonPhases,
         saveSnapshot, deleteSnapshot, commitDayAdvanceSnapshot, getLatestSnapshot, getSnapshots, getWorldState,
         getSeasonConfig, getCalendarConfig, getEraPin,
         getExtraMoons, saveExtraMoons } from '../data/worldState.js?v=1.4.7';
import { computeDeterministicDate, advanceCurrentCalendarDate, applyForecastLabelsFromWeekday, parseCurrentCalendarDate, weekdayIndexFromDisplay, wrapDayCount, extractYearFromText, dateFromDayCount, resolveScheduledElapsedWindow, addDaysToDate, daysBetweenCalendarDates, calendarMonthLayoutFor, gregorianWeekdayIndex, weekdayIndexForDayCount, dayOfYearFor } from '../lib/calendarMath.js?v=1.4.7';
import { getAllEvents, saveAllEvents, rollEventHorizon, compactEventHorizon, classifyScheduledEventTier, reconcileEventTiers } from '../data/events.js?v=1.4.7';
import { runEventValidityReview } from './eventValidity.js?v=1.4.7';
import { getNotebook } from '../data/notebook.js?v=1.4.7';
import { resolveProfile, generateWithProfile } from './connections.js?v=1.4.7';
import { LLM_TOKEN_BUDGETS } from './tokenBudgets.js?v=1.4.7';
import { dlog } from "../lib/debug.js?v=1.4.7";
import { acquireStoryOperation, releaseStoryOperation, getActiveStoryOperation, getStoryOperationEpoch } from '../lib/storyOperationLock.js?v=1.4.7';

// One in-memory owner per chat. The persisted snapshot marker below handles
// interrupted/crashed operations across chat switches or page reloads.
const dayAdvanceInFlight = new Set();
import { enabledMoonSlots } from '../lib/moonIdentity.js?v=1.4.7';
import { getMoonConfig, getMoonPhenomenonOverrides, getOverrideDisplayLabel } from '../data/moons.js?v=1.4.7';
import { ensureNagerHolidayCacheForCurrentWindow } from '../data/nagerDate.js?v=1.4.7';
import { prepareSevereWeatherAdvance, commitPreparedWeather, formatSystemConstraint, getSevereWeatherConstraint, getWeatherProfileForecastContext, getWeatherProfilesState } from '../data/severeWeather.js?v=1.4.7';


// ── Moon phase calculation (programmatic — no LLM involvement) ────────────

/**
 * The 8 standard moon phases with their angle ranges and icons.
 * Phase angle is measured from New Moon (0°) through each octant.
 * @constant
 */
const MOON_PHASES = [
    { name: 'New Moon',        icon: '🌑', minAngle: 0,      maxAngle: 22.5 },
    { name: 'Waxing Crescent', icon: '🌒', minAngle: 22.5,   maxAngle: 67.5 },
    { name: 'First Quarter',   icon: '🌓', minAngle: 67.5,   maxAngle: 112.5 },
    { name: 'Waxing Gibbous',  icon: '🌔', minAngle: 112.5,  maxAngle: 157.5 },
    { name: 'Full Moon',       icon: '🌕', minAngle: 157.5,  maxAngle: 202.5 },
    { name: 'Waning Gibbous',  icon: '🌖', minAngle: 202.5,  maxAngle: 247.5 },
    { name: 'Last Quarter',    icon: '🌗', minAngle: 247.5,  maxAngle: 292.5 },
    { name: 'Waning Crescent', icon: '🌘', minAngle: 292.5,  maxAngle: 337.5 },
];

/**
 * Get the configured moon cycle length (degrees per day).
 * Reads from Settings so fantasy worlds can override the 29.53-day default.
 * @returns {number} Degrees of lunar progression per day
 */
export function getDegreesPerDay(chatId = getChatId()) {
    const cycleDays = getMoonConfig(chatId).moonCycleDays || 29.53058867;
    return 360 / cycleDays;
}

/**
 * Get the stored lunar angle for the current chat.
 * The lunar angle (0-360) represents the absolute position in the lunar cycle,
 * where 0 = New Moon. This is stored in currentDay.lunarAngle.
 * @param {string} chatId
 * @returns {number} Angle in degrees, defaults to 0 if not yet set
 */
export function getLunarAngle(chatId) {
    const day = getCurrentDay(chatId);
    if (day && typeof day.lunarAngle === 'number' && !isNaN(day.lunarAngle)) {
        return ((day.lunarAngle % 360) + 360) % 360;
    }
    return 0;
}

/**
 * Set the stored lunar angle for the current chat.
 * @param {string} chatId
 * @param {number} angle - Angle in degrees (will be normalized to 0-360)
 */
export async function setLunarAngle(chatId, angle, validate = null) {
    const normalized = ((angle % 360) + 360) % 360;
    await updateCurrentDay(chatId, { lunarAngle: normalized }, validate);
}

/**
 * Get the center angle for a given moon phase name.
 * @param {string} phaseName - e.g. "Waning Gibbous"
 * @returns {number} Center angle in degrees (0-360), defaults to 0 (New Moon) if unknown.
 */
export function getPhaseAngle(phaseName) {
    const phase = MOON_PHASES.find(p => p.name.toLowerCase() === (phaseName || '').toLowerCase());
    if (phase) return (phase.minAngle + phase.maxAngle) / 2;
    return 0;
}

/**
 * Get moon phase name and icon for a given angle in the lunar cycle.
 * @param {number} angle - Angle in degrees (0-360)
 * @returns {{ phaseName: string, icon: string }}
 */
export function getMoonPhaseForAngle(angle) {
    const normalized = ((angle % 360) + 360) % 360;
    const phase = MOON_PHASES.find(p => normalized >= p.minAngle && normalized < p.maxAngle);
    if (phase) return { phaseName: phase.name, icon: phase.icon };
    // Angle >= 337.5 wraps around to New Moon
    return { phaseName: 'New Moon', icon: '🌑' };
}

/**
 * Generate N days of moon phases starting from an anchor angle.
 * Each subsequent day advances by getDegreesPerDay() through the lunar cycle,
 * yielding physically accurate progression (e.g., Full Moon → Waning Gibbous →
 * Last Quarter → Waning Crescent over ~10 days).
 *
 * @param {number} anchorAngle - Absolute angle in degrees (0-360) for day 0
 * @param {number} [numDays=7] - Number of days to generate
 * @param {number} [startOffset=0] - Day offset from anchor for the first entry
 * @returns {Array<{label: string, icon: string, phaseName: string}>}
 */
/**
 * Build the shared context used by moon-phenomenon generation.
 * Calendar parsing is intentionally centralized so Blue Moon detection uses
 * the active NWST calendar instead of guessing from prose.
 *
 * @param {string} chatId
 * @param {object|null} [dayOverride]
 * @param {object} [overrides]
 * @returns {object}
 */
export function buildMoonPhenomenaOptions(chatId, dayOverride = null, overrides = {}) {
    const day = dayOverride || getCurrentDay(chatId) || {};
    const calendarConfig = getCalendarConfig(chatId);
    const dmy = getSetting('dateFormatDMY') === true;
    const baseCalendarDate = parseCurrentCalendarDate(
        day.dateDisplay || '',
        day.dateSub || '',
        calendarConfig,
        dmy
    );

    return {
        season: day.season || '',
        // A failed chronology forecast leaves the previous UI forecast intact,
        // but it must not masquerade as the landing day's lunar visibility.
        weatherToday: day.moonForecastStale ? '' : (day.weatherToday || ''),
        forecast: day.moonForecastStale ? [] : (getForecast(chatId) || []),
        cycleDays: getMoonConfig(chatId).moonCycleDays || 29.53058867,
        calendarConfig,
        baseCalendarDate,
        baseElapsedDay: Number.isInteger(day.elapsedStoryDays) ? day.elapsedStoryDays : null,
        moonId: 'primary',
        chatId,
        enableMoonPhenomena: getMoonConfig(chatId).enableMoonPhenomena !== false,
        manualOverrides: getMoonPhenomenonOverrides(chatId),
        ...overrides,
        // No caller may reintroduce pre-boundary weather until a usable
        // forecast has actually been committed for the landing day.
        ...(day.moonForecastStale ? { forecast: [], weatherToday: '' } : {})
    };
}

/**
 * Normalize stored phenomenon labels from older builds.
 * Removed culture-specific labels are dropped, Lunar Ring is renamed, and a
 * legacy standalone Blood Moon is discarded unless a total lunar eclipse is
 * explicitly present.
 *
 * @param {unknown} value
 * @returns {string[]}
 */
export function normalizeMoonPhenomena(value, options = {}) {
    if (!Array.isArray(value)) return [];

    const normalized = [];
    for (const raw of value) {
        if (typeof raw !== 'string') continue;
        if (raw === '🌾 Harvest Moon' || raw === '🏹 Hunter Moon') continue;
        if (raw === '☀️ Solar Eclipse' || raw === '🌑 Lunar Eclipse') continue;
        const label = raw === '🌙 Lunar Ring' ? '🌙 Lunar Halo' : raw;
        if (!normalized.includes(label)) normalized.push(label);
    }

    const hasTotalLunarEclipse = normalized.includes('🌑 Total Lunar Eclipse');
    return (hasTotalLunarEclipse || options.allowStandaloneBloodMoon === true)
        ? normalized
        : normalized.filter(label => label !== '🌕 Blood Moon');
}

/**
 * Generate moon phase entries for a range of days, optionally computing phenomena.
 * Phenomena are stored at generation time so they remain stable across renders.
 *
 * @param {number} anchorAngle - Starting lunar angle in degrees
 * @param {number} [numDays=7] - Number of days to generate
 * @param {number} [startOffset=0] - Day offset from anchor
 * @param {object|null} [phenomenaOptions=null] - Context from buildMoonPhenomenaOptions()
 * @param {number|null} [cycleDaysOverride=null] - Per-moon cycle override
 * @returns {object[]} Array of { label, icon, phaseName, phenomena? }
 */
export function generateMoonPhases(anchorAngle, numDays = 7, startOffset = 0, phenomenaOptions = null, cycleDaysOverride = null) {
    const labels = ['Today', 'Day 2', 'Day 3', 'Day 4', 'Day 5', 'Day 6', 'Day 7'];
    const cycleDays = (Number(cycleDaysOverride) > 0)
        ? Number(cycleDaysOverride)
        : (Number(phenomenaOptions?.cycleDays) > 0 ? Number(phenomenaOptions.cycleDays) : 29.53058867);
    const degPerDay = 360 / cycleDays;
    const phases = [];

    for (let i = 0; i < numDays; i++) {
        const dayOffset = startOffset + i;
        const angle = anchorAngle + dayOffset * degPerDay;
        const { phaseName, icon } = getMoonPhaseForAngle(angle);
        const entry = {
            label: labels[i] || `Day ${i + 1}`,
            icon,
            phaseName
        };

        if (phenomenaOptions) {
            const calendarDate = phenomenaOptions.baseCalendarDate && phenomenaOptions.calendarConfig
                ? addDaysToDate(phenomenaOptions.baseCalendarDate, dayOffset, phenomenaOptions.calendarConfig)
                : null;
            const forecastEntry = Array.isArray(phenomenaOptions.forecast)
                ? phenomenaOptions.forecast[dayOffset]
                : null;
            const weatherForDay = forecastEntry?.description
                || forecastEntry?.weather
                || (dayOffset === 0 ? phenomenaOptions.weatherToday : '')
                || '';

            const dayOptions = {
                ...phenomenaOptions,
                anchorAngle,
                dayOffset,
                absoluteElapsedDay: Number.isInteger(phenomenaOptions.baseElapsedDay) ? phenomenaOptions.baseElapsedDay + dayOffset : null,
                calendarDate,
                weatherToday: weatherForDay
            };
            entry.phenomena = getMoonPhenomena(angle, dayOffset, cycleDays, dayOptions);
            // The master phenomenon switch disables both automatic and manual
            // projections, without deleting the saved override configuration.
            const enabled = dayOptions.enableMoonPhenomena !== false
                && getMoonConfig(dayOptions.chatId || getChatId()).enableMoonPhenomena !== false;
            const manual = enabled ? applyManualMoonOverrides(entry.phenomena, dayOptions) : { labels: [], details: {} };
            entry.phenomena = normalizeMoonPhenomena(entry.phenomena, {
                allowStandaloneBloodMoon: manual.labels.includes('🌕 Blood Moon')
            });
            if (manual.labels.length > 0) entry.manualPhenomena = manual.labels;
            if (Object.keys(manual.details).length > 0) entry.phenomenaDetails = manual.details;
        }

        phases.push(entry);
    }

    return phases;
}

/**
 * Compute a lunar angle from a narrative date string by scanning for
 * explicit phase names, partial phase clues, or numeric day-of-month values.
 *
 * This is the key fix for "Regen always starts from New Moon" — instead of
 * defaulting to 0 (New Moon), we try to extract a meaningful position from
 * whatever date text the user or LLM has set.
 *
 * Detection order (first match wins):
 *   1. Explicit phase name (e.g. "Full Moon", "Waning Gibbous")
 *   2. Partial phase clues (e.g. "Waxing" → mid-waxing, "Crescent" → ~45°)
 *   3. "Day {N}" or "Date {N}" patterns — treated as day-of-cycle
 *   4. Numeric dates parsed as month/day/year → uses day-of-month component
 *   5. Any first integer found → mapped through the cycle length
 *   6. Fallback: 0° (New Moon) if nothing can be parsed
 *
 * @param {string} dateDisplay - The narrative date string (e.g. "Chrysanthemum Month · Seventh Day of the Waxing Moon")
 * @returns {number} Angle in degrees (0-360), 0 = New Moon
 */
export function computeLunarAngleFromDate(dateDisplay, dateSub = '', chatId = getChatId()) {
    if (!dateDisplay) return 0;

    const text = dateDisplay.toLowerCase().trim();
    const cycleDays = getMoonConfig(chatId).moonCycleDays || 29.53058867;

    // ── 1. Explicit phase name (highest priority) ────────────────
    // Build patterns from the MOON_PHASES array for future-proofing
    for (const phase of MOON_PHASES) {
        const phrase = phase.name.toLowerCase();
        if (text.includes(phrase)) {
            return (phase.minAngle + phase.maxAngle) / 2;
        }
    }

    // ── 2. Partial phase clues ───────────────────────────────────
    const partials = [
        { regex: /\bwaxing\b/,     angle: 45 },   // Mid-waxing crescent
        { regex: /\bwaning\b/,     angle: 225 },  // Mid-waning gibbous
        { regex: /\bcrescent\b/,   angle: 45 },   // Waxing crescent
        { regex: /\bgibbous\b/,    angle: 135 },  // Waxing gibbous
        { regex: /\bquarter\b/,    angle: 90 },   // First quarter
        { regex: /\bhalf\s*moon\b/, angle: 90 },  // Half moon = quarter
    ];
    for (const { regex, angle } of partials) {
        if (regex.test(text)) return angle;
    }

    // ── 3. "Day {N}" or "Date {N}" pattern ──────────────────────
    // e.g. "Day 7 of the Waxing Moon" → day 7 of cycle → ~85°
    const dayMatch = text.match(/(?:^|\s)(?:day|date)\s*(\d+)/);
    if (dayMatch) {
        const dayNum = parseInt(dayMatch[1], 10);
        if (dayNum >= 1 && dayNum <= 999) {
            return ((dayNum / cycleDays) * 360) % 360;
        }
    }

    // ── 4. Ordinal date patterns ("Seventh Day", "15th") ────────
    // Common in fantasy date formats
    const ordinals = {
        'first': 1, 'second': 2, 'third': 3, 'fourth': 4, 'fifth': 5,
        'sixth': 6, 'seventh': 7, 'eighth': 8, 'ninth': 9, 'tenth': 10,
        'eleventh': 11, 'twelfth': 12, 'thirteenth': 13, 'fourteenth': 14,
        'fifteenth': 15, 'sixteenth': 16, 'seventeenth': 17, 'eighteenth': 18,
        'nineteenth': 19, 'twentieth': 20, 'twenty-first': 21, 'twenty-second': 22,
        'twenty-third': 23, 'twenty-fourth': 24, 'twenty-fifth': 25,
        'twenty-sixth': 26, 'twenty-seventh': 27, 'twenty-eighth': 28,
        'twenty-ninth': 29, 'thirtieth': 30, 'thirty-first': 31,
    };
    for (const [word, num] of Object.entries(ordinals)) {
        if (text.includes(word) && text.includes('day')) {
            return ((num / cycleDays) * 360) % 360;
        }
    }

    const parsed= chatId ? parseCurrentCalendarDate(dateDisplay, dateSub, getCalendarConfig(chatId), getSetting('dateFormatDMY')===true) : null;
    if (parsed) return ((parsed.day / cycleDays) * 360) % 360;

    // ── 5. Structured numeric dates (month/day/year, day/month/year) ──
    // Try to extract a day-of-month component and map through the cycle
    const datePatterns = [
        // 11/7/1125 or 11-7-1125 — month/day/year or day/month/year
        /(\d{1,2})\s*[\/\-\.]\s*(\d{1,2})\s*[\/\-\.]\s*(\d{2,4})/,
        // "Month 3, Day 14" format
        /(?:month|moon)\s*(\d+)[,\s]+(?:day|date)\s*(\d+)/i,
    ];

    for (const pattern of datePatterns) {
        const m = text.match(pattern);
        if (m) {
            // For month/day/year, day is group 2; for "Month X, Day Y" it's group 2
            const dayOfMonth = parseInt(pattern === datePatterns[0] && getSetting('dateFormatDMY') === true ? m[1] : m[2], 10);
            if (dayOfMonth >= 1 && dayOfMonth <= 31) {
                return ((dayOfMonth / cycleDays) * 360) % 360;
            }
        }
    }

    // ── 6. Any first integer found in the text ───────────────────
    // Broad fallback — treats the first number as a cycle position
    const anyNum = text.match(/\d+/);
    if (anyNum) {
        const num = parseInt(anyNum[0], 10);
        if (num >= 1 && num <= 999) {
            return ((num / cycleDays) * 360) % 360;
        }
    }

    // ── 7. Fallback: New Moon ───────────────────────────────────
    // If nothing matched, return 0 (New Moon position)
    return 0;
}

// ── Seasonal Engine ───────────────────────────────────────────────────────

/**
 * Compute the current season name from the cyclical calendar day and season config.
 *
 * Modes:
 *   'auto'     — cycles through the configured season map using 1-based cyclical dayCount
 *   'static'   — always returns the first season name (for timeless settings)
 *   'disabled' — returns null (seasons are entirely LLM-controlled, legacy behavior)
 *
 * @param {number} dayCount - 1-based cyclical position within the current calendar year
 * @param {object} seasonConfig - Per-chat season configuration { mode, yearLength, seasons[] }
 * @returns {string|null} The computed season name, or null if disabled
 */
export function computeSeason(dayCount, seasonConfig) {
    if (!seasonConfig || seasonConfig.mode === 'disabled') return null;
    if (seasonConfig.mode === 'static') {
        return seasonConfig.seasons?.[0]?.name || null;
    }
    // dayCount is already the 1-based cyclical position inside the current
    // calendar year. Do not modulo it again: that would turn a leap-year Day
    // 366 into Day 1 when the season map is configured for a 365-day base year.
    // Clamp only as a defensive fallback for a calendar/season-length mismatch.
    // Wrap-around season bands (e.g. Winter 334 -> 58) are supported directly.
    const yearLength = seasonConfig.yearLength || 365;
    const rawDay = Math.max(1, Math.trunc(dayCount) || 1);
    const dayOfYear = Math.min(rawDay, yearLength);
    const seasons = seasonConfig.seasons || [];
    for (const s of seasons) {
        const start = Math.max(1, Number(s.startDay) || 1);
        const end = Math.max(1, Number(s.endDay) || 1);
        const inRange = start <= end
            ? (dayOfYear >= start && dayOfYear <= end)
            : (dayOfYear >= start || dayOfYear <= end);
        if (inRange) return s.name;
    }
    return seasons[0]?.name || null;
}

/**
 * Convenience: get the computed season for a chat by reading dayCount + seasonConfig.
 * @param {string} chatId
 * @returns {string|null} The computed season name, or null if disabled
 */
export function getComputedSeason(chatId) {
    const day = getCurrentDay(chatId);
    const dayCount = (day && typeof day.dayCount === 'number') ? day.dayCount : 0;
    const seasonConfig = getSeasonConfig(chatId);
    return computeSeason(dayCount, seasonConfig);
}

/**
 * Get configured moons from settings (array of moon definitions).
 * Falls back to a single default moon if no configuration exists.
 * @returns {Array<{id: string, name: string, cycleDays: number, enabled: boolean}>}
 */
export function getConfiguredMoons(chatId = getChatId()) {
    const {primary, extras} = enabledMoonSlots(getMoonConfig(chatId));
    return [...(primary ? [primary] : []), ...extras];
}

/**
 * Regenerate the state of every configured moon beyond the first. The primary
 * moon keeps the legacy single-moon pipeline (lunarAngle + moonPhases)
 * untouched; extras each carry their own angle and 7-day phase strip,
 * advanced by their own cycle length.
 *
 * daysDelta: how many story days to advance each extra moon (0 = recompute
 * phases from the stored angle without advancing — used by regen paths).
 * A moon not seen before is seeded deterministically from the day counter,
 * so two moons with different cycles start at sensibly different phases.
 * Failures never break the caller — the primary moon is unaffected.
 *
 * @param {string} chatId
 * @param {number} daysDelta
 * @param {object|null} phenBase - Base phenomena options (season/weather); per-moon cycleDays is applied here
 */
export async function refreshExtraMoons(chatId, daysDelta = 0, phenBase = null, { validate = null, fillOnly = false } = {}) {
    try {
        const config = getMoonConfig(chatId);
        const {extras:extrasCfg} = enabledMoonSlots(config);
        const stored = getExtraMoons(chatId);
        const configuredIds = new Set((config.moons || []).filter(m=>m.id!=='primary').map(m=>m.id));
        const activeIds = new Set(extrasCfg.map(m=>m.id));
        // Keep disabled moons' history without advancing or projecting it.
        // Re-enabling reseeds from the current day rather than stale chronology.
        const dormant = stored.filter(m=>configuredIds.has(m.id)&&!activeIds.has(m.id)).map(m=>({...m,inactive:true}));
        const day = getCurrentDay(chatId);
        const dayCount = (day && typeof day.dayCount === 'number') ? day.dayCount : 0;
        const out = [...dormant];
        for (let i = 0; i < extrasCfg.length; i++) {
            const cfg = extrasCfg[i];
            const id = cfg.id || `moon_idx_${i + 1}`;
            const cycle = (Number(cfg.cycleDays) > 0) ? Number(cfg.cycleDays) : 29.53058867;
            const degPerDay = 360 / cycle;
            const prev = stored.find(x => x && x.id === id);
            if (fillOnly && !prev?.inactive && prev?.phases?.length === 7 && Number(prev.cycleDays)===cycle) { out.push({...prev,name:cfg.name || 'Moon'}); continue; }
            let angle;
            if (prev && !prev.inactive && Number.isFinite(prev.angle)) {
                angle = ((prev.angle + (daysDelta || 0) * degPerDay) % 360 + 360) % 360;
            } else {
                angle = ((dayCount * degPerDay) % 360 + 360) % 360;
            }
            const phen = phenBase ? { ...phenBase, cycleDays: cycle, moonId: id, moonName: cfg.name || 'Moon' } : null;
            const phases = generateMoonPhases(angle, 7, 0, phen, cycle);
            out.push({ id, name: cfg.name || 'Moon', cycleDays: cycle, angle, phases });
        }
        if(!fillOnly||JSON.stringify(out)!==JSON.stringify(stored))await saveExtraMoons(chatId, out, validate);
        return true;
    } catch (err) {
        console.warn('[NWST DayAdvancement] Extra-moon refresh failed (primary moon unaffected):', err);
        return false;
    }
}

/**
 * Reconcile generated labels against newly committed weather and the current
 * controls without re-anchoring moons or advancing chronology. Only existing
 * strips are updated; forecast-only operations must not initialize moons.
 */
export async function reconcileMoonPhenomena(chatId, validate = null) {
    const day = getCurrentDay(chatId) || {};
    const options = buildMoonPhenomenaOptions(chatId, day);
    const config = getMoonConfig(chatId);
    const { primary, extras } = enabledMoonSlots(config);
    const primaryPhases = getMoonPhases(chatId) || [];
    const storedExtras = getExtraMoons(chatId);
    const signature = () => JSON.stringify([getCurrentDay(chatId), getForecast(chatId), getCalendarConfig(chatId),
        getSetting('dateFormatDMY') === true, getMoonConfig(chatId), getMoonPhenomenonOverrides(chatId),
        getExtraMoons(chatId).map(m => [m.id,m.angle,m.cycleDays,m.inactive])]);
    const baseline = signature();
    const guard = () => (!validate || validate()) && signature() === baseline;
    const overlay = (old, angle, phen, cycle) => {
        const generated = generateMoonPhases(angle, old.length, 0, phen, cycle);
        return old.map((entry, i) => {
            const { phenomena, manualPhenomena, phenomenaDetails, ...rest } = entry;
            const fresh = generated[i];
            return { ...rest, phenomena: fresh.phenomena,
                ...(fresh.manualPhenomena ? {manualPhenomena:fresh.manualPhenomena} : {}),
                ...(fresh.phenomenaDetails ? {phenomenaDetails:fresh.phenomenaDetails} : {}) };
        });
    };
    if (!guard()) return false;
    if (primary && primaryPhases.length) {
        const next = overlay(primaryPhases, getLunarAngle(chatId), options, config.moonCycleDays);
        if (JSON.stringify(next) !== JSON.stringify(primaryPhases)) await replaceMoonPhases(chatId, next, guard);
    }
    const nextExtras = storedExtras.map(m => {
        const cfg = extras.find(slot => slot.id === m.id);
        if (!cfg || m.inactive || !Number.isFinite(m.angle) || !m.phases?.length) return m;
        return {...m, phases: overlay(m.phases,m.angle,{...options,moonId:m.id},cfg.cycleDays)};
    });
    if (!guard()) return false;
    if (JSON.stringify(nextExtras) !== JSON.stringify(storedExtras)) await saveExtraMoons(chatId,nextExtras,guard);
    return guard();
}

/**
 * Each alignment belongs to exactly one sampled day (earlier day wins a tie).
 * A half-open window also works when custom cycles are shorter than 8 days.
 * A one-day cycle may have both new and full alignment within the same day.
 */
function isMoonAlignmentPeak(angle, targetAngle, cycleDays) {
    const halfStep = 180 / Math.max(1, Number(cycleDays) || 29.53058867);
    const signed = (((angle - targetAngle) % 360) + 540) % 360 - 180;
    const epsilon = 1e-7;
    return signed >= -halfStep - epsilon && signed < halfStep - epsilon;
}

/** Stable FNV-1a hash converted to a 0-1 roll. */
function deterministicMoonRoll(key) {
    let hash = 0x811c9dc5;
    const text = String(key);
    for (let i = 0; i < text.length; i++) {
        hash ^= text.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193);
    }
    return (hash >>> 0) / 0x100000000;
}

function moonPhenomenonRoll(angle, dayIndex, cycleDays, salt, options = {}) {
    const date = options.calendarDate;
    const dateKey = date
        ? `${date.year}:${date.month}:${date.day}`
        : Number.isInteger(options.absoluteElapsedDay)
            ? `elapsed:${options.absoluteElapsedDay}`
            : `angle:${Math.round((((angle % 360) + 360) % 360) * 1000) % 360000}`;
    const moonKey = options.moonId || options.moonName || 'primary';
    return deterministicMoonRoll(`${moonKey}|${Number(cycleDays).toFixed(6)}|${dateKey}|${salt}`);
}

function hasAnyKeyword(text, keywords) {
    return keywords.some(keyword => text.includes(keyword));
}

function weightedMoonChoice(candidates, roll) {
    if (!Array.isArray(candidates) || candidates.length === 0) return null;
    const total = candidates.reduce((sum, item) => sum + item.weight, 0);
    let cursor = roll * total;
    for (const item of candidates) {
        cursor -= item.weight;
        if (cursor <= 0) return item.label;
    }
    return candidates[candidates.length - 1].label;
}

/**
 * Calendar Blue Moon detection: the current day must be the second (or later)
 * mathematically detected full-moon peak in the same active calendar month.
 * No RNG is involved.
 */
function isCalendarBlueMoon(angle, cycleDays, options = {}) {
    if (!isMoonAlignmentPeak(angle, 180, cycleDays)) return false;

    const currentDate = options.calendarDate;
    const baseDate = options.baseCalendarDate;
    const calendarConfig = options.calendarConfig;
    if (!currentDate || !baseDate || !calendarConfig) return false;

    const monthStart = { year: currentDate.year, month: currentDate.month, day: 1 };
    const firstOffset = daysBetweenCalendarDates(baseDate, monthStart, calendarConfig);
    const currentOffset = Number.isInteger(options.dayOffset)
        ? options.dayOffset
        : daysBetweenCalendarDates(baseDate, currentDate, calendarConfig);
    if (!Number.isInteger(firstOffset) || !Number.isInteger(currentOffset) || firstOffset > currentOffset) {
        return false;
    }

    const anchorAngle = Number.isFinite(Number(options.anchorAngle))
        ? Number(options.anchorAngle)
        : angle - currentOffset * (360 / cycleDays);
    const degPerDay = 360 / cycleDays;
    let fullMoonPeaks = 0;

    for (let offset = firstOffset; offset <= currentOffset; offset++) {
        const testAngle = anchorAngle + offset * degPerDay;
        if (isMoonAlignmentPeak(testAngle, 180, cycleDays)) fullMoonPeaks++;
    }

    return fullMoonPeaks >= 2;
}

function isDateWithinOverride(calendarDate, override, calendarConfig) {
    if (!calendarDate || !override?.startDate || !override?.endDate || !calendarConfig) return false;
    const fromStart = daysBetweenCalendarDates(override.startDate, calendarDate, calendarConfig);
    const fullSpan = daysBetweenCalendarDates(override.startDate, override.endDate, calendarConfig);
    return Number.isInteger(fromStart) && Number.isInteger(fullSpan) && fullSpan >= 0 && fromStart >= 0 && fromStart <= fullSpan;
}

function applyManualMoonOverrides(phenomena, options = {}) {
    const overrides = Array.isArray(options.manualOverrides) ? options.manualOverrides : [];
    const details = {};
    const labels = [];
    for (const override of overrides) {
        if (!override || override.enabled === false) continue;
        if (override.moonId && override.moonId !== 'all' && override.moonId !== (options.moonId || 'primary')) continue;
        if (!isDateWithinOverride(options.calendarDate, override, options.calendarConfig)) continue;
        const label = getOverrideDisplayLabel(override);
        if (!label) continue;
        if (!phenomena.includes(label)) phenomena.push(label);
        if (!labels.includes(label)) labels.push(label);
        if (override.description) details[label] = override.description;
    }
    return { details, labels };
}

/**
 * Detect rare visible moon phenomena for a given day.
 *
 * Rules:
 * - Orbital phenomena and eclipses roll only on the single day closest to the
 *   exact new/full alignment.
 * - Blue Moon is calendar-detected, never randomly assigned.
 * - Eclipse type is chosen by a deterministic sub-roll.
 * - Blood Moon appears only with a total lunar eclipse.
 * - At most one weather-optics phenomenon is selected per day.
 * - All rolls are deterministic for the moon/date so regeneration is stable.
 *
 * @param {number} angle - Lunar angle in degrees (may be unwrapped)
 * @param {number} dayIndex - Relative day offset
 * @param {number} cycleDays - Length of this moon's cycle in days
 * @param {object} [options]
 * @returns {string[]}
 */
export function getMoonPhenomena(angle, dayIndex, cycleDays, options = {}) {
    if (options.enableMoonPhenomena === false || getMoonConfig(options.chatId || getChatId()).enableMoonPhenomena === false) return [];

    const normalized = ((angle % 360) + 360) % 360;
    const phenomena = [];
    const isFullPeak = isMoonAlignmentPeak(angle, 180, cycleDays);
    const isNewPeak = isMoonAlignmentPeak(angle, 0, cycleDays);
    const isWaxingCrescent = normalized >= 22.5 && normalized < 67.5;
    const isWaningCrescent = normalized >= 292.5 && normalized < 337.5;
    const isCrescent = isWaxingCrescent || isWaningCrescent;
    const isBrightMoon = normalized >= 112.5 && normalized <= 247.5;
    const isVisibleMoon = normalized >= 22.5 && normalized < 337.5;

    // ── Calendar and orbital full-moon phenomena ──────────────────
    if (isFullPeak) {
        if (isCalendarBlueMoon(angle, cycleDays, options)) {
            phenomena.push('🔵 Blue Moon');
        }

        // Mutually exclusive simulated perigee/apogee appearance.
        const distanceRoll = moonPhenomenonRoll(angle, dayIndex, cycleDays, 'distance-class', options);
        if (distanceRoll < 0.08) {
            phenomena.push('🌕 Super Moon');
        } else if (distanceRoll < 0.14) {
            phenomena.push('🌕 Micro Moon');
        }
    }

    // ── Solar eclipse + subtype (single New Moon peak only) ───────
    if (isNewPeak && moonPhenomenonRoll(angle, dayIndex, cycleDays, 'solar-eclipse-trigger', options) < 0.018) {
        const subtype = moonPhenomenonRoll(angle, dayIndex, cycleDays, 'solar-eclipse-subtype', options);
        if (subtype < 0.35) {
            phenomena.push('☀️ Partial Solar Eclipse');
        } else if (subtype < 0.68) {
            phenomena.push('☀️ Annular Solar Eclipse');
        } else if (subtype < 0.95) {
            phenomena.push('☀️ Total Solar Eclipse');
        } else {
            phenomena.push('☀️ Hybrid Solar Eclipse');
        }
    }

    // ── Lunar eclipse + subtype (single Full Moon peak only) ──────
    if (isFullPeak && moonPhenomenonRoll(angle, dayIndex, cycleDays, 'lunar-eclipse-trigger', options) < 0.018) {
        const subtype = moonPhenomenonRoll(angle, dayIndex, cycleDays, 'lunar-eclipse-subtype', options);
        if (subtype < 0.45) {
            phenomena.push('🌑 Penumbral Lunar Eclipse');
        } else if (subtype < 0.80) {
            phenomena.push('🌑 Partial Lunar Eclipse');
        } else {
            phenomena.push('🌑 Total Lunar Eclipse');
            phenomena.push('🌕 Blood Moon');
        }
    }

    const weather = String(options.weatherToday || '').toLowerCase();
    const weatherKnown = Boolean(weather.trim()) && !hasAnyKeyword(weather, ['unknown', 'unavailable', 'not set', 'indeterminate']);
    const obscuredWeather = hasAnyKeyword(weather, ['overcast', 'heavy rain', 'torrential rain', 'downpour', 'thunderstorm', 'heavy snow', 'blizzard', 'whiteout', 'dense fog']);
    const visibleWeather = weatherKnown && !obscuredWeather;
    const wetWeather = hasAnyKeyword(weather, ['rain', 'shower', 'drizzle', 'mist', 'spray', 'waterfall', 'humid', 'wet']);
    const thinCloudWeather = hasAnyKeyword(weather, ['thin cloud', 'high cloud', 'cirrus', 'wispy', 'partly cloudy', 'fair clouds', 'haze', 'mist', 'humid']);
    const iceCrystalWeather = hasAnyKeyword(weather, ['cirrus', 'ice crystal', 'frost', 'freezing', 'cold', 'crisp', 'snow', 'wintry']);
    const horizonTintWeather = hasAnyKeyword(weather, ['haze', 'smoke', 'dust', 'mist', 'humid', 'pollution', 'smog', 'fog']);

    // ── Earthshine: crescent moon, clear enough to see the dark face ─
    if (isCrescent && visibleWeather
        && moonPhenomenonRoll(angle, dayIndex, cycleDays, 'earthshine', options) < 0.025) {
        phenomena.push('🌘 Earthshine');
    }

    // ── One atmospheric-optics phenomenon at most per day ─────────
    const opticalCandidates = [];
    if (isBrightMoon && wetWeather) {
        opticalCandidates.push({ label: '🌌 Moonbow', weight: 10 });
    }
    if (isBrightMoon && thinCloudWeather) {
        opticalCandidates.push({ label: '🌈 Lunar Corona', weight: 24 });
    }
    if (isBrightMoon && thinCloudWeather) {
        opticalCandidates.push({ label: '🌙 Lunar Halo', weight: 26 });
    }
    if (isBrightMoon && thinCloudWeather && iceCrystalWeather) {
        opticalCandidates.push({ label: '✨ Moondogs', weight: 8 });
    }
    if (isBrightMoon && iceCrystalWeather) {
        opticalCandidates.push({ label: '🕯️ Moon Pillar', weight: 7 });
    }
    if (isBrightMoon && horizonTintWeather) {
        opticalCandidates.push({ label: '🟠 Amber Moonrise', weight: 15 });
    }

    if (visibleWeather && opticalCandidates.length > 0
        && moonPhenomenonRoll(angle, dayIndex, cycleDays, 'optical-trigger', options) < 0.025) {
        const label = weightedMoonChoice(
            opticalCandidates,
            moonPhenomenonRoll(angle, dayIndex, cycleDays, 'optical-subtype', options)
        );
        if (label) phenomena.push(label);
    }

    // Moon illusion is common in reality but intentionally rare as a forecast
    // tag so it remains notable rather than appearing every bright-moon week.
    if (isBrightMoon && visibleWeather
        && moonPhenomenonRoll(angle, dayIndex, cycleDays, 'moon-illusion', options) < 0.010) {
        phenomena.push('🌕 Moon Illusion');
    }

    // Occultations are positional events rather than weather effects.
    if (isVisibleMoon
        && moonPhenomenonRoll(angle, dayIndex, cycleDays, 'lunar-occultation', options) < 0.003) {
        phenomena.push('✨ Lunar Occultation');
    }

    return normalizeMoonPhenomena(phenomena);
}

/**
 * Manually set the moon phase anchor to a specific phase name.
 * This lets the user pin the moon to e.g. "Full Moon" regardless of date.
 * The lunarAngle is set to the center angle of the chosen phase,
 * then moon phases are regenerated from that anchor.
 *
 * @param {string} chatId
 * @param {string} phaseName - One of the 8 standard phases
 * @returns {boolean} True on success
 */
export async function setMoonPhaseAnchor(chatId, phaseName) {
    if (!chatId || !phaseName) return false;

    const angle = getPhaseAngle(phaseName);
    const primary=enabledMoonSlots(getMoonConfig(chatId)).primary;
    if (!primary) {
        nwstToast('The primary moon is disabled. Enable it to set its phase.', 'warning');
        return false;
    }
    await setLunarAngle(chatId, angle);

    // Compute phenomena in context of the active calendar and forecast.
    const cycleDays = getMoonConfig(chatId).moonCycleDays || 29.53058867;
    const phenOptions = buildMoonPhenomenaOptions(chatId, null, { cycleDays });
    if (primary) await replaceMoonPhases(chatId, generateMoonPhases(angle, 7, 0, phenOptions));
    // Recompute extra moons' strips from their stored angles (no advance)
    await refreshExtraMoons(chatId, 0, phenOptions);

    return true;
}

/**
 * Regenerate moon phases from the current date display text.
 * This computes the lunar angle by parsing the date string semantically,
 * then generates a fresh 7-day phase sequence from that position.
 *
 * This is the "Regen from current date" fix — instead of defaulting
 * to New Moon (angle=0), it reads the date display and computes a
 * meaningful starting position.
 *
 * @param {string} chatId
 * @returns {boolean} True on success
 */
/**
 * Regenerate moon phases from a date text input.
 * If dateText is provided, parses that text. Otherwise falls back to currentDay.dateDisplay.
 * This lets the user type any date/phase text in the regen popup instead of relying
 * on the existing date display (which may contain ambiguous era names).
 *
 * @param {string} chatId
 * @param {string} [dateText] - Optional custom date text. If omitted, reads from currentDay.dateDisplay.
 * @returns {boolean} True on success
 */
export async function regenerateMoonPhasesFromDate(chatId, dateText) {
    if (!chatId) return false;

    // Use provided text, or fall back to the stored date display
    const text = dateText || getCurrentDay(chatId)?.dateDisplay || '';

    if (!text) {
        nwstToast('No date text provided. Using stored angle.', 'warning');
        return await regenerateMoonPhasesOnly();
    }

    // Compute angle from date text
    const angle = computeLunarAngleFromDate(text);
    const primary=enabledMoonSlots(getMoonConfig(chatId)).primary;
    if (primary) await setLunarAngle(chatId, angle);

    // Generate new phases from this position using calendar-aware phenomena.
    const cycleDays = getMoonConfig(chatId).moonCycleDays || 29.53058867;
    const phenOptions = buildMoonPhenomenaOptions(chatId, null, { cycleDays });
    if (primary) await replaceMoonPhases(chatId, generateMoonPhases(angle, 7, 0, phenOptions));
    // Recompute extra moons' strips from their stored angles (no advance)
    await refreshExtraMoons(chatId, 0, phenOptions);

    const phaseName = getMoonPhaseForAngle(angle).phaseName;
    if (primary) nwstToast(`Moon phases regenerated from "${text}". Anchored as "${phaseName}" (${angle.toFixed(1)}°).`, 'success');
    else nwstToast('Enabled extra moon phases refreshed; primary moon remains disabled.', 'info');

    return true;
}

/**
 * Get the available moon phase names (from the MOON_PHASES array).
 * Useful for building phase picker dropdowns in the UI.
 * @returns {string[]}
 */
export function getMoonPhaseNames() {
    return MOON_PHASES.map(p => p.name);
}


// ── Internal prompts (NOT user-editable) ──────────────────────────────────

const DAY_ADVANCEMENT_SYSTEM_PROMPT = `You are a day advancement assistant for a narrative roleplay. Your job is to advance the in-game date by ONE day and generate an updated 7-day weather forecast.

You will receive:
- The current date display and sub-date
- The setting context (world climate/geography description)
- The current 7-day forecast

Respond with a JSON object containing:
{
  "dateDisplay": "the new date display string (advance by one day)",
  "dateSub": "era/year only, unchanged unless a year boundary is crossed. Never include a city, country, region, or setting label.",
  "season": "the current season (update if the day advancement crosses a seasonal boundary)",
  "forecast": [
    {
      "label": "Today",
      "icon": "emoji for weather",
      "description": "short weather description",
      "highF": number,
      "lowF": number,
      "highC": number,
      "lowC": number,
      "precipChance": number (0-100)
    },
    ... 7 entries total, shifted forward by one day
  ]
}

IMPORTANT: Write the date display and weather with atmospheric, narrative-appropriate detail. The forecast must be grounded in the setting context provided.

NOTE: Moon phases are calculated automatically by the system. Do NOT include moonPhases in the response.`;

/**
 * Deterministic-date variant: used when a Starting Date anchor exists. The
 * system computes the new date itself — the LLM only supplies the era label
 * (cultural knowledge like "Meiji 12" that pure math can't know) plus the
 * forecast. It never writes the date, so it can never mangle it.
 */
const DAY_ADVANCEMENT_DETERMINISTIC_SYSTEM_PROMPT = `You are a day advancement assistant for a narrative roleplay. The system has ALREADY computed the new date deterministically. Your job is ONLY to provide the era label and an updated 7-day weather forecast.

You will receive:
- The system-computed new date (authoritative — do not alter or restate it differently)
- The previous era/sub-date line
- The setting context (world climate/geography description)
- The current 7-day forecast

Respond with a JSON object containing:
{
  "dateSub": "era/calendar context only for the computed date, in whatever era system fits the SETTING — e.g. 'Regnal Year 8', 'Tang Dynasty \u00b7 Kaiyuan 5', 'Reign of Augustus \u00b7 Year 12', 'Victorian Era', 'Umayyad Caliphate \u00b7 97 AH', '1st Century BC'. Keep the previous era label unless the computed date crosses an era boundary. Never include a city, country, region, or setting label such as 'Present-day capital city'. Use an empty string if no era system applies to this setting.",
  "season": "the current season for the computed date",
  "forecast": [
    {
      "label": "Today",
      "icon": "emoji for weather",
      "description": "short weather description",
      "highF": number,
      "lowF": number,
      "highC": number,
      "lowC": number,
      "precipChance": number (0-100)
    },
    ... 7 entries total, shifted forward by one day
  ]
}

IMPORTANT: Do NOT include a dateDisplay field — the date is system-computed. Write the weather with atmospheric, narrative-appropriate detail grounded in the setting context.

NOTE: Moon phases are calculated automatically by the system. Do NOT include moonPhases in the response.`;

/**
 * System prompt for forecast AND moon phases regeneration (no day advancement).
 * Used by the Forecast Regen button's "Both" option and to seed initial forecast after batch scan.
 */
const FORECAST_REGEN_SYSTEM_PROMPT = `You are a weather forecasting assistant for a narrative roleplay. Your job is to regenerate the 7-day weather forecast for the current in-game date.

You will receive:
- The current date display, sub-date, and season
- The setting context (world climate/geography description)
- The current 7-day forecast (may be empty if none exists yet)

Respond with a JSON object containing:
{
  "forecast": [
    {
      "label": "Today",
      "icon": "emoji for weather",
      "description": "short weather description",
      "highF": number,
      "lowF": number,
      "highC": number,
      "lowC": number,
      "precipChance": number (0-100)
    },
    ... 7 entries total
  ]
}

IMPORTANT: Do NOT change the date. Regenerate only the forecast. Write the forecast with atmospheric, narrative-appropriate detail grounded in the setting context.

NOTE: Moon phases are calculated automatically by the system. Do NOT include moonPhases in the response.`;

/**
 * System prompt for weather-ONLY regeneration.
 */
const FORECAST_ONLY_SYSTEM_PROMPT = `You are a weather forecasting assistant for a narrative roleplay. Your job is to regenerate ONLY the 7-day weather forecast for the current in-game date.

You will receive:
- The current date display, sub-date, and season
- The setting context (world climate/geography description)
- The current 7-day forecast (may be empty if none exists yet)

Respond with a JSON object containing:
{
  "forecast": [
    {
      "label": "Today",
      "icon": "emoji for weather",
      "description": "short weather description",
      "highF": number,
      "lowF": number,
      "highC": number,
      "lowC": number,
      "precipChance": number (0-100)
    },
    ... 7 entries total
  ]
}

IMPORTANT: Do NOT change the date. Regenerate ONLY the weather forecast. Write with atmospheric, narrative-appropriate detail grounded in the setting context.`;

// ── Forecast/Moon Regeneration (no day advancement) ────────────────────────

/**
 * Regenerate forecast and/or moon phases WITHOUT advancing the day.
 * Moon phases are calculated programmatically using real lunar cycle math
 * (~12.19° per day through the 8-phase cycle) — the LLM is only used for
 * creative weather text.
 *
 * @param {'all'|'forecast'|'moonPhases'} mode - What to regenerate
 * @returns {Promise<boolean>} True on success
 */
function currentForecastWeekday(day, config) {
    const fromDisplay=weekdayIndexFromDisplay(day?.dateDisplay||'',config);
    if (Number.isInteger(fromDisplay)) return fromDisplay;
    const parsed=parseCurrentCalendarDate(day?.dateDisplay||'',day?.dateSub||'',config,getSetting('dateFormatDMY')===true);
    if(!parsed) return null;
    if (!config.enabled || config.calendarSystem==='gregorian') return gregorianWeekdayIndex(parsed.year,parsed.month,parsed.day);
    return weekdayIndexForDayCount(dayOfYearFor(parsed,config),config);
}

function isCompleteInitializationForecast(entries) {
    const numeric=value=>(typeof value==='number'||(typeof value==='string'&&value.trim()!==''))&&Number.isFinite(Number(value));
    return Array.isArray(entries)&&entries.length===7&&entries.every(entry=>entry&&
        typeof entry.description==='string'&&entry.description.trim()&&typeof entry.icon==='string'&&entry.icon.trim()&&
        ['highF','lowF','highC','lowC','precipChance'].every(key=>numeric(entry[key]))&&
        Number(entry.precipChance)>=0&&Number(entry.precipChance)<=100&&Number(entry.highF)>=Number(entry.lowF)&&Number(entry.highC)>=Number(entry.lowC));
}

export async function regenerateForecast(mode = 'all', options = {}) {
    const chatId = getChatId();
    if (!chatId) {
        nwstToast('No active chat detected.', 'error');
        return false;
    }

    const scope = captureChatScope(), epoch = getStoryOperationEpoch(chatId);
    const initializing = options.initialization === true;
    const report = initializing ? options.report : null;
    if (report) { report.forecast = 'deferred'; report.moons = 'deferred'; }
    const base = () => { const {lunarAngle,moonForecastStale,...day}=getCurrentDay(chatId)||{}; return JSON.stringify([getSetting('dateFormatDMY')===true,day,getSettingContext(chatId),getCalendarConfig(chatId),getSeasonConfig(chatId),getMoonConfig(chatId),getMoonPhenomenonOverrides(chatId)]); };
    const baseline = initializing ? base() : null;
    const valid = () => !initializing || (isChatScopeActive(scope) && getStoryOperationEpoch(chatId)===epoch && options.validateContext?.()===true && base()===baseline);
    if (!valid()) return false;
    showLoading(true);

    try {
        const currentDay = getCurrentDay(chatId);
        const settingContext = getSettingContext(chatId);
        const currentForecast = getForecast(chatId);
        const currentMoonPhases = getMoonPhases(chatId);

        // ── Moon phases are ALWAYS calculated programmatically ──────────
        const moonRequested = mode === 'moonPhases' || mode === 'all';
        const {primary,extras:enabledExtras} = enabledMoonSlots(getMoonConfig(chatId));
        let moonOk=true;
        if (moonRequested && primary) {
            let anchorAngle;
            let exactHistorical=false;
            const keepPrimary=initializing && options.fillOnly && currentMoonPhases?.length===7;
            const keepAnchor = options.preserveAnchor === true && currentMoonPhases?.length > 0 && Number.isFinite(currentDay?.lunarAngle);

            // PRIORITY 1: Compute angle from the date display text (semantic parsing)
            // This is the "Regen from date" fix — reads "Seventh Day of the Waxing Moon"
            // or "11/7/1125" and computes a meaningful angle instead of defaulting to 0 (New Moon).
            if (keepAnchor) {
                anchorAngle = getLunarAngle(chatId);
            } else if (currentDay?.dateDisplay) {
                anchorAngle = computeLunarAngleFromDate(currentDay.dateDisplay,currentDay.dateSub,chatId);
            }

            // PRIORITY 2: If date parsing returned 0 (no phase clues found),
            // fall back to the stored lunar angle
            if(initializing && options.fillOnly && getLunarAngle(chatId)!==0){anchorAngle=getLunarAngle(chatId);exactHistorical=false;}
            if (!keepAnchor && !exactHistorical && (anchorAngle === 0 || anchorAngle === undefined)) {
                anchorAngle = getLunarAngle(chatId);
            }

            // PRIORITY 3: If stored angle is 0, try migrating from existing phase names
            if (!keepAnchor && !exactHistorical && anchorAngle === 0 && currentMoonPhases && currentMoonPhases.length > 0) {
                const computedAngle = getPhaseAngle(currentMoonPhases[0].phaseName);
                if (computedAngle !== 0) {
                    anchorAngle = computedAngle;
                }
            }

            // Normalize and store the computed angle
            anchorAngle = ((anchorAngle % 360) + 360) % 360;
            if (!valid()) return false;
            if (!keepPrimary) await setLunarAngle(chatId, anchorAngle, initializing ? valid : null);

            const cycleDays = getMoonConfig(chatId).moonCycleDays || 29.53058867;
            const phenOptions = buildMoonPhenomenaOptions(chatId, currentDay, { cycleDays });
            const newMoonPhases = generateMoonPhases(anchorAngle, 7, 0, phenOptions);
            if (!valid()) return false;
            if (!keepPrimary) await replaceMoonPhases(chatId, newMoonPhases, initializing ? valid : null);
        }
        if (moonRequested) {
            // Extra moon ownership is independent of the primary enabled flag.
            if (!valid()) return false;
            const extras=await refreshExtraMoons(chatId, 0, buildMoonPhenomenaOptions(chatId,currentDay), {validate:initializing?valid:null,fillOnly:initializing&&options.fillOnly});
            if(extras===false)moonOk=false;
        }

        if (report) report.moons = !moonRequested ? 'not requested' : !moonOk ? 'deferred' : !primary && !enabledExtras.length ? 'disabled' : 'enabled phases ready';

        // ── Weather forecast is LLM-generated ──────────────────────────
        const forecastRequested=(mode === 'forecast' || mode === 'all') && !(initializing && options.fillOnly && isCompleteInitializationForecast(currentForecast));
        if (!forecastRequested && initializing && options.dateResolved && mode==='all' && isCompleteInitializationForecast(currentForecast)) {
            const cfg=getCalendarConfig(chatId);
            const weekday=currentForecastWeekday(currentDay,cfg);
            if (Number.isInteger(weekday)) {
                if (!valid()) return false;
                await replaceForecast(chatId,applyForecastLabelsFromWeekday(currentForecast,weekday,cfg),valid,{lunarAuthority:false});
            }
        }
        if (forecastRequested) {
            if (!valid()) return false;
            const profile = resolveProfile('dayAdvancementLLM');
            if (!profile) {
                throw new Error('No Day Advancement LLM connection profile configured. Set one in Settings.');
            }

            const systemPrompt = (mode === 'forecast')
                ? FORECAST_ONLY_SYSTEM_PROMPT
                : FORECAST_REGEN_SYSTEM_PROMPT;
            // Pass computed season so the LLM knows what season the system has determined
            const computedSeason = getComputedSeason(chatId);
            const weatherProfileContext = getWeatherProfileForecastContext(chatId);
            const weatherConstraint = getSevereWeatherConstraint(chatId, currentDay?.elapsedStoryDays || 0);
            const userPrompt = buildForecastOnlyPrompt(currentDay, settingContext, currentForecast, computedSeason, weatherConstraint, weatherProfileContext);

            // Cover every captured forecast input, including the world setting and
            // calendar/computed season used by both the rendered prompt and labels.
            // Never publish an answer generated for an older setting context.
            const advisoryEnabled=naturalHazardForecastAuthority(getWeatherProfilesState(chatId));
            const scanInputs=()=>JSON.stringify([naturalHazardForecastAuthority(getWeatherProfilesState(chatId)),getCurrentDay(chatId),getForecast(chatId),getSettingContext(chatId),getCalendarConfig(chatId),getSetting('dateFormatDMY')===true,getComputedSeason(chatId),getWeatherProfileForecastContext(chatId),getSevereWeatherConstraint(chatId,currentDay?.elapsedStoryDays||0)]);
            const scanBaseline=scanInputs();
            const forecastValid=()=>valid()&&isChatScopeActive(scope)&&getStoryOperationEpoch(chatId)===epoch&&scanInputs()===scanBaseline;
            const response = await callLLM(profile, systemPrompt+(advisoryEnabled?"\n"+ADVISORY_WEATHER_INSTRUCTION:""), userPrompt, forecastValid);
            if (!forecastValid()) return false;
            if (getChatId() !== chatId) {
                dlog('[NWST DayAdvancement] Discarded stale forecast result because the active chat changed.');
                return false;
            }
            if (!response) {
                throw new Error('LLM returned empty response.');
            }

            let forecast = parseForecastOnlyField(response, 'forecast');
            if (!forecast || forecast.length === 0 || (initializing && !isCompleteInitializationForecast(forecast))) {
                throw new Error('Failed to parse weather forecast from LLM response.');
            }
            // If the current LLM-written date exposes one of the configured
            // weekdays, keep regenerated forecast labels on that same custom
            // weekday cycle. This is independent of Starting Date setup.
            const calCfgFc = getCalendarConfig(chatId);
            const currentWeekdayIndex = currentForecastWeekday(currentDay, calCfgFc);
            if (Number.isInteger(currentWeekdayIndex)) {
                forecast = applyForecastLabelsFromWeekday(forecast, currentWeekdayIndex, calCfgFc);
            } else if(initializing) forecast=forecast.map((entry,i)=>({...entry,label:i===0?'Today':'Day '+(i+1)}));
            if(initializing) forecast=forecast.map(entry=>({...entry,...Object.fromEntries(['highF','lowF','highC','lowC','precipChance'].map(key=>[key,Number(entry[key])]))}));
            await replaceForecast(chatId, forecast, forecastValid);
            if (report) report.forecast = 'generated';
            // Forecast is now authoritative. Do not re-anchor a user-set moon.
            if (options.reconcileMoons !== false) {
                const lunarValid = () => valid() && isChatScopeActive(scope) && getStoryOperationEpoch(chatId) === epoch;
                if (!await reconcileMoonPhenomena(chatId, lunarValid)) return false;
            }
        }

        if (report && !forecastRequested) report.forecast = mode === 'moonPhases' ? 'not requested' : 'existing forecast retained';
        if (!valid() || !moonOk) return false;
        if(initializing){if(typeof window?.nwstRefreshTabs==='function')window.nwstRefreshTabs('home');return true;}
        // ── Feedback ───────────────────────────────────────────────────
        if (mode === 'forecast') {
            nwstToast('Weather forecast regenerated.', 'success');
            if (typeof window?.nwstRefreshTabs === 'function') window.nwstRefreshTabs('home');
        } else if (mode === 'moonPhases') {
            nwstToast('Moon phases regenerated (calculated from lunar cycle).', 'success');
        } else {
            nwstToast('Forecast regenerated. Moon phases recalculated from lunar cycle.', 'success');
            if (typeof window?.nwstRefreshTabs === 'function') window.nwstRefreshTabs('home');
        }

        return true;

    } catch (err) {
        console.error('[NWST DayAdvancement] Regeneration failed:', err);
        nwstToast(`Regeneration failed: ${err.message}`, 'error');
        return false;
    } finally {
        showLoading(false);
    }
}

/**
 * Regenerate only the weather forecast (preserves existing moon phases).
 * @returns {Promise<boolean>}
 */
export async function regenerateForecastOnly() {
    return regenerateForecast('forecast');
}

/**
 * Regenerate only the moon phases (preserves existing weather forecast).
 * @returns {Promise<boolean>}
 */
export async function regenerateMoonPhasesOnly(options = {}) {
    return regenerateForecast('moonPhases', options);
}

// ── Next Day ──────────────────────────────────────────────────────────────

/**
 * Advance the world by one day.
 * Calls Day Advancement LLM → saves results → triggers Current Day synthesis.
 *
 * @returns {Promise<boolean>} True on success, false on failure
 */
export async function advanceToNextDay() {
    const chatId = getChatId();
    if (!chatId) {
        nwstToast('No active chat detected.', 'error');
        return false;
    }
    if (dayAdvanceInFlight.has(chatId)) {
        nwstToast('A day advancement is already running for this chat.', 'warning');
        return false;
    }
    const storyLock = acquireStoryOperation(chatId, 'Day Advancement');
    if (!storyLock.ok) {
        nwstToast(`${storyLock.active?.kind || 'Another timeline operation'} is already running for this chat.`, 'warning');
        return false;
    }
    const rumorBoundaryScope = captureChatScope();
    const rumorBoundaryEpoch = getStoryOperationEpoch(chatId);
    let rumorBoundaryCommitted = false;
    dayAdvanceInFlight.add(chatId);

    // Show loading indicators
    showLoading(true);
    nwstToast('Generating forecast...', 'info');

    let boundarySnapshotKey = null;
    let mutationStarted = false;
    let weatherCommitted = false;
    let weatherRollback = null;

    try {
        // 0. Timeline-boundary continuity flush. A day must not advance past
        // unscanned narrative and then mechanically classify yesterday's still-
        // pending Events as missed. Flush the ordinary scanner backlog first so
        // completed scenes become resolved and current Notebook bullets retire
        // before the calendar/event horizon moves.
        let boundaryContinuityFresh = true;
        try {
            const { flushPendingNarrativeBeforeTimelineBoundary } = await import('./scanner.js?v=1.4.7');
            const flush = await flushPendingNarrativeBeforeTimelineBoundary();
            boundaryContinuityFresh = flush.ok || flush.remaining === 0;
            if (flush.processed > 0) {
                dlog(`[NWST DayAdvancement] Pre-boundary scanner flush processed ${flush.processed} narrative message(s).`);
            }
            if (!boundaryContinuityFresh) {
                console.warn(`[NWST DayAdvancement] Pre-boundary scanner flush incomplete (${flush.reason || 'unknown'}; ${flush.remaining || 0} message(s) remain). Past-due Events will be preserved rather than auto-missed this advance.`);
            }
        } catch (flushErr) {
            boundaryContinuityFresh = false;
            console.warn('[NWST DayAdvancement] Pre-boundary scanner flush failed; preserving unresolved past-due Events:', flushErr);
        }

        // 1. Resolve the Day Advancement LLM profile
        const profile = resolveProfile('dayAdvancementLLM');
        if (!profile) {
            throw new Error('No Day Advancement LLM connection profile configured. Set one in Settings.');
        }

        // 2. Gather the current pre-advancement data. The rollback snapshot is
        //    intentionally deferred until after the LLM response validates, then
        //    saved immediately before the first mutation.
        const currentDay = getCurrentDay(chatId);
        const settingContext = getSettingContext(chatId);
        const currentForecast = getForecast(chatId);

        // Calendar position is cyclical and comes from the configured calendar.
        // elapsedStoryDays is a separate duration counter and never drives the
        // calendar. When the current LLM-written date can be parsed, advance the
        // actual calendar date directly by one configured day.
        const seasonConfig = getSeasonConfig(chatId);
        const calendarConfig = getCalendarConfig(chatId);
        const eraPin = !calendarConfig.enabled ? getEraPin(chatId) : '';
        const dmy = getSetting('dateFormatDMY') === true;
        const detDate = advanceCurrentCalendarDate(currentDay, 1, calendarConfig, dmy);
        const currentYear = parseCurrentCalendarDate(currentDay.dateDisplay || '', currentDay.dateSub || '', calendarConfig, dmy)?.year
            ?? extractYearFromText(currentDay.dateSub || '')
            ?? extractYearFromText(currentDay.dateDisplay || '')
            ?? 1;
        const nextDayCount = detDate
            ? detDate.dayOfYear
            : wrapDayCount((currentDay.dayCount || 0) + 1, calendarConfig, currentYear);
        const nextComputedSeason = computeSeason(nextDayCount, seasonConfig);
        const newElapsedStoryDays = (Number.isInteger(currentDay.elapsedStoryDays) ? currentDay.elapsedStoryDays : 0) + 1;

        // Severe weather is decided BEFORE the forecast LLM call, but not persisted
        // until the day advancement succeeds. This prevents failed API calls from
        // advancing the weather simulation without advancing the story date.
        const preparedWeather = prepareSevereWeatherAdvance(chatId, {
            targetElapsedDay: newElapsedStoryDays,
            fromElapsedDay: currentDay.elapsedStoryDays, priorDay: currentDay,
            season: nextComputedSeason || currentDay.season || '',
            dayCount: nextDayCount,
        });
        const preparedProfile = preparedWeather?.state?.profiles?.find(p => p.id === preparedWeather.state.activeProfileId) || null;
        const weatherConstraint = preparedWeather?.state?.enabled && preparedWeather?.state?.affectForecast
            ? formatSystemConstraint(preparedWeather.system, newElapsedStoryDays, preparedProfile)
            : '';

        // 3. Build the LLM prompt (moon phases excluded — calculated programmatically)
        const weatherProfileContext = getWeatherProfileForecastContext(chatId);
        const userPrompt = buildDayAdvancementPrompt(currentDay, settingContext, currentForecast, nextComputedSeason, detDate, eraPin, weatherConstraint, weatherProfileContext);

        // 4. Call the Day Advancement LLM
        const systemPrompt = detDate ? DAY_ADVANCEMENT_DETERMINISTIC_SYSTEM_PROMPT : DAY_ADVANCEMENT_SYSTEM_PROMPT;
        const response = await callLLM(profile, systemPrompt+(naturalHazardForecastAuthority(preparedWeather?.state)?"\n"+ADVISORY_WEATHER_INSTRUCTION:""), userPrompt);
        if (!isChatScopeActive(rumorBoundaryScope)) {
            dlog('[NWST DayAdvancement] Discarded stale day-advancement result because the active chat changed.');
            return false;
        }

        // 5. Parse the JSON response
        const result = parseDayAdvancementResponse(response, !!detDate);
        if (!result) {
            throw new Error('Failed to parse Day Advancement LLM response.');
        }

        // Deterministic mode: the code-computed date is authoritative. The LLM
        // contributes only the era label; if it gave none, fall back to the
        // code-computed era line (custom calendar eraName or Gregorian century).
        if (detDate) {
            result.dateDisplay = detDate.dateDisplay;
            // Era precedence: a custom calendar with an Era name is fully
            // player-authored — the code's era line wins and the LLM cannot
            // override it. Real-world calendars take the LLM's cultural label
            // first, falling back to the code-computed century.
            const codeEraWins = calendarConfig.enabled && (calendarConfig.eraName || '').trim();
            const llmEra = (typeof result.dateSub === 'string') ? result.dateSub.trim() : '';
            const legacyEra = computeDeterministicDate(detDate.date, nextDayCount, nextDayCount, calendarConfig).eraSub || '';
            result.dateSub = codeEraWins ? legacyEra : (llmEra || legacyEra);
            // Forecast weekday labels advance on the configured weekday cycle,
            // independent of the annual dayCount reset.
            result.forecast = applyForecastLabelsFromWeekday(result.forecast, detDate.weekdayIndex, calendarConfig);
        }

        // The LLM response is now validated and any deterministic date rewrite
        // is complete. Create the rollback checkpoint at the last possible
        // moment before mutation so failed/abandoned LLM calls cannot pollute
        // Previous Day history with a no-op snapshot.
        const priorDayValid=()=>JSON.stringify(getCurrentDay(chatId))===JSON.stringify(currentDay);
        if(!priorDayValid())throw Error('Current Day changed before weather observation boundary. Retry.');
        preparedWeather.assertCurrent?.();
        boundarySnapshotKey = await saveDayBoundarySnapshot(chatId);
        if(!priorDayValid())throw Error('Current Day changed while saving observation boundary. Retry.');
        preparedWeather.assertCurrent?.();

        // 6. Save the results (date + forecast from LLM)
        //    When the seasonal engine is active (mode 'auto' or 'static'), the
        //    computed season OVERRIDES whatever the LLM wrote for the season field.
        //    The LLM receives the computed season as context and writes evocative
        //    prose *about* that season — the engine is the authority.
        const newDayCount = nextDayCount;
        // seasonConfig was already declared above — reuse it. nextComputedSeason
        // was computed from the cyclical calendar position for this same day.
        const computedSeason = nextComputedSeason;
        const finalSeason = computedSeason !== null ? computedSeason : (result.season || '');

        await updateCurrentDay(chatId, {
            dateDisplay: result.dateDisplay,
            dateSub: result.dateSub,
            season: finalSeason,
            dayCount: newDayCount,
            elapsedStoryDays: newElapsedStoryDays,
            moonForecastStale: true
        },priorDayValid);
        mutationStarted = true;

        await commitPreparedWeather(chatId, preparedWeather);
        weatherCommitted = preparedWeather?.changed === true;
        if (weatherCommitted) weatherRollback = preparedWeather.state;
        if (preparedWeather?.toast) nwstToast(preparedWeather.toast, preparedWeather.system?.source === 'override' ? 'info' : 'warning');

        // ★ PRESERVE EXISTING FORECAST if LLM returned empty/invalid
        if (result.forecast && result.forecast.length > 0) {
            await replaceForecast(chatId, result.forecast);
            const safeToday=getForecast(chatId)?.[0];
            if (preparedWeather?.state?.affectForecast && ['active', 'recovery'].includes(preparedWeather.status) && safeToday?.description) {
                await updateCurrentDay(chatId, { weatherToday: safeToday.description });
            }
        } else {
            console.warn('[NWST DayAdvancement] LLM returned empty/invalid forecast — preserving existing forecast');
            // Keep the UI forecast, but mark it unusable for lunar weather.
            await updateCurrentDay(chatId, { moonForecastStale: true });
        }

        // 7. Calculate moon phases programmatically with stored phenomena
        //    Advance the stored lunar angle by one day's progression,
        //    then generate the new 7-day view from that position.
        //    Date/elapsed keyed orbital rolls stay stable; optical phenomena are
        //    reconciled against the new weather, and manual schedules reapply.
        const primaryEnabled = !!enabledMoonSlots(getMoonConfig(chatId)).primary;
        const currentAngle = getLunarAngle(chatId);
        const newAngle = (currentAngle + getDegreesPerDay(chatId)) % 360;

        const cycleDays = getMoonConfig(chatId).moonCycleDays || 29.53;
        // Recalculate from the accepted forecast. If no new forecast was
        // accepted, the old forecast belongs to a different chronology.
        const updatedDay = getCurrentDay(chatId);
        const effectiveForecast = (result.forecast && result.forecast.length > 0)
            ? getForecast(chatId)
            : [];
        const phenOptions = buildMoonPhenomenaOptions(chatId, updatedDay, {
            cycleDays, forecast: effectiveForecast,
            ...(!(result.forecast && result.forecast.length > 0) ? {weatherToday: ''} : {})
        });
        if (primaryEnabled) {
            await replaceMoonPhases(chatId, generateMoonPhases(newAngle, 7, 0, phenOptions));
            await setLunarAngle(chatId, newAngle);
        }

        // Every additional configured moon advances by one day of its OWN cycle
        await refreshExtraMoons(chatId, 1, phenOptions);

        nwstToast('Forecast updated. Moon phases recalculated from lunar cycle.', 'success');
        if (typeof window?.nwstRefreshTabs === 'function') window.nwstRefreshTabs('home');

        // 8. Trigger Current Day synthesis (via its own Planning LLM profile)
        nwstToast('Updating current day...', 'info');
        try {
            const { synthesizeCurrentDay } = await import('./currentDaySynth.js?v=1.4.7');
            // Do NOT pass profile — let synthesizeCurrentDay() use its own
            // default Planning LLM profile, which has the correct system prompt
            // for the markdown/JSON output format.
            await synthesizeCurrentDay(chatId);
        } catch (synthErr) {
            console.warn('[NWST DayAdvancement] Current Day synthesis failed (non-fatal):', synthErr);
        }

        // 9. Roll event horizon forward (mark missed, adjust tiers)
        //    This runs AFTER snapshot, so the saved snapshot still has 'pending' events.
        await rollEventHorizonForward(chatId, { markMissed: boundaryContinuityFresh });

        // 9.25 Materialize player-defined special days whose occurrence has
        //      come into range (entered the current calendar month, or is
        //      near-term). Structural, zero API calls; per-occurrence dedup
        //      means repeat runs create nothing. New events start in "This
        //      month" and the ladder walks them forward on later advances.
        try {
            const { materializeSpecialDays } = await import('../data/specialDays.js?v=1.4.7');
            const createdSpecial = await materializeSpecialDays(chatId);
            if (createdSpecial > 0) {
                dlog(`[NWST DayAdvancement] Materialized ${createdSpecial} special day event(s).`);
            }
        } catch (sdErr) {
            console.warn('[NWST DayAdvancement] Special day materialization failed (non-fatal):', sdErr);
        }

        // 9.3 Real-world holiday cache. Failed requests remain uncached by
        // design, so the next story-day advancement retries automatically.
        // Near New Year this may fetch both years so the 7-day prompt window
        // can see early-January holidays while the story is still in December.
        try {
            const holidayResult = await ensureNagerHolidayCacheForCurrentWindow(chatId);
            if (!holidayResult.ok && holidayResult.failedYears?.length) {
                nwstToast(`Nager.Date holiday fetch failed for ${holidayResult.failedYears.join(', ')}. NWST will retry on the next story-day advance. Check F12 for details.`, 'error');
            } else if (holidayResult.fetchedYears?.length) {
                dlog(`[NWST Nager.Date] Cached holiday data for ${holidayResult.fetchedYears.join(', ')}.`);
            }
        } catch (holidayErr) {
            console.error('[NWST Nager.Date] Holiday refresh failed:', holidayErr);
            nwstToast('Nager.Date holiday fetch failed. NWST will retry on the next story-day advance. Check F12 for details.', 'error');
        }

        // 9.5 Event validity review — the Planning LLM checks whether the story
        //     has made any surviving event's premise impossible or moot (e.g. a
        //     catalyst character permanently removed). Findings only FLAG events
        //     for the player's Keep / Mark-resolved / Mark-missed decision in the Events tab —
        //     nothing is removed automatically. Skips itself when there are no
        //     active events or the setting is off.
        await runEventValidityReview(chatId);

        // 10. Event Horizon Compaction — elapsed-duration-tracked events that were
        //     resolved/missed more than `eventCompactionThreshold` story days
        //     ago get compacted into the Notebook's `doNotForget` section as
        //     concise summaries, then removed from the active events array.
        //     This keeps the events list lean without losing narrative context.
        const compactionThreshold = getSetting('eventCompactionThreshold') ?? 0;
        const compactResult = await compactEventHorizon(chatId, compactionThreshold);
        if (compactResult.compacted > 0) {
            dlog(`[NWST DayAdvancement] Compacted ${compactResult.compacted} stale events.`);
        }

        // 10.5 Hidden Intentions reconciliation — run after the objective world
        //      state and event lifecycle are committed, but before event top-up
        //      consults private NPC agency for new candidate developments.
        try {
            const { runHiddenIntentionsDayAdvance } = await import('./hiddenIntentions.js?v=1.4.7');
            await runHiddenIntentionsDayAdvance(chatId);
        } catch (intentErr) {
            console.warn('[NWST DayAdvancement] Hidden Intentions reconciliation failed (non-fatal):', intentErr);
        }

        // The full foreground advancement reached commit. Convert the pending
        // rollback checkpoint into an ordinary Previous Day snapshot. If this
        // write fails (including because the chat changed), the snapshot stays
        // pending and will auto-recover when its source chat is opened again.
        await commitDayAdvanceSnapshot(chatId, boundarySnapshotKey);

        // 11. World event top-up — if the active world event pool is thin after
        //     rolling forward, generate a small supplementary batch silently.
        //     This keeps world events populated without requiring manual regen.
        //     Fires asynchronously so it doesn't block the day advance completion.
        topUpWorldEvents(chatId).catch(e =>
            console.warn('[NWST DayAdvancement] World event top-up failed (non-fatal):', e)
        );

        nwstToast('Day advanced successfully.', 'success');
        if (typeof window?.nwstRefreshTabs === 'function') window.nwstRefreshTabs('home', 'events');
        rumorBoundaryCommitted = true;
        return true;

    } catch (err) {
        console.error('[NWST DayAdvancement] Failed:', err);

        // Ambiguous native ART boundary/marker writes must reconcile on reopen.
        if(err?.code==='NWST_PERSISTENCE_UNCERTAIN'){nwstToast('Day advancement save is uncertain. Reopen the chat before retrying.','error');return false;}
        let rolledBack = false;
        if (mutationStarted && boundarySnapshotKey && isChatScopeActive(rumorBoundaryScope)) {
            try {
                rolledBack = await restorePreviousDay(boundarySnapshotKey, { silent: true, allowDuringForeground: true, skipWeatherRestore: !weatherCommitted, preserveWeatherSelection: true, weatherRollback });
                if (rolledBack) await deleteSnapshot(chatId, boundarySnapshotKey);
            } catch (rollbackErr) {
                console.error('[NWST DayAdvancement] Rollback after failed advance also failed:', rollbackErr);
            }
        } else if (boundarySnapshotKey && isChatScopeActive(rumorBoundaryScope)) {
            // Snapshot creation succeeded but no mutation began. Remove the
            // unused checkpoint so Previous Day remains semantically truthful.
            try { await deleteSnapshot(chatId, boundarySnapshotKey); } catch (_) { /* non-fatal cleanup */ }
        }

        nwstToast(rolledBack
            ? `Day advancement failed: ${err.message}. Pre-advance state restored.`
            : `Day advancement failed: ${err.message}`, 'error');
        return false;
    } finally {
        dayAdvanceInFlight.delete(chatId);
        releaseStoryOperation(chatId, 'Day Advancement');
        // Maintenance is non-fatal and never delays the completed boundary.
        if (rumorBoundaryCommitted && rumorBoundaryScope) {
            void Promise.resolve().then(() => {
                if (getSetting('enabled') && !getSetting('scanPaused'))
                    return import('./rumorMaintenance.js?v=1.4.7').then(({runRumorMaintenance}) =>
                        runRumorMaintenance(chatId, {scope:rumorBoundaryScope, expectedEpoch:rumorBoundaryEpoch}));
            }).catch(() => undefined);
        }
        showLoading(false);
    }
}

/**
 * Recover a day advancement that began mutating but never reached its commit
 * marker (for example, a chat switch or page reload during the foreground
 * operation). Recovery only runs while the source chat is active, so it never
 * bypasses SillyTavern's active-chat metadata safety boundary.
 */
export async function recoverInterruptedDayAdvancement(chatId = getChatId()) {
    if (!chatId || getChatId() !== chatId || dayAdvanceInFlight.has(chatId)) return false;
    const snapshots = snapshotWorld.getSnapshotHeaders?snapshotWorld.getSnapshotHeaders(chatId,['pendingDayAdvance','savedAt']):getSnapshots(chatId);
    const pending = Object.entries(snapshots || {})
        .filter(([key, value]) => key.startsWith('day_') && value?.pendingDayAdvance === true)
        .sort((a, b) => Number(b[1]?.savedAt || 0) - Number(a[1]?.savedAt || 0));
    if (pending.length === 0) return false;

    const [snapshotKey] = pending[0];
    console.warn(`[NWST DayAdvancement] Recovering interrupted day advancement from ${snapshotKey}.`);
    const restored = await restorePreviousDay(snapshotKey, { silent: true });
    if (!restored) return false;
    await deleteSnapshot(chatId, snapshotKey);
    nwstToast('Recovered the pre-advance state from an interrupted day advancement.', 'warning');
    return true;
}

// ── Previous Day ──────────────────────────────────────────────────────────

/**
 * Restore the previous day's state from the most recent snapshot.
 * NO API calls are made — this is a pure data restoration.
 *
 * @returns {Promise<boolean>} True on success
 */
/**
 * Restore state from a day-boundary snapshot.
 * If no snapshotKey is provided, restores the most recent snapshot.
 * @param {string} [snapshotKey] - Optional specific snapshot key to restore from
 * @returns {Promise<boolean>}
 */
export async function restorePreviousDay(snapshotKey, options = {}) {
    const chatId = getChatId();
    if (!chatId) {
        nwstToast('No active chat detected.', 'error');
        return false;
    }
    const activeStoryOperation = getActiveStoryOperation(chatId);
    if (activeStoryOperation && !options.allowDuringForeground) {
        nwstToast(`${activeStoryOperation.kind} is already running for this chat.`, 'warning');
        return false;
    }

    let snapshot;
    if (snapshotKey) {
        snapshot = snapshotWorld.getSnapshotByKey?snapshotWorld.getSnapshotByKey(chatId,snapshotKey):getSnapshots(chatId)[snapshotKey];
        if(snapshot?.initializationLandmark||String(snapshotKey).startsWith('batch_scan')||String(snapshotKey).startsWith('initial_scan')){
            nwstToast('Initialization landmarks are not previous-day snapshots.','warning');return false;
        }
        if (!snapshot) {
            nwstToast(`Snapshot "${snapshotKey}" not found.`, 'error');
            return false;
        }
    } else {
        snapshot = getLatestSnapshot(chatId);
        if (!snapshot) {
            nwstToast('No previous day snapshot found. Nothing to restore.', 'warning');
            return false;
        }
    }

    const rewindScope = captureChatScope();
    if (!rewindScope || rewindScope.chatId !== String(chatId)) return false;
    const rewindLock = !activeStoryOperation;
    if (rewindLock && !acquireStoryOperation(chatId, 'Previous Day').ok) return false;
    try {
        // Restore world state
        if (snapshot.worldStateSnapshot) {
            const wsModule = await import('../data/worldState.js?v=1.4.7');
            await wsModule.saveWorldState(chatId, snapshot.worldStateSnapshot,()=>isChatScopeActive(rewindScope),{state:snapshot.characterLibraryStateSnapshot,ambientRiskState:snapshot.ambientRiskStateSnapshot});
        } else {
            const {restoreStoredCharacterTimeline}=await import('../data/characterLibraryStorage.js?v=1.4.7');
            await restoreStoredCharacterTimeline(chatId,snapshot.characterLibraryStateSnapshot,undefined,()=>isChatScopeActive(rewindScope),snapshot.ambientRiskStateSnapshot);
        }

        // Restore events
        if (snapshot.eventsSnapshot) {
            await saveAllEvents(chatId, snapshot.eventsSnapshot);
        }

        // Restore notebook
        if (snapshot.notebookSnapshot) {
            const nbModule = await import('../data/notebook.js?v=1.4.7');
            await nbModule.saveNotebook(chatId, snapshot.notebookSnapshot);
        }

        // Hidden Intentions themselves live inside the Notebook snapshot. Reset
        // cadence/runtime bookkeeping from the abandoned future timeline and
        // mark the restored world for a fresh, dirty-gated reconciliation.
        try {
            const { resetHiddenIntentionsState, saveHiddenIntentionsState } = await import('../data/hiddenIntentions.js?v=1.4.7');
            await resetHiddenIntentionsState(chatId);
            await saveHiddenIntentionsState(chatId, {
                worldDirty: true,
                reasons: ['Story timeline restored from a Previous Day snapshot.'],
                lastScanTrigger: 'rewind'
            });
        } catch (e) {
            console.warn('[NWST DayAdvancement] Could not reset Hidden Intentions after rewind:', e);
        }

        // Restore the manually selected context/weather regions when the
        // snapshot recorded them. Older snapshots simply omit these fields.
        if (snapshot.activeSettingContextProfileId) {
            try {
                const { setActiveSettingContextProfile } = await import('../data/worldState.js?v=1.4.7');
                await setActiveSettingContextProfile(chatId, snapshot.activeSettingContextProfileId);
            } catch (e) { console.warn('[NWST DayAdvancement] Could not restore Setting Context profile:', e); }
        }
        if (!options.skipWeatherRestore && snapshot.weatherSimulationSnapshot) {
            try {
                const { getWeatherProfilesState, saveWeatherProfilesState, weatherRuntimeFingerprint, restoreHazardObservationRuntime } = await import('../data/severeWeather.js?v=1.4.7');
                const weather = getWeatherProfilesState(chatId);
                const snapWeather = snapshot.weatherSimulationSnapshot;
                if (!options.preserveWeatherSelection && snapWeather.activeProfileId && weather.profiles.some(p => p.id === snapWeather.activeProfileId)) {
                    weather.activeProfileId = snapWeather.activeProfileId;
                }
                const runtime = weatherRuntimeFingerprint;
                for (const saved of (snapWeather.profileStates || [])) {
                    const profile = weather.profiles.find(p => p.id === saved.id);
                    if (!profile) continue;
                    if (options.weatherRollback) {
                        const after = options.weatherRollback.profiles?.find(p=>p.id===saved.id);
                        if (!after || runtime(saved)===runtime(after)) continue;
                        if (runtime(profile)!==runtime(after)) throw new Error('Weather runtime changed during rollback; recover the pending story boundary.');
                    }
                    profile.activeSystem = saved.activeSystem || null;
                    profile.history = Array.isArray(saved.history) ? saved.history : [];
                    restoreHazardObservationRuntime(profile,saved);
                }
                if(!options.weatherRollback)for(const p of weather.profiles)if(!(snapWeather.profileStates||[]).some(s=>s.id===p.id))restoreHazardObservationRuntime(p,null);
                await saveWeatherProfilesState(chatId, weather, null, {restoreRuntime:true});
            } catch (e) { console.error('[NWST DayAdvancement] Could not restore severe-weather simulation state:', e); throw e; }
        } else if (!options.skipWeatherRestore && !options.preserveWeatherSelection && snapshot.activeWeatherProfileId) {
            try {
                const { setActiveWeatherProfile } = await import('../data/severeWeather.js?v=1.4.7');
                await setActiveWeatherProfile(chatId, snapshot.activeWeatherProfileId);
            } catch (e) { console.warn('[NWST DayAdvancement] Could not restore Weather Profile:', e); }
        }

        if (!options.skipWeatherRestore && !snapshot.weatherSimulationSnapshot) {
            const { getWeatherProfilesState, saveWeatherProfilesState, restoreHazardObservationRuntime, weatherRuntimeFingerprint } = await import('../data/severeWeather.js?v=1.4.7');
            const weather=getWeatherProfilesState(chatId);
            const before=JSON.stringify(weather.profiles.map(weatherRuntimeFingerprint));
            for(const p of weather.profiles)restoreHazardObservationRuntime(p,null);
            if(before!==JSON.stringify(weather.profiles.map(weatherRuntimeFingerprint)))await saveWeatherProfilesState(chatId,weather,null,{restoreRuntime:true});
        }

        // Older snapshots predate elapsedStoryDays and elapsed event markers.
        // Normalize immediately after restoration so rewinding into legacy data
        // cannot reset duration bookkeeping or leave dayCount monotonic.
        const { migrateEventData } = await import('../data/events.js?v=1.4.7');
        await migrateEventData(chatId);
        const { migrateTemporalState } = await import('../data/timeMigration.js?v=1.4.7');
        await migrateTemporalState(chatId);

        // Restore timeline state independently of persistent user controls.
        if (!isChatScopeActive(rewindScope)) throw new Error('Chat changed during rewind.');
        const { chatDataExists } = await import('../data/storage.js?v=1.4.7');
        if (!isChatScopeActive(rewindScope)) throw new Error('Chat changed during rewind.');
        if (snapshot.rumorMillSnapshot?.rumors?.length || chatDataExists(chatId, 'rumorMill') || chatDataExists(chatId, 'rumorControls')) {
            const { restoreRumorTimeline } = await import('../data/rumorMill.js?v=1.4.7');
            await restoreRumorTimeline(chatId, snapshot.rumorMillSnapshot);
            if (!snapshot.rumorMillSnapshot && !options.silent)
                nwstToast('This older snapshot has no Rumor Mill history; the rumor timeline was reset.', 'info');
        }
        // Overrides/toggles are persistent user controls, not timeline state.
        // Reconcile user rewinds, but preserve exact failed-operation rollback.
        if (!options.allowDuringForeground) {
            if (!await reconcileMoonPhenomena(chatId, () => isChatScopeActive(rewindScope))) {
                throw new Error('Moon reconciliation became stale during rewind.');
            }
        }
        if (!options.silent) nwstToast('Previous day restored from snapshot.', 'info');
        if (typeof window?.nwstRefreshTabs === 'function') window.nwstRefreshTabs('home', 'events');
        return true;
    } catch (err) {
        console.error('[NWST DayAdvancement] Previous day restore failed:', err);
        if (!options.silent) nwstToast('Failed to restore previous day.', 'error');
        return false;
    } finally {
        if (rewindLock) releaseStoryOperation(chatId, 'Previous Day');
    }
}

// ── Prompt building ───────────────────────────────────────────────────────

function buildDayAdvancementPrompt(currentDay, settingContext, forecast, computedSeason, detDate = null, eraPin = '', weatherConstraint = '', weatherProfileContext = '') {
    let prompt = '';

    prompt += `Current Date Display: ${currentDay.dateDisplay || '(not set)'}\n`;
    prompt += `Sub-Date: ${currentDay.dateSub || '(not set)'}\n`;
    if (detDate) {
        prompt += `System-computed NEW date (authoritative): ${detDate.dateDisplay}\n`;
        prompt += `Provide the dateSub era label for this new date, using whatever era system fits the setting (any culture or period). Previous era line: "${currentDay.dateSub || '(none)'}" — keep it unless the new date crosses an era boundary. dateSub is era/calendar context only: never append a city, country, region, or setting label such as a city or region name. Use an empty string if no era system applies.\n`;
        if (eraPin) {
            prompt += `PLAYER-VERIFIED ERA: the player manually confirmed the era system ("${eraPin}"). The previous era line descends from that confirmation — do NOT replace it with a different era system. Maintain it: update era-relative year numbers as years roll (e.g. era-year 4 becomes era-year 5 at a new year), and change the era name only at a genuine historical boundary within the same system.\n`;
        }
    }
    prompt += `Stored Season: ${currentDay.season || '(not set)'}\n`;
    if (computedSeason) {
        prompt += `System-computed climatic season for the next day: ${computedSeason}\n`;
    }
    prompt += '\n';

    if (settingContext) {
        prompt += `Setting Context (world climate/geography):\n${settingContext}\n\n`;
    }
    if (weatherProfileContext) {
        prompt += `${weatherProfileContext}\n\n`;
    }
    if (weatherConstraint) {
        prompt += `${weatherConstraint}\n\n`;
    }

    // Inject the active generic calendar configuration. Lunisolar mode uses
    // the year-specific dynamic layout; standard/custom calendars use their
    // configured month lengths and display names.
    const calConfig = getCalendarConfig(getChatId());
    if (calConfig.enabled) {
        const currentParsed = parseCurrentCalendarDate(currentDay.dateDisplay || '', currentDay.dateSub || '', calConfig, false);
        const targetYear = detDate?.date?.year ?? currentParsed?.year ?? 1;
        const layout = calendarMonthLayoutFor(calConfig, targetYear);
        const monthList = layout.map(month => `${month.name} (${month.days} days)`).join(', ');
        const dayList = calConfig.weekDays.join(', ');
        prompt += `Calendar System:
  Months (${layout.length} this year): ${monthList}
  Days of the week (${calConfig.weekDays.length} total): ${dayList}
  Use these month and day names when generating or displaying dates.

`;
    }

    prompt += `Current 7-Day Forecast:\n`;
    if (forecast.length > 0) {
        for (const day of forecast) {
            prompt += `  ${day.label}: ${day.description || ''} | High: ${day.highF}°F / ${day.highC}°C | Low: ${day.lowF}°F / ${day.lowC}°C | Precip: ${day.precipChance}% | Icon: ${day.icon}\n`;
        }
    } else {
        prompt += `  (no forecast data)\n`;
    }

    if (detDate) {
        prompt += `\nThe new date is already computed above — do NOT generate a dateDisplay. Provide the dateSub era label and the updated forecast. Moon phases are calculated automatically by the system. Respond with valid JSON only.`;
    } else {
        prompt += `\nAdvance the date by ONE day and generate the updated forecast. Moon phases are calculated automatically by the system. Respond with valid JSON only.`;
    }

    return prompt;
}

/**
 * Build a prompt for regenerating ONLY the weather forecast.
 * Excludes moon phase data entirely.
 */
function buildForecastOnlyPrompt(currentDay, settingContext, forecast, computedSeason, weatherConstraint = '', weatherProfileContext = '') {
    let prompt = '';

    prompt += `Current Date Display: ${currentDay.dateDisplay || '(not set)'}\n`;
    prompt += `Sub-Date: ${currentDay.dateSub || '(not set)'}\n`;
    prompt += `Stored Season: ${currentDay.season || '(not set)'}\n`;
    if (computedSeason) {
        prompt += `System-computed climatic season: ${computedSeason}\n`;
    }
    prompt += '\n';

    if (settingContext) {
        prompt += `Setting Context (world climate/geography):\n${settingContext}\n\n`;
    }
    if (weatherProfileContext) {
        prompt += `${weatherProfileContext}\n\n`;
    }
    if (weatherConstraint) {
        prompt += `${weatherConstraint}\n\n`;
    }

    // Inject calendar config (months + week days) if configured
    const calConfig = getCalendarConfig(getChatId());
    if (calConfig.enabled) {
        const monthList = calConfig.monthNames.map((name, i) =>
            `${name} (${calConfig.monthDays[i]} days)`
        ).join(', ');
        const dayList = calConfig.weekDays.join(', ');
        prompt += `Calendar System:\n  Months (${calConfig.months} total): ${monthList}\n  Days of the week (${calConfig.weekDays.length} total): ${dayList}\n  Use these month and day names when generating or displaying dates.\n\n`;
    }

    prompt += `Current 7-Day Forecast:\n`;
    if (forecast && forecast.length > 0) {
        for (const day of forecast) {
            prompt += `  ${day.label}: ${day.description || ''} | High: ${day.highF}°F / ${day.highC}°C | Low: ${day.lowF}°F / ${day.lowC}°C | Precip: ${day.precipChance}% | Icon: ${day.icon}\n`;
        }
    } else {
        prompt += `  (no forecast data)\n`;
    }

    prompt += `\nRegenerate ONLY the 7-day weather forecast. Keep the same date. Respond with valid JSON containing only a "forecast" array.`;

    return prompt;
}

/**
 * Parse a single field from an LLM JSON response.
 * Works for both 'forecast' and 'moonPhases' fields.
 *
 * @param {string} response - Raw LLM response text
 * @param {'forecast'|'moonPhases'} fieldName - Which field to extract
 * @returns {Array|null} The parsed array, or null on failure
 */
function parseForecastOnlyField(response, fieldName) {
    if (!response || typeof response !== 'string') return null;

    let jsonStr = response.trim();

    // Remove markdown code fences if present
    const fenceMatch = jsonStr.match(/```(?:json)?\s*([\s\S]*?)```/);
    if (fenceMatch) {
        jsonStr = fenceMatch[1].trim();
    }

    // Try to find a JSON object
    const objMatch = jsonStr.match(/\{[\s\S]*\}/);
    if (objMatch) {
        jsonStr = objMatch[0];
    }

    try {
        const parsed = JSON.parse(jsonStr);
        return Array.isArray(parsed[fieldName]) ? parsed[fieldName].slice(0, 7) : null;
    } catch (e) {
        console.error(`[NWST DayAdvancement] Parse ${fieldName} JSON error:`, e);
        dlog('Raw response:', response);
        return null;
    }
}

// ── LLM call ──────────────────────────────────────────────────────────────

async function callLLM(profile, systemPrompt, userPrompt, validateBeforeSend = null) {
    // Build a minimal message array for the LLM call
    const messages = [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt }
    ];

    // Use generateWithProfile to call the LLM via the connection profile
    // This uses the connection-manager's dedicated profile-aware request service,
    // which applies all profile settings (endpoint, key, model, preset) without
    // modifying any global ST state.
    const result = await generateWithProfile(profile, messages, { maxTokens: LLM_TOKEN_BUDGETS.HEAVY, ...(validateBeforeSend?{validateBeforeSend}:{}) });

    return result || '';
}

// ── Response parsing ──────────────────────────────────────────────────────

function parseDayAdvancementResponse(response, deterministic = false) {
    if (!response || typeof response !== 'string') return null;

    // Try to extract JSON from the response (may be wrapped in markdown or text)
    let jsonStr = response.trim();

    // Remove markdown code fences if present
    const fenceMatch = jsonStr.match(/```(?:json)?\s*([\s\S]*?)```/);
    if (fenceMatch) {
        jsonStr = fenceMatch[1].trim();
    }

    // Try to find a JSON object
    const objMatch = jsonStr.match(/\{[\s\S]*\}/);
    if (objMatch) {
        jsonStr = objMatch[0];
    }

    try {
        const parsed = JSON.parse(jsonStr);

        // Validate required fields. In deterministic mode the date is
        // system-computed and the LLM is told NOT to send one — its absence
        // is correct, and the caller overwrites dateDisplay regardless.
        if (!parsed.dateDisplay && !deterministic) {
            console.warn('[NWST DayAdvancement] Response missing dateDisplay');
            return null;
        }

        return {
            dateDisplay: parsed.dateDisplay || '',
            dateSub: parsed.dateSub || '',
            season: parsed.season || '',
            forecast: Array.isArray(parsed.forecast) ? parsed.forecast.slice(0, 7) : []
        };
    } catch (e) {
        console.error('[NWST DayAdvancement] JSON parse error:', e);
        dlog('Raw response:', response);
        return null;
    }
}

// ── Event horizon roll ────────────────────────────────────────────────────

/**
 * Silently top up world events after day advancement if the pool is thin.
 * Fires asynchronously — does not block day advance completion.
 * Only generates world events (not NPC) and applies the world event cap (max 2 per tier).
 * Threshold: if fewer than 2 active world events remain, generate a top-up pass.
 *
 * @param {string} chatId
 */
async function topUpWorldEvents(chatId) {
    try {
        const { getActiveEvents } = await import('../data/events.js?v=1.4.7');
        const activeEvents = getActiveEvents(chatId);

        // Count active world events (non-NPC)
        const activeWorldEvents = activeEvents.filter(e =>
            !e.isNPC &&
            e.tier !== 'persistent' &&
            e.status !== 'missed' &&
            e.status !== 'resolved'
        );

        // Check per-tier: immediate events were just rolled (marked missed),
        // so the immediate tier is almost certainly empty. Generate fresh
        // immediate events if that tier is empty, regardless of total pool size.
        const immediateWorldEvents = activeWorldEvents.filter(e => e.tier === 'immediate');
        const weekWorldEvents = activeWorldEvents.filter(e => e.tier === 'week');

        dlog(`[NWST DayAdvancement] World event pool: ${activeWorldEvents.length} active (immediate: ${immediateWorldEvents.length}, week: ${weekWorldEvents.length})`);

        // Import and call event gen for world events only
        const { regenerateTierEvents } = await import('./eventGen.js?v=1.4.7');

        // ★ Always top up the immediate tier if it's empty — day advancement
        //    rolls immediate events as missed, so a fresh batch is expected.
        if (immediateWorldEvents.length < 1) {
            if (getChatId() !== chatId) {
                dlog('[NWST DayAdvancement] Event top-up aborted because the active chat changed.');
                return;
            }
            dlog('[NWST DayAdvancement] Immediate tier empty — generating fresh batch...');
            await regenerateTierEvents('immediate', { expectedChatId: chatId, worldOnly: true });
        }

        // ★ Top up the week tier if it's empty (less aggressive — week events
        //    survive day advancement, so they only need filling when genuinely thin).
        if (weekWorldEvents.length < 1) {
            if (getChatId() !== chatId) {
                dlog('[NWST DayAdvancement] Event top-up aborted before week generation because the active chat changed.');
                return;
            }
            dlog('[NWST DayAdvancement] Week tier empty — generating fresh batch...');
            await regenerateTierEvents('week', { expectedChatId: chatId, worldOnly: true });
        }

        if (typeof window?.nwstRefreshTabs === 'function') {
            window.nwstRefreshTabs('home', 'events');
        }

        dlog('[NWST DayAdvancement] World event top-up complete.');
    } catch (e) {
        console.warn('[NWST DayAdvancement] topUpWorldEvents error:', e);
    }
}

async function rollEventHorizonForward(chatId, options = {}) {
    const markMissed = options.markMissed !== false;
    // Structural event-horizon roll. Calendar position is cyclical; one-time
    // event occurrence windows are stored in elapsedStoryDays so an annual
    // date does not silently roll forward to next year's occurrence after it
    // passes. Duration bookkeeping never drives the calendar itself.
    const events = getAllEvents(chatId);
    const currentDay = getCurrentDay(chatId);
    const elapsedStoryDays = Number.isInteger(currentDay.elapsedStoryDays) ? currentDay.elapsedStoryDays : 0;
    const calendarConfig = getCalendarConfig(chatId);
    const changes = {};

    for (const event of events) {
        if (event.status !== 'pending' && event.status !== 'inprogress') continue;
        // Once an event has visibly started, calendar passage alone cannot turn
        // it into a missed occurrence. The scanner must resolve or explicitly
        // classify an abandoned/failed occurrence.
        if (event.status === 'inprogress') continue;
        // Persistent events are text-resolved narrative state. Calendar passage
        // must never miss, re-tier, or otherwise age them.
        if (event.tier === 'persistent') continue;

        const range = getScheduledElapsedRange(event, calendarConfig, currentDay);

        if (!range) {
            if (markMissed && event.tier === 'immediate') changes[event.id] = 'missed';
            continue;
        }

        if (event.tier === 'undetermined') {
            if (markMissed && elapsedStoryDays > range.endElapsed) changes[event.id] = 'missed';
            continue;
        }

        const target = classifyScheduledEventTier(chatId, range.startElapsed, range.endElapsed) || event.tier;

        if (target === 'missed' && markMissed) changes[event.id] = 'missed';
        else if (event.tier !== target) changes[event.id] = target;
    }

    if (Object.keys(changes).length > 0) {
        await rollEventHorizon(chatId, changes);
        dlog(`[NWST DayAdvancement] Event horizon roll applied ${Object.keys(changes).length} change(s).`);
    }
    // Full pass is authoritative and also sorts the ledger. This catches timer-
    // anchored events without display dates and any legacy shapes the fallback
    // resolver above could not safely interpret.
    const reconciled = await reconcileEventTiers(chatId, { markMissed });
    if (reconciled.changed) {
        dlog(`[NWST DayAdvancement] Full event reconciliation: ${reconciled.retiered} re-tiered, ${reconciled.missed} missed${reconciled.reordered ? ', reordered' : ''}.`);
    }
}

/**
 * Resolve an event's schedule to a one-time elapsed-story-day window.
 * New and migrated events carry scheduledElapsedStart/End. The fallback below
 * keeps manually imported/legacy events usable until migration stamps them.
 */
function getScheduledElapsedRange(event, calendarConfig, currentDay) {
    if (!event || !event.scheduledDate) return null;
    if (typeof event.scheduledElapsedStart === 'number') {
        return {
            startElapsed: event.scheduledElapsedStart,
            endElapsed: typeof event.scheduledElapsedEnd === 'number' ? event.scheduledElapsedEnd : event.scheduledElapsedStart
        };
    }

    const elapsed = Number.isInteger(currentDay?.elapsedStoryDays) ? currentDay.elapsedStoryDays : 0;
    const currentDOY = Number.isInteger(currentDay?.dayCount) && currentDay.dayCount > 0 ? currentDay.dayCount : 1;
    const parsedDate = parseCurrentCalendarDate(currentDay?.dateDisplay || '', currentDay?.dateSub || '', calendarConfig, getSetting('dateFormatDMY') === true);
    const year = parsedDate?.year ?? extractYearFromText(currentDay?.dateSub || '') ?? extractYearFromText(currentDay?.dateDisplay || '') ?? 1;
    const currentDate = parsedDate || dateFromDayCount(currentDOY, year, calendarConfig);
    const resolved = resolveScheduledElapsedWindow(
        event.scheduledDate, currentDate, currentDOY, elapsed, calendarConfig
    );
    if (!resolved) return null;
    return { startElapsed: resolved.start, endElapsed: resolved.end };
}

// ── Snapshot ──────────────────────────────────────────────────────────────

async function saveDayBoundarySnapshot(chatId) {
    const worldState = getWorldState(chatId);
    const events = getAllEvents(chatId);
    const notebook = getNotebook(chatId);

    // Use a simple timestamp-based key for day boundary snapshots. Snapshot
    // persistence is a prerequisite for mutating a day boundary; do not swallow
    // a save failure and continue into an un-rewindable partial advancement.
    const rangeKey = `day_${Date.now()}`;
    let characterNarrativeCount;
    try{
        const {isNarrativeChatMessage}=await import('./detectedEventValidation.js?v=1.4.7');
        const chat=SillyTavern.getContext().chat;
        if(Array.isArray(chat))characterNarrativeCount=chat.filter(isNarrativeChatMessage).length;
    }catch{}

    await saveSnapshot(chatId, rangeKey, worldState, events, notebook, { pendingDayAdvance: true,characterNarrativeCount });
    dlog('[NWST DayAdvancement] Day boundary snapshot saved.');
    return rangeKey;
}

// ── Loading UI helpers ────────────────────────────────────────────────────

function showLoading(show) {
    // Update forecast and moon phase strips with spinner
    const forecastStrip = document.getElementById('nwst-forecast-strip');
    const moonStrip = document.getElementById('nwst-moon-strip');

    if (show) {
        if (forecastStrip) forecastStrip.classList.add('nwst-loading');
        if (moonStrip) moonStrip.classList.add('nwst-loading');
    } else {
        if (forecastStrip) forecastStrip.classList.remove('nwst-loading');
        if (moonStrip) moonStrip.classList.remove('nwst-loading');
    }
}
