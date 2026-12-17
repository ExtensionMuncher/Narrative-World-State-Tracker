/* eslint-disable */
import { generateWithProfile } from './connections.js';
import { LLM_TOKEN_BUDGETS } from './tokenBudgets.js';
// =============================================================================
// NWST Batch Scan — llm/batchScan.js
// =============================================================================
// Scans the FULL chat history to generate an initial world state.
//
// KEY EXCEPTION: Batch scan is the ONLY process that reads ALL messages
// regardless of ST's visibility flags. Every other process respects them.
//
// Process:
//   1. Chunk the full chat history into context-window-safe segments
//   2. Process chunks sequentially through the Planning LLM
//   3. Show ST native toast notifications at each stage
//   4. Generate: Current Day, initial events, world conditions,
//      notebook fields, community groupings
//   5. Then seed the 7-day forecast and moon phases via Day Advancement LLM
//   6. Does NOT overwrite any field that already contains data
//   7. Runs once — non-compounding
// =============================================================================

import { getChatId, nwstToast, startLongOperationToast } from '../utils.js?v=1.3.88';
import { chatHasData, getChatData, setChatData, setAllChatData } from '../data/storage.js';
import { getSettingContext, getCalendarConfig, getSeasonConfig, getStartDate, saveStartDate, getEraPin } from '../data/worldState.js';
import { computeDeterministicDate, dayOfYearFor, parseCurrentCalendarDate, daysBetweenCalendarDates, startWeekdayForAnchor, calendarMonthLayoutFor, extractYearFromText } from '../lib/calendarMath.js';
import { resolveProfile } from './connections.js';
import { regenerateForecast, computeSeason } from './dayAdvancement.js';
import { dlog } from "../lib/debug.js";
import { ensureNagerHolidayCacheForCurrentWindow } from '../data/nagerDate.js';
import { completeEventParticipants } from './eventParticipants.js';
import { isNarrativeChatMessage } from './detectedEventValidation.js';

function isActiveBatchChat(chatId) {
    return Boolean(chatId) && getChatId() === chatId;
}

// ── Date computation helper ─────────────────────────────────────────────────

/** Map of written number words → numeric values (for ordinals like "Eleventh") */
const NUMBER_WORDS = {
    'first': 1, 'second': 2, 'third': 3, 'fourth': 4, 'fifth': 5,
    'sixth': 6, 'seventh': 7, 'eighth': 8, 'ninth': 9, 'tenth': 10,
    'eleventh': 11, 'twelfth': 12, 'thirteenth': 13, 'fourteenth': 14, 'fifteenth': 15,
    'sixteenth': 16, 'seventeenth': 17, 'eighteenth': 18, 'nineteenth': 19, 'twentieth': 20,
    'twenty-first': 21, 'twenty-second': 22, 'twenty-third': 23, 'twenty-fourth': 24, 'twenty-fifth': 25,
    'twenty-sixth': 26, 'twenty-seventh': 27, 'twenty-eighth': 28, 'twenty-ninth': 29, 'thirtieth': 30,
    'thirty-first': 31,
    // Also map the cardinal forms in case they appear without ordinal suffix
    'one': 1, 'two': 2, 'three': 3, 'four': 4, 'five': 5,
    'six': 6, 'seven': 7, 'eight': 8, 'nine': 9, 'ten': 10,
    'eleven': 11, 'twelve': 12, 'thirteen': 13, 'fourteen': 14, 'fifteen': 15,
    'sixteen': 16, 'seventeen': 17, 'eighteen': 18, 'nineteen': 19, 'twenty': 20,
    'thirty': 30, 'thirtyone': 31,
    // Ordinal month names (non-numeric)
    'first month': 1, 'second month': 2, 'third month': 3, 'fourth month': 4,
    'fifth month': 5, 'sixth month': 6, 'seventh month': 7, 'eighth month': 8,
    'ninth month': 9, 'tenth month': 10, 'eleventh month': 11, 'twelfth month': 12,
};

/**
 * Try to extract a numeric value from a written ordinal in text.
 * Handles patterns like "the Eleventh Month" → 11, "Seventh Day" → 7.
 * @param {string} text - The text to search within
 * @param {string} keyword - The keyword after the number ("month" or "day")
 * @returns {number|null} The numeric value, or null
 */
function extractOrdinalValue(text, keyword) {
    if (!text) return null;
    const lower = text.toLowerCase();

    // Pattern 1: "the Nth Keyword" — "the Eleventh Month"
    const regex1 = new RegExp(`the\\s+([a-z-]+(?:st|nd|rd|th)?)\\s+${keyword}`, 'i');
    const m1 = lower.match(regex1);
    if (m1) {
        const word = m1[1].replace(/[^a-z-]/g, '');
        if (NUMBER_WORDS[word] !== undefined) return NUMBER_WORDS[word];
    }

    // Pattern 2: "Nth Keyword" — "Seventh Day"
    const regex2 = new RegExp(`([a-z-]+(?:st|nd|rd|th)?)\\s+${keyword}`, 'i');
    const m2 = lower.match(regex2);
    if (m2) {
        const word = m2[1].replace(/[^a-z-]/g, '');
        if (NUMBER_WORDS[word] !== undefined) return NUMBER_WORDS[word];
    }

    // Pattern 3: "Keyword N" — "Month 11" or "Day 7"
    const regex3 = new RegExp(`${keyword}\\s+(\\d{1,2})`, 'i');
    const m3 = lower.match(regex3);
    if (m3) {
        const val = parseInt(m3[1], 10);
        if (val >= 1 && val <= 31) return val;
    }

    return null;
}

/**
 * Build a month-name → index map from both English month names and an optional
 * calendar config. Calendar config month names take priority so custom names
 * (e.g. "Haru" for spring) can be matched.
 * Also maps written ordinal month patterns like "eleventh month" → 11.
 * @param {object|null} calendarConfig
 * @returns {object} monthName → index (0=jan) mapping
 */
function buildMonthMap(calendarConfig) {
    // English base names
    const englishNames = ['january', 'february', 'march', 'april', 'may', 'june',
        'july', 'august', 'september', 'october', 'november', 'december'];
    const map = {};
    englishNames.forEach((name, i) => { map[name] = i; });

    // Add custom month names from calendar config
    if (calendarConfig && Array.isArray(calendarConfig.monthNames)) {
        calendarConfig.monthNames.forEach((customName, i) => {
            if (customName && typeof customName === 'string') {
                const raw = customName.toLowerCase().trim();
                if (raw) {
                    // Map the custom name to its index (0-based)
                    map[raw] = i;
                }
            }
        });
    }

    // Also add ordinal month pattern entries: "eleventh month" → 10 (0-based)
    for (let i = 1; i <= 12; i++) {
        // Find the ordinal word for this number
        const entry = Object.entries(NUMBER_WORDS).find(([word, val]) => val === i && word.includes('month'));
        if (entry) {
            const monthWord = entry[0].replace(/\s+month$/, '');
            map[monthWord] = i - 1; // 0-based
        }
    }

    return map;
}

/**
 * Compute day-of-year from a date string like "Monday, April 15th, 2024".
 * Also accepts an optional calendar config for custom month name support.
 * Handles written ordinals: "the Eleventh Month · Seventh Day" → day-of-year.
 * Used as a client-side fallback when the LLM doesn't provide dayCount.
 * @param {string} dateStr
 * @param {object} [calendarConfig] - Optional calendar config with custom monthNames
 * @returns {number|null} Day of year (1-366), or null if unparseable
 */
export function computeDayOfYearFromDate(dateStr, calendarConfig) {
    if (!dateStr || typeof dateStr !== 'string') return null;

    const monthMap = buildMonthMap(calendarConfig);

    // Get monthDays from calendar config or use defaults
    const monthDays = (calendarConfig && Array.isArray(calendarConfig.monthDays) && calendarConfig.monthDays.length > 0)
        ? calendarConfig.monthDays
        : [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    const isCustomCalendar = calendarConfig?.enabled === true;

    // Strip numeric ordinal suffixes (st, nd, rd, th) so "15th" becomes "15"
    const cleaned = dateStr.replace(/(\d+)(st|nd|rd|th)/gi, '$1');

    // ── Helper: compute day-of-year from monthIndex (0-based) and day (1-based) ──
    function computeFromMonthDay(monthIndex, day) {
        if (monthIndex === undefined || monthIndex < 0 || monthIndex >= monthDays.length) return null;
        if (day < 1 || day > monthDays[monthIndex]) return null;
        let dayOfYear = day;
        for (let i = 0; i < monthIndex; i++) {
            dayOfYear += monthDays[i];
        }
        return dayOfYear;
    }

    // ── Helper: extract year (4-digit number) from anywhere in the string ──
    function extractYear(str) {
        const m = str.match(/\b(\d{4})\b/);
        return m ? parseInt(m[1], 10) : null;
    }

    // ── Helper: Unicode-aware word pattern ──
    // Matches any contiguous non-whitespace, non-digit, non-punctuation token.
    // This handles Unicode month names like Frostwane, Märzen, Verdant, etc.
    const WORD = '[^\\s\\d,;:|•·\\-–—=\\/\\\\(){}\\[\\]<>]+';

    // ── Method 1: "Month Day, Year" — e.g. "April 15, 2024" or "Jūgatsu 17, 2024"
    const m1Regex = new RegExp('(' + WORD + ')\\s+(\\d{1,2}),?\\s*(\\d{4})');
    const monthDayYearMatch = cleaned.match(m1Regex);
    if (monthDayYearMatch) {
        const monthName = monthDayYearMatch[1].toLowerCase();
        const day = parseInt(monthDayYearMatch[2], 10);
        const year = parseInt(monthDayYearMatch[3], 10);
        const monthIndex = monthMap[monthName];
        if (monthIndex !== undefined && day >= 1 && year >= 1) {
            if (isCustomCalendar) {
                const result = computeFromMonthDay(monthIndex, day);
                if (result !== null) {
                    dlog(`[NWST BatchScan] Computed dayCount ${result} from custom date "${dateStr}"`);
                    return result;
                }
            } else {
                // Gregorian fallback: Date handles leap years.
                const date = new Date(year, monthIndex, day);
                const startOfYear = new Date(year, 0, 0);
                const diff = date - startOfYear;
                const dayOfYear = Math.floor(diff / (1000 * 60 * 60 * 24));
                if (dayOfYear >= 1 && dayOfYear <= 366) {
                    dlog(`[NWST BatchScan] Computed dayCount ${dayOfYear} from date "${dateStr}"`);
                    return dayOfYear;
                }
            }
        }
    }

    // ── Method 2: ISO format "2024-04-15"
    const isoMatch = cleaned.match(/(\d{4})-(\d{2})-(\d{2})/);
    if (isoMatch) {
        const year = parseInt(isoMatch[1], 10);
        const month = parseInt(isoMatch[2], 10) - 1;
        const day = parseInt(isoMatch[3], 10);
        if (year >= 1 && month >= 0 && month <= 11 && day >= 1 && day <= 31) {
            const date = new Date(year, month, day);
            const startOfYear = new Date(year, 0, 0);
            const diff = date - startOfYear;
            const dayOfYear = Math.floor(diff / (1000 * 60 * 60 * 24));
            if (dayOfYear >= 1 && dayOfYear <= 366) {
                dlog(`[NWST BatchScan] Computed dayCount ${dayOfYear} from ISO date "${dateStr}"`);
                return dayOfYear;
            }
        }
    }

    // ── Method 3: "Month Day" without year — e.g. "April 15" or "Jūgatsu 17"
    const m3Regex = new RegExp('(' + WORD + ')\\s+(\\d{1,2})(?:,?\\s*\\d{4})?\\s*$');
    const monthDayMatch = cleaned.match(m3Regex);
    if (monthDayMatch) {
        const monthName = monthDayMatch[1].toLowerCase();
        const day = parseInt(monthDayMatch[2], 10);
        const monthIndex = monthMap[monthName];
        const result = computeFromMonthDay(monthIndex, day);
        if (result !== null) {
            dlog(`[NWST BatchScan] Computed dayCount ${result} from month+day "${dateStr}"`);
            return result;
        }
    }

    // ── Method 4: Written ordinals — "the Eleventh Month · Seventh Day"
    // Handles formats like "Sixthday, Frostwane, the Eleventh Month · Seventh Day"
    // where month and day are written as words rather than digits.
    //
    // Strategy: Find the month index by looking for:
    //   a) A custom month name from calendar config (e.g. "Frostwane")
    //   b) An ordinal month pattern (e.g. "the Eleventh Month" → 11)
    // Then find the day from ordinal day pattern (e.g. "Seventh Day" → 7)

    let monthIndex = undefined;
    let monthSource = '';

    // 4a. Try custom month name match first (most specific)
    //     Uses a Unicode-safe regex that does NOT strip non-ASCII characters
    //     from the name, unlike the previous implementation.
    const allMonthNames = Object.keys(monthMap).sort((a, b) => b.length - a.length); // longest first
    for (const name of allMonthNames) {
        // Escape regex special chars while preserving Unicode letters
        const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        // Use flexible boundary matching: the name must be surrounded by
        // whitespace, punctuation, or string edges (works with Unicode)
        const regex = new RegExp('(?:^|[\\s,;:.!?·•\'"\\-|])' + escaped + '(?=[\\s,;:.!?·•\'"\\-|]|$)', 'i');
        if (regex.test(dateStr)) {
            monthIndex = monthMap[name];
            monthSource = `custom month "${name}"`;
            break;
        }
    }

    // 4b. If no custom month name found, try ordinal pattern "the Nth Month"
    if (monthIndex === undefined) {
        const ordinalMonth = extractOrdinalValue(dateStr, 'month');
        if (ordinalMonth !== null) {
            monthIndex = ordinalMonth - 1; // 0-based
            monthSource = `ordinal "Month ${ordinalMonth}"`;
        }
    }

    // 4c. If still no month, try numeric "Month N" pattern
    if (monthIndex === undefined) {
        const numMonth = dateStr.match(/\bMonth\s*(\d{1,2})\b/i);
        if (numMonth) {
            const m = parseInt(numMonth[1], 10);
            if (m >= 1 && m <= monthDays.length) {
                monthIndex = m - 1;
                monthSource = `numeric "Month ${m}"`;
            }
        }
    }

    // Extract day from ordinal pattern "Nth Day"
    let day = undefined;
    const ordinalDay = extractOrdinalValue(dateStr, 'day');
    if (ordinalDay !== null) {
        day = ordinalDay;
    }

    // Also try numeric "Day N" pattern
    if (day === undefined) {
        const numDay = dateStr.match(/\bDay\s*(\d{1,2})\b/i);
        if (numDay) {
            const d = parseInt(numDay[1], 10);
            if (d >= 1 && d <= 31) {
                day = d;
            }
        }
    }

    if (monthIndex !== undefined && day !== undefined) {
        const result = computeFromMonthDay(monthIndex, day);
        if (result !== null) {
            dlog(`[NWST BatchScan] Computed dayCount ${result} from ordinals "${dateStr}" (${monthSource}, day=${day})`);
            return result;
        }
    }

    // ── Method 5: Flexible word+number scan (Unicode month name fallback) ──
    // When Methods 1-4 all fail (e.g. Unicode month names not in calendar config),
    // scan the entire string for any word token followed immediately by 1-2 digits.
    // Check if that word is in the month map, then compute day-of-year.
    // Also attempts to extract a 4-digit year from anywhere for leap-year handling.
    const m5Regex = new RegExp('(' + WORD + ')\\s+(\\d{1,2})');
    const wordNumberMatch = cleaned.match(m5Regex);
    if (wordNumberMatch) {
        const monthName = wordNumberMatch[1].toLowerCase();
        const candidateDay = parseInt(wordNumberMatch[2], 10);
        const candidateMonthIndex = monthMap[monthName];
        if (candidateMonthIndex !== undefined && candidateDay >= 1 && candidateDay <= 31) {
            const year = extractYear(cleaned);
            if (year && !isCustomCalendar) {
                const date = new Date(year, candidateMonthIndex, candidateDay);
                const startOfYear = new Date(year, 0, 0);
                const diff = date - startOfYear;
                const dayOfYear = Math.floor(diff / (1000 * 60 * 60 * 24));
                if (dayOfYear >= 1 && dayOfYear <= 366) {
                    dlog(`[NWST BatchScan] Computed dayCount ${dayOfYear} from flexible scan "${dateStr}"`);
                    return dayOfYear;
                }
            }
            // Custom calendars, or dates without an absolute year, use the
            // configured month lengths directly.
            const result = computeFromMonthDay(candidateMonthIndex, candidateDay);
            if (result !== null) {
                dlog(`[NWST BatchScan] Computed dayCount ${result} from flexible scan (no year) "${dateStr}"`);
                return result;
            }
        }
    }

    // ── Method 6: Slash/hyphen/dot delimited date — "11/7/1125", "10/17/24" ──
    // Catches token-efficient date formats where month, day, and year are
    // all numeric and separated by / - or . (US convention: month/day/year).
    // Only fires when Methods 1-5 all failed (no word-based month found).
    // This prevents bug reports from users trying to shave tokens.
    const delimRegex = /\b(\d{1,2})\s*[\/\-\.]\s*(\d{1,2})\s*[\/\-\.]\s*(\d{2,4})\b/;
    const delimMatch = cleaned.match(delimRegex);
    if (delimMatch) {
        const month = parseInt(delimMatch[1], 10);
        const day = parseInt(delimMatch[2], 10);
        let year = parseInt(delimMatch[3], 10);
        if (month >= 1 && month <= monthDays.length && day >= 1 && day <= (monthDays[month - 1] || 0)) {
            // Normalize 2-digit years: "24" → 2024, "99" → 1999
            if (year >= 0 && year < 100) {
                year += year < 50 ? 2000 : 1900;
            }
            if (year >= 1000 && year <= 9999) {
                if (isCustomCalendar) {
                    const result = computeFromMonthDay(month - 1, day);
                    if (result !== null) {
                        dlog(`[NWST BatchScan] Computed dayCount ${result} from custom delimited date "${dateStr}"`);
                        return result;
                    }
                } else {
                    const date = new Date(year, month - 1, day);
                    const startOfYear = new Date(year, 0, 0);
                    const diff = date - startOfYear;
                    const dayOfYear = Math.floor(diff / (1000 * 60 * 60 * 24));
                    if (dayOfYear >= 1 && dayOfYear <= 366) {
                        dlog(`[NWST BatchScan] Computed dayCount ${dayOfYear} from delimited date "${dateStr}"`);
                        return dayOfYear;
                    }
                }
            }
        }
    }

    return null;
}

// ── Internal prompts ───────────────────────────────────────────────────────

// Chunk analysis prompt — used for each chunk pass
const BATCH_CHUNK_PROMPT = `You are analyzing a segment of a roleplay chat history to build a world state. Read carefully and extract structured scene-level information.

=== SCENE STRUCTURE ===
Break this chunk into narrative scenes. A new scene begins when:
- The primary speaking character changes
- A time skip or location change is implied
- Explicit break markers appear (---, ***, ===)
- A new topic or situation begins after a pause

For EACH scene detected, extract:
1. SCENE N — Characters present in this scene (list names)
2. LOCATION — Where this scene takes place (if implied)
3. MOOD — The emotional/narrative tone of the scene
4. TIME CLUES — Any date, time, season, or era references in this scene
5. KEY EVENTS — What happens in this scene (bullet points)

=== CROSS-SCENE ANALYSIS ===
After listing scenes, provide:
6. SETTING CONTEXT — Cumulative location, climate, atmosphere, cultural context
7. UPCOMING EVENTS — Events mentioned by characters or implied by the world
8. WORLD CONDITIONS — Political tensions, social dynamics, spiritual/supernatural elements, environmental state (aggregated across all scenes in this chunk)
9. KEY FACTS — Unresolved threads, planted details, character whereabouts (aggregated)
10. CHARACTER GROUPINGS — Social groupings and dynamics observed

=== WORLD-LEVEL NOTE ===
Distinguish between chat-detected events (things characters are actively discussing/planning) and world-level context (seasonal shifts, political undercurrents, environmental changes that could generate events even if no one mentioned them).

=== MOTIVE GROUNDING ===
When the prose explicitly states WHY a character acted, preserve that motive. Do not reinterpret fear, desperation, panic, confusion, impulsiveness, self-preservation, or reactive behavior as confidence, strategy, dominance, bravery, or calculated control unless the text establishes it. Dramatic writing style is not evidence of a different motive.

OUTPUT FORMAT:
Scenes:
- Scene 1: [Characters] at [Location] — [Mood]
  • [Key events/observations]
- Scene 2: [Characters] at [Location] — [Mood]
  • [Key events/observations]

Accumulated Analysis:
[Then your cross-scene aggregated findings in plain text for later synthesis]`;

// Final synthesis system prompt — used for the structured JSON pass
const BATCH_SYNTHESIS_SYSTEM_PROMPT = `You are synthesizing a complete initial world state for a narrative roleplay tracking extension. You have already analyzed the full chat history. Now produce a structured JSON object.

=== DATE RESOLUTION — READ THIS FIRST ===
Determining the current in-game date is your most important task. Follow this priority order STRICTLY:

PRIORITY 1: Setting context (authoritative).
If the setting context provided below includes a start date, use it as your temporal anchor. Advance from that date based on how many in-story days appear to have passed in the chat. The setting context date format and calendar system define how the date should be written.

PRIORITY 2: Explicit in-chat date.
If a specific date was mentioned in the chat, use it.

PRIORITY 3: Reasoned construction.
If neither is available, construct the best possible date from the available season, time period, and setting context. Use the setting's era and naming conventions. Write it in the appropriate format for the world — a historical, fantasy, or custom calendar may look very different from a modern Gregorian one.

NEVER produce:
- "Unknown era" or "Unknown date"
- Vague approximations like "approximately late afternoon"
- Generic descriptions divorced from the setting's calendar system
- A blank or placeholder date

If you must estimate, write it as a plausible specific date and note it as an estimate in the dateSub field (e.g. "Estimated — no explicit date in chat").

=== CURRENT DAY BLOCK — CHARACTER PROHIBITION ===
The Current Day block is injected into EVERY message the main AI receives. It must describe the WORLD, not the characters. Any character reference in the Current Day block will contaminate every future generation.

DO NOT include:
- Named characters in any field
- What characters are doing, feeling, or planning
- Specific character actions or states
- Story events or plot recaps

The Current Day fields (season, weatherToday, flora, fauna, spiritualClimate) describe ambient world conditions only — what the world looks like, smells like, feels like at this moment.

=== WORLD CONDITIONS — MACRO / DURABLE STATE ===
World conditions describe relatively durable political, social, spiritual/supernatural, and environmental circumstances around the story. Before writing one, mentally remove the protagonist and immediate active cast: the condition must still meaningfully describe an institution, faction, population, district, region, culture, social pattern, spiritual system, or environment.

A named character MAY be identified when they are the clear cause of a genuine macro-level change and naming them prevents ambiguity, but the CHARACTER'S ACTION must not become the condition itself. A character can CAUSE the condition without BEING the condition.

For each World Condition, think in exactly one of two modes:
- GROUNDED: the analyzed chat/setting actually establishes the macro condition. Every factual claim must come directly from established source material or ONE conservative inference that introduces no new actor, reaction, institution, team, rumor, policy, coordination, awareness, or offscreen development.
- AMBIENT: when no grounded story-derived macro condition exists, write a restrained low-stakes background condition consistent with Setting Context, calendar/season, and ordinary world life. Ambient conditions must not causally depend on the immediate cast.

Do NOT invent invisible middle steps such as offscreen meetings, rumor circulation, institutional reactions, coordination, policy shifts, resource strain, public awareness, new teams/details, or faction-wide sentiment merely to make a local event sound macro. Preserve information asymmetry; one side knowing about another does not establish mutual awareness, détente, coordination, or reciprocal maneuvering. Do not create a new organization, team, task force, policy, institutional practice, rumor network, public reaction, resource shortage, or formal relationship unless the analyzed material establishes it. Avoid unsupported claims of unprecedented/historic/system-wide change.

The wider world may contain small ambient developments unrelated to the immediate cast when they quietly demonstrate that the world exists beyond the protagonists. Named overarching institutions/factions are allowed, and modest current background developments within them are allowed when setting-consistent. Apply an AMBIENT PROPORTIONALITY TEST: if an invented development would reasonably force the active cast to change immediate plans, demand urgent follow-up, or substantially rewrite the playable world, it is too consequential unless Setting Context/current world state already supports that scale. Do not generate a flood of unrelated developments or casually invent war, coups, states of emergency, sweeping nationwide crackdowns/purges, mass civil disorder, economic collapse, catastrophic disasters, mass-casualty events, widespread infrastructure failure, or supernatural/metaphysical catastrophes. Prefer one coherent background theme rather than a bulletin list.

CATEGORY BOUNDARIES / MACRO THRESHOLDS:
- POLITICAL: institutions, factions, governance, territory, policy/regulatory pressure, leadership/hierarchy, organizational posture, or institutional/faction relationships. One case, restraining order, target, operative, surveillance post, arrest, or investigation is not macro by itself. AMBIENT Political may introduce modest institutional motion such as routine procedural guidance, staffing/budget pressure, promotion cycles, municipal initiatives, enforcement-priority shifts, or low-key faction/corporate maneuvering when those remain background-scale.
- SOCIAL: collective behavior, norms, community/public routines, workplaces, commerce, social spaces, population habits, or group-level pressures. Private relationships/isolated interactions are not Social World State. Season/weather may explain behavior but must not dominate Social prose.
- SPIRITUAL/SUPERNATURAL: durable metaphysical systems/pressures, supernatural factions, ritual cycles, regional phenomena, barriers/realms, or setting-supported spiritual conditions. Do not promote one character's aura/encounter/emotion into world-scale metaphysics, and do not invent supernatural ontology absent setting support.
- ENVIRONMENTAL: durable climate/seasonal patterns, ecology, landscape, water/air conditions, regional hazards, flora/fauna shifts, or persistent environmental change. A single day's weather belongs in Current Day unless it represents a wider pattern.
- A GROUNDED FACT is not automatically a GROUNDED WORLD CONDITION. If the material is accurate but remains case-specific, use a restrained AMBIENT condition instead of dressing the case up as macro state.

=== COMMUNITY SUMMARIES — DURABLE COLLECTIVE STATE ===
Community summaries are not plot recaps. Describe the group's durable structure, relationships, hierarchy, loyalties, fractures, collective pressures, reputation, objectives, and current collective posture. Recent scenes are evidence of those dynamics, not the subject of the summary. Membership/status must reflect the current group when the analyzed history establishes changes.

Explicitly stated motives outrank dramatic stylistic inference. Do NOT turn fear, desperation, panic, confusion, impulsiveness, self-preservation, or reactive behavior into confidence, strategy, dominance, bravery, or calculated control unless the prose establishes it. Do not make a character or group more competent, composed, sinister, romantic, strategic, or "badass" than the evidence supports.

=== NOTEBOOK — CURRENT, SELF-CONSISTENT LEDGER ===
The Notebook must represent the latest coherent state after the entire analyzed history, not preserve every superseded intermediate state.
- characterWhereabouts: ONE latest-known location/activity per character. Never keep an earlier location alongside a later one for the same person.
- offscreenPressure: one current pressure per source; discard superseded versions.
- currentToneAtmosphere: one current tone only.
- promiseThreatDeadline: active promises/threats/deadlines only; omit fulfilled, expired, or cancelled ones.
- plantedDetails and unresolvedDetail: omit items that have already paid off or been definitively resolved.
- inconsistenciesFlagged: include only contradictions that remain unresolved.
- establishedFacts/doNotForget: preserve durable truth, but do not keep claims that later text explicitly corrected or contradicted.

Across EVERY Notebook field, preserve explicitly stated motives. Dramatic prose style must not override a stated reason for an action.

=== EVENTS — FORWARD FACING PROJECTIONS ONLY ===
Events describe what is COMING NEXT in the story, NOT what has already happened.

CRITICAL RULE — DO NOT put past-tense summaries of chat content into events:
WRONG (past — what already happened): "A character used a mnemonic trigger"
RIGHT (future — what happens next): "The character may escalate memory-triggering attempts with more direct methods"

WRONG (past — what already happened): "The cursed energy in the room became disturbed"
RIGHT (future — what happens next): "The disturbed cursed energy may attract attention or escalate further"

Past events belong in the notebook (established facts, planted details). If something already occurred in the chat, do NOT put it in the events array.

Every event MUST answer the question: "What is coming next because of this?" If the answer is "it already happened," delete that event.

=== EVENT SCHEDULED DATES ===
Use the cyclical dayCount you compute below as the current position within the configured calendar year. For relative timing, calculate the ACTUAL target "Day #" within that annual cycle and wrap at the configured year length. Never output expressions like "Day N+7". Named/configured calendar dates are also accepted.

CRITICAL RULES:
- Seasonal events (spring festival, harvest festival, migration, seasonal ritual) ALWAYS get a scheduledDate — approximate relative to the current dayCount (e.g. "Day 14" for something happening in ~2 weeks).
- Relative timing events ("in the coming weeks", "next month", "a few days from now") — ESTIMATE the actual target cyclical Day number or use the configured month/date. Rough is fine; wrap at the configured year length when crossing New Year.
- Named/explicit dates from chat — use as-given.
- Genuinely vague events (background rumors, distant threats, ongoing pressures): set scheduledDate to null (field only — keep the event). Not every event needs a pinned date.
- scheduledDate appears in the event header in the UI for immediate temporal context.`;

// ── Execute Batch Scan ────────────────────────────────────────────────────

/**
 * Run a full batch scan on the current chat.
 * This is the only function that reads ALL messages regardless of visibility.
 *
 * @returns {Promise<boolean>} True on success
 */
export async function runBatchScan() {
    const chatId = getChatId();
    dlog(`[NWST BatchScan] runBatchScan called with chatId="${chatId}"`);
    if (!chatId) {
        nwstToast('No active chat detected.', 'error');
        return false;
    }

    const hasData = chatHasData(chatId);
    // DIAGNOSTIC: Log what chatHasData found
    try {
        const { listCurrentChatKeys } = await import('../data/storage.js');
        const keys = listCurrentChatKeys();
        dlog(`[NWST BatchScan] DIAG: chatHasData=${hasData}, current chat NWST keys: [${keys.join(', ') || '(none)'}]`);
    } catch (e) {
        console.warn('[NWST BatchScan] DIAG logging failed:', e);
    }
    if (!isActiveBatchChat(chatId)) {
        dlog('[NWST BatchScan] Active chat changed during startup; aborting stale batch scan.');
        return false;
    }

    if (hasData) {
        nwstToast('This chat already contains world data (possibly from an incomplete scan). Batch Scan cannot safely overwrite it. Review the saved sections; use their individual scan or regenerate controls to finish missing work.', 'warning');
        return false;
    }

    showBatchScanLoading(true);
    const finalizationWarnings = [];
    let stopBatchReminder = () => {};

    try {
        const profile = resolveProfile('planningLLM');
        if (!profile) {
            throw new Error('No Planning LLM connection profile configured. Set one in Settings > Connection Profiles.');
        }

        // Get ALL messages — documented exception to visibility rule
        const allMessages = getAllMessagesUnfiltered();
        if (allMessages.length === 0) {
            nwstToast('No chat messages found to scan.', 'warning');
            showBatchScanLoading(false);
            return false;
        }

        stopBatchReminder = startLongOperationToast({
            initialMessage: 'Batch Scan started. Large chats can take a long time to process.',
            stillRunningMessage: 'Batch Scan is still running. NWST is still working; large chats can take a while to process.',
        });

        // Get setting context — the authoritative source for date and world info
        const settingContext = getSettingContext(chatId);

        const maxContext = SillyTavern.getContext().maxContext || 8000;
        const chunkSize = Math.floor(maxContext * 0.6);
        const chunks = chunkMessages(allMessages, chunkSize);

        dlog(`[NWST BatchScan] Processing ${allMessages.length} messages in ${chunks.length} chunks...`);

        // ── Progressive structured state accumulation ──────────────
        // Instead of raw concatenation, we build a structured accumulation
        // that organizes findings by scene, with progressive state aggregation.
        // The synthesis pass receives this structured context rather than raw text.
        let accumulatedContext = '';

        // Include setting context FIRST as authoritative anchor
        if (settingContext) {
            accumulatedContext += `=== SETTING CONTEXT (authoritative — use for date anchor and world details) ===\n${settingContext}\n\n`;
        }

        // Progressive state accumulation — tracks narrative elements across chunks
        // so each chunk's LLM can build on the previous chunk's findings.
        // State is extracted via simple heuristics from each chunk's LLM response
        // and passed as prior context to subsequent chunks.
        const stateAccumulator = {
            dateTimeClues: [],
            knownCharacters: new Set(),
            locationsMentioned: new Set(),
            worldConditions: [],
            activeThreads: []
        };

        for (let i = 0; i < chunks.length; i++) {
            // Compute actual message indices from the chunk content
            const chunk = chunks[i];
            const firstMsgIndex = allMessages.indexOf(chunk[0]);
            const lastMsgIndex = allMessages.indexOf(chunk[chunk.length - 1]);
            const startMsg = firstMsgIndex >= 0 ? firstMsgIndex + 1 : 1;
            const endMsg = lastMsgIndex >= 0 ? lastMsgIndex + 1 : allMessages.length;

            nwstToast(`Processing messages ${startMsg}–${endMsg}...`, 'info');

            // Build progressive context for this chunk — includes what was
            // found in PRIOR chunks so the LLM can refine rather than restart
            let chunkContext = '';
            if (i > 0) {
                chunkContext += `== PRIOR STATE (from earlier chunks) ==\n`;
                if (stateAccumulator.dateTimeClues.length > 0) {
                    chunkContext += `Date/time clues so far: ${stateAccumulator.dateTimeClues.join('; ')}\n`;
                }
                if (stateAccumulator.knownCharacters.size > 0) {
                    chunkContext += `Characters encountered: ${[...stateAccumulator.knownCharacters].join(', ')}\n`;
                }
                if (stateAccumulator.locationsMentioned.size > 0) {
                    chunkContext += `Locations mentioned: ${[...stateAccumulator.locationsMentioned].join(', ')}\n`;
                }
                if (stateAccumulator.activeThreads.length > 0) {
                    chunkContext += `Active threads: ${stateAccumulator.activeThreads.join('; ')}\n`;
                }
                chunkContext += `\nAnalyze this NEW chunk below, extending or revising the state above as needed.\n\n`;
            }

            const chunkText = formatChunkForLLM(chunk, i + 1, chunks.length, startMsg, endMsg, settingContext);
            const fullUserPrompt = chunkContext + chunkText;

            const messages = [
                { role: 'system', content: BATCH_CHUNK_PROMPT },
                { role: 'user', content: fullUserPrompt }
            ];

            const response = await generateWithProfile(profile, messages, { maxTokens: LLM_TOKEN_BUDGETS.HEAVY });
            if (!isActiveBatchChat(chatId)) {
                dlog('[NWST BatchScan] Active chat changed during chunk analysis; aborting stale batch scan.');
                return false;
            }
            if (typeof response !== 'string' || !response.trim()) {
                throw new Error(`Batch chunk ${i + 1}/${chunks.length} returned no analysis. Retry the scan; incomplete history was not synthesized.`);
            }
            if (response) {
                // Accumulate with structured scene headers
                const sceneCount = detectChunkScenes(chunk).length;
                accumulatedContext += `\n=== Chunk ${i + 1}/${chunks.length} (Messages ${startMsg}–${endMsg}, ~${sceneCount} scene(s)) ===\n${response}\n`;

                // Extract and accumulate key state from response for next chunk's prior state
                // Use simple heuristics: lines containing "Characters:", "Location:", "Date:", "Time:", "Thread:", "Condition:"
                const lines = response.split('\n');
                for (const line of lines) {
                    const lower = line.trim().toLowerCase();
                    if (lower.startsWith('characters:')) {
                        const names = line.replace(/^Characters?:\s*/i, '').split(',').map(n => n.trim()).filter(Boolean);
                        names.forEach(n => stateAccumulator.knownCharacters.add(n));
                    }
                    if (lower.startsWith('location:')) {
                        const loc = line.replace(/^Location:\s*/i, '').trim();
                        if (loc) stateAccumulator.locationsMentioned.add(loc);
                    }
                    if (lower.startsWith('date:') || lower.startsWith('time:')) {
                        const clue = line.replace(/^(Date|Time):\s*/i, '').trim();
                        if (clue && !stateAccumulator.dateTimeClues.includes(clue)) {
                            stateAccumulator.dateTimeClues.push(clue);
                        }
                    }
                    if (lower.startsWith('thread:')) {
                        const thread = line.replace(/^Thread:\s*/i, '').trim();
                        if (thread && !stateAccumulator.activeThreads.includes(thread)) {
                            stateAccumulator.activeThreads.push(thread);
                        }
                    }
                    if (lower.startsWith('condition:')) {
                        const cond = line.replace(/^Condition:\s*/i, '').trim();
                        if (cond && !stateAccumulator.worldConditions.includes(cond)) {
                            stateAccumulator.worldConditions.push(cond);
                        }
                    }
                }
            }
        }

        // Synthesize final structured results
        nwstToast('Synthesizing world state from full analysis...', 'info');
        const synthesized = await synthesizeBatchResults(chatId, profile, accumulatedContext, allMessages, settingContext);
        if (!synthesized || !isActiveBatchChat(chatId)) {
            dlog('[NWST BatchScan] Batch synthesis was cancelled or became stale.');
            return false;
        }

        nwstToast('Core batch synthesis complete. Finalizing secrets and Hidden Intentions...', 'info');
        if (typeof window?.nwstRefreshTabs === 'function') window.nwstRefreshTabs('home', 'events', 'world', 'notebook');

        // Run a dedicated secrets scan to pick up anything the synthesis pass missed.
        try {
            const { scanForSecrets } = await import('./secretScan.js');
            const secretsAdded = await scanForSecrets(chatId);
            if (secretsAdded > 0) {
                dlog(`[NWST BatchScan] Secrets scan added ${secretsAdded} new secret(s).`);
            }
        } catch (e) {
            console.warn('[NWST BatchScan] Secrets scan failed (non-fatal):', e);
            finalizationWarnings.push('Secrets scan failed; retry the Secrets scan separately.');
        }
        if (!isActiveBatchChat(chatId)) {
            dlog('[NWST BatchScan] Active chat changed after secret scan; suppressing stale completion actions.');
            return false;
        }

        // Hidden Intentions is a separate character-reasoning pass, but Batch
        // Scan owns its initial population. Build the live alias registry from
        // the freshly synthesized events/communities/secrets, dirty every known
        // character, and GENERATE additions for the highest-priority NPCs now.
        // Automatic cadence/day advancement later maintain existing records and can discover newly grounded agency; Batch Scan still provides the initial broad seed.
        try {
            const { getHiddenIntentionsConfig } = await import('../settings.js');
            if (getHiddenIntentionsConfig().enabled !== false) {
                const { buildAliasRegistry } = await import('../data/aliasRegistry.js');
                const { markHiddenIntentionsDirty, runHiddenIntentionsGenerate } = await import('./hiddenIntentions.js?v=1.3.88');
                const registry = buildAliasRegistry(chatId);
                const actors = registry.allEntities()
                    .filter(entity => (entity.kinds || []).includes('character'))
                    .filter(entity => !(entity.kinds || []).includes('group') && !(entity.kinds || []).includes('user_pc'))
                    .map(entity => entity.display || entity.canonical);
                await markHiddenIntentionsDirty(chatId, actors, 'Full Batch Scan synthesized current character/world state.', { worldDirty: true });
                const result = await runHiddenIntentionsGenerate({ trigger: 'batch_scan', expectedChatId: chatId });
                dlog(`[NWST BatchScan] Hidden Intentions initial generation ${result?.ran ? `created ${result.created} record(s)` : 'skipped or produced no eligible generation'}.`);
            }
        } catch (e) {
            console.warn('[NWST BatchScan] Hidden Intentions generation failed (non-fatal):', e);
            finalizationWarnings.push('Hidden Intentions generation failed; retry Generate in Hidden Intentions.');
        }
        if (!isActiveBatchChat(chatId)) {
            dlog('[NWST BatchScan] Active chat changed after Hidden Intentions scan; suppressing stale completion actions.');
            return false;
        }

        // Notify the scanner that batch scan is done.
        // If the scanner is in warmup phase, this transitions it to cadence
        // immediately without requiring the warmup floor to be reached first.
        try {
            const { notifyBatchScanComplete } = await import('./scanner.js?v=1.3.88');
            notifyBatchScanComplete();
        } catch (e) { /* non-fatal — scanner may not be running */ }

        if (finalizationWarnings.length) {
            nwstToast(`Core batch data saved. ${finalizationWarnings.join(' ')}`, 'warning');
        } else {
            nwstToast('Batch scan complete.', 'success');
        }
        if (typeof window?.nwstRefreshTabs === 'function') window.nwstRefreshTabs('home', 'events', 'world', 'notebook', 'settings');
        return true;

    } catch (err) {
        console.error('[NWST BatchScan] Failed:', err);
        if (isActiveBatchChat(chatId)) {
            const partial = chatHasData(chatId);
            nwstToast(partial
                ? 'Batch Scan stopped after saving partial data. Review Current Day, Events, Notebook and Communities. Use individual scan/regenerate controls for missing sections; export a backup before resetting anything. Details are in the console.'
                : 'Batch Scan failed before world data was saved. You can retry the scan. Details are in the console.', 'error');
        }
        return false;
    } finally {
        stopBatchReminder();
        showBatchScanLoading(false);
    }
}

// ── Message access (reads full narrative history, excluding utility output) ─

function getAllMessagesUnfiltered() {
    try {
        return (SillyTavern.getContext().chat || []).filter(isNarrativeChatMessage);
    } catch (e) {
        console.error('[NWST BatchScan] Error accessing chat:', e);
        return [];
    }
}

// ── Scene boundary detection ─────────────────────────────────────────────

/** Regex patterns that indicate a scene break in narrative text.
 *  NOTE: No `g` flag — `test()` with `g` maintains `lastIndex` state
 *  across calls, causing incorrect results for repeated invocations. */
const SCENE_BREAK_PATTERNS = [
    /^-{3,}$/m,        // ---
    /^\*{3,}$/m,       // ***
    /^={3,}$/m,        // ===
    /\b(the next day|meanwhile|later that|some time later|the following)\b/i,
    /\b(a few (hours|days|weeks) later)\b/i,
    /\b(elsewhere|simultaneously|back at|meanwhile,)\b/i,
];

/**
 * Check if a message text contains scene break indicators.
 * @param {string} text - The message text to check
 * @returns {boolean} True if scene break detected
 */
function hasSceneBreak(text) {
    if (!text) return false;
    for (const pattern of SCENE_BREAK_PATTERNS) {
        if (pattern.test(text)) return true;
    }
    return false;
}

/**
 * Detect if there's a speaker change between consecutive messages.
 * @param {object} prev - Previous message
 * @param {object} curr - Current message
 * @returns {boolean} True if speaker changed
 */
function isSpeakerChange(prev, curr) {
    if (!prev || !curr) return false;
    const prevName = prev.name || (prev.is_user ? 'User' : 'Character');
    const currName = curr.name || (curr.is_user ? 'User' : 'Character');
    return prevName !== currName;
}

/**
 * Detect scene boundaries within a set of messages and return scene break indices.
 * @param {object[]} messages - Array of message objects
 * @param {number} startIdx - Index to start scanning from
 * @param {number} endIdx - Index to stop scanning at
 * @returns {number[]} Array of message indices where scenes break
 */
function detectSceneBreaks(messages, startIdx, endIdx) {
    const breaks = [];
    for (let i = startIdx + 1; i <= endIdx; i++) {
        const msg = messages[i];
        const prev = messages[i - 1];
        // Check for explicit break markers in message text
        if (msg.mes && hasSceneBreak(msg.mes)) {
            breaks.push(i);
            continue;
        }
        // Check for speaker change (scene transition signal)
        if (isSpeakerChange(prev, msg)) {
            breaks.push(i);
            continue;
        }
        // Check for system messages interleaved (OOC notes, narration)
        if (msg.is_system && prev && !prev.is_system) {
            breaks.push(i);
        }
    }
    return breaks;
}

/**
 * Chunk messages with scene-awareness.
 * Prefers splitting at scene boundaries (speaker changes, break markers)
 * but still respects the approximate token limit to ensure each chunk fits
 * in the LLM context window.
 *
 * @param {object[]} messages - Array of message objects from the chat
 * @param {number} approxTokensPerChunk - Approximate token budget per chunk
 * @returns {object[][]} Array of message chunks (each chunk is an array of message objects)
 */
function chunkMessages(messages, approxTokensPerChunk) {
    const charsPerChunk = approxTokensPerChunk * 4;
    const minChunkChars = Math.floor(charsPerChunk * 0.4); // Don't split finer than 40% of budget
    const chunks = [];
    let chunkStart = 0;

    while (chunkStart < messages.length) {
        // Count characters in the window starting from chunkStart
        let runningChars = 0;
        let lastBreakWithinBudget = -1;
        let endIdx = chunkStart;

        for (let i = chunkStart; i < messages.length; i++) {
            const msg = messages[i];
            const msgText = `[${msg.is_user ? 'USER/PC' : 'NARRATION'}]: ${msg.mes || ''}`;
            const msgChars = msgText.length;

            // If adding this message would exceed budget and we already have content
            if (runningChars + msgChars > charsPerChunk && endIdx > chunkStart) {
                // Check for scene breaks within the current accumulated range
                const breaks = detectSceneBreaks(messages, chunkStart, i - 1);
                // Find the last scene break that is within a reasonable range
                for (const b of breaks) {
                    const breakChars = messages.slice(chunkStart, b).reduce((sum, m) => {
                        return sum + (`[${m.name || (m.is_user ? 'User' : 'Character')}]: ${m.mes || ''}`.length);
                    }, 0);
                    if (breakChars >= minChunkChars && breakChars <= charsPerChunk) {
                        lastBreakWithinBudget = b;
                    }
                }

                if (lastBreakWithinBudget > chunkStart) {
                    // Split at the best scene boundary within budget
                    chunks.push(messages.slice(chunkStart, lastBreakWithinBudget));
                    chunkStart = lastBreakWithinBudget;
                } else {
                    // No good scene boundary found — split at current position
                    chunks.push(messages.slice(chunkStart, i));
                    chunkStart = i;
                }
                runningChars = 0;
                lastBreakWithinBudget = -1;
                endIdx = chunkStart;
                break;
            }

            runningChars += msgChars;
            endIdx = i + 1;
        }

        // If we consumed all remaining messages without hitting the budget
        if (endIdx > chunkStart) {
            chunks.push(messages.slice(chunkStart, endIdx));
            chunkStart = endIdx;
        }
    }

    return chunks;
}

/**
 * Detect scene transitions within a chunk and return annotations.
 * A scene boundary is created when there's an explicit break marker,
 * or when a speaker change occurs after we've seen at least 2 characters
 * in the current scene.
 * @param {object[]} chunk - Array of message objects
 * @returns {Array} Scene annotations [{ startIndex, endIndex, label, characters }]
 */
function detectChunkScenes(chunk) {
    const scenes = [];
    let currentScene = { startIndex: 0, label: 'Scene 1', characters: new Set() };
    if (chunk.length > 0) {
        const firstMsg = chunk[0];
        currentScene.characters.add(firstMsg.name || (firstMsg.is_user ? 'User' : 'Character'));
    }

    for (let i = 1; i < chunk.length; i++) {
        const msg = chunk[i];
        const prev = chunk[i - 1];
        const sender = msg.is_user ? 'USER/PC' : 'NARRATION';
        const prevSender = prev.name || (prev.is_user ? 'User' : 'Character');

        // Check for scene break
        const explicitBreak = msg.mes && hasSceneBreak(msg.mes);
        const speakerChange = sender !== prevSender;

        if (explicitBreak || (speakerChange && currentScene.characters.size >= 2)) {
            // Close current scene
            scenes.push({
                startIndex: currentScene.startIndex,
                endIndex: i - 1,
                label: currentScene.label,
                characters: [...currentScene.characters]
            });
            // Open new scene
            const sceneNum = scenes.length + 1;
            currentScene = {
                startIndex: i,
                label: `Scene ${sceneNum}`,
                characters: new Set([sender])
            };
        } else {
            currentScene.characters.add(sender);
        }
    }

    // Final scene
    scenes.push({
        startIndex: currentScene.startIndex,
        endIndex: chunk.length - 1,
        label: currentScene.label,
        characters: [...currentScene.characters]
    });

    return scenes;
}

/**
 * Format a message chunk for LLM consumption, with scene-aware annotations.
 * Inserts scene break markers between detected narrative segments to help
 * the LLM identify distinct scenes and their character compositions.
 *
 * @param {object[]} chunk - Array of message objects for this chunk
 * @param {number} chunkNum - 1-based chunk index
 * @param {number} totalChunks - Total number of chunks
 * @param {number} startMsg - 1-based start message number (overall)
 * @param {number} endMsg - 1-based end message number (overall)
 * @param {string|null} settingContext - Optional setting context string
 * @returns {string} Formatted chunk text with scene annotations
 */
function formatChunkForLLM(chunk, chunkNum, totalChunks, startMsg, endMsg, settingContext) {
    let text = `CHUNK ${chunkNum}/${totalChunks} — Messages ${startMsg}–${endMsg}\n`;

    if (chunkNum === 1) {
        text += `This is the BEGINNING of the chat history. Pay special attention to setting details, calendar system, date references, era, and character introductions.\n\n`;
        // Include setting context on first chunk so LLM is grounded immediately
        if (settingContext) {
            text += `SETTING CONTEXT (authoritative — use this for date anchor):\n${settingContext}\n\n`;
        }
    } else if (chunkNum === totalChunks) {
        text += `This is the FINAL chunk — the most recent messages. This defines the CURRENT world state.\n\n`;
    } else {
        text += `Continue building your understanding of the narrative.\n\n`;
    }

    // Detect scenes within this chunk for annotation
    const scenes = detectChunkScenes(chunk);
    let sceneIdx = 0;

    for (let i = 0; i < chunk.length; i++) {
        const msg = chunk[i];
        const sender = msg.is_user ? 'USER/PC' : 'NARRATION';

        // Insert scene break annotation when we cross into a new scene
        if (sceneIdx < scenes.length && i === scenes[sceneIdx].startIndex) {
            const scene = scenes[sceneIdx];
            const charList = scene.characters.join(', ');
            text += `\n--- ${scene.label}: Characters [${charList}] ---\n`;
            sceneIdx++;
        }

        text += `[${sender}]: ${msg.mes}\n`;
    }

    text += `\n(End of chunk ${chunkNum}/${totalChunks})`;
    return text;
}

// ── Final Synthesis ───────────────────────────────────────────────────────

async function synthesizeBatchResults(chatId, profile, accumulatedContext, allMessages, settingContext) {
    const synthesisPrompt = buildSynthesisPrompt(chatId, accumulatedContext, allMessages.length, settingContext);

    const messages = [
        { role: 'system', content: BATCH_SYNTHESIS_SYSTEM_PROMPT },
        { role: 'user', content: synthesisPrompt }
    ];

    const response = await generateWithProfile(profile, messages, { maxTokens: LLM_TOKEN_BUDGETS.BULK });
    if (!isActiveBatchChat(chatId)) {
        dlog('[NWST BatchScan] Discarded stale synthesis result because the active chat changed.');
        return false;
    }

    if (!response) {
        nwstToast('Synthesis completed but no structured data was returned. Try running again.', 'warning');
        return false;
    }

    const result = parseBatchSynthesis(response);
    if (result) {
        return await applyBatchResults(chatId, result);
    }

    nwstToast('Could not parse batch scan results. The LLM may have returned an invalid format.', 'error');
    return false;
}

function buildSynthesisPrompt(chatId, accumulatedContext, messageCount, settingContext) {
    // ── Synthesis Budget ────────────────────────────────────────────
    // Scale output quantity based on chat volume to prevent bloated or
    // sparse initial world states. Longer chats produce more material.
    const budgetScale = messageCount <= 20 ? 'compact' :
        messageCount <= 80 ? 'moderate' :
        messageCount <= 200 ? 'generous' : 'comprehensive';

    const eventTargetMin = messageCount <= 20 ? 6 :
        messageCount <= 80 ? 10 :
        messageCount <= 200 ? 14 : 18;
    const eventTargetMax = messageCount <= 20 ? 12 :
        messageCount <= 80 ? 18 :
        messageCount <= 200 ? 24 : 30;
    const secretTargetMax = messageCount <= 20 ? 2 :
        messageCount <= 80 ? 4 :
        messageCount <= 200 ? 6 : 8;
    const notebookFieldTarget = messageCount <= 20 ? 2 :
        messageCount <= 80 ? 3 :
        messageCount <= 200 ? 5 : 7;
    const communityTarget = messageCount <= 20 ? 2 :
        messageCount <= 80 ? 4 :
        messageCount <= 200 ? 6 : 8;

    // ── Build structured prompt ─────────────────────────────────────

    // Extract structured overview from the accumulated context headers
    const chunkMatches = accumulatedContext.match(/=== Chunk \d+\/\d+ \(Messages \d+–\d+, ~\d+ scene\(s\)\) ===/g) || [];
    const totalChunks = chunkMatches.length;

    let prompt = `You have analyzed the full ${messageCount}-message chat history across ${totalChunks} chunk(s).\n\n`;

    // ── Accumulated Analysis (scene-structured) ─────────────────────
    prompt += `=== ACCUMULATED SCENE-LEVEL ANALYSIS ===\n`;
    prompt += accumulatedContext;
    prompt += `\n\n`;
    prompt += `=== SYNTHESIS INSTRUCTIONS ===\n`;
    prompt += `Now synthesize the COMPLETE initial world state as a single JSON object.\n`;

    // ── Synthesis Budget Guidance ───────────────────────────────────
    prompt += `\n─── SYNTHESIS BUDGET (${budgetScale}) ───\n`;
    prompt += `Based on the chat volume (${messageCount} messages), use these output targets:\n`;
    prompt += `  Ordinary Events: ${eventTargetMin}–${eventTargetMax} total (immediate/week/month/undetermined)\n`;
    prompt += `  Persistent Events: 0–2 strong durable pressures/states, separate from the ordinary target (hard active cap 3)\n`;
    prompt += `    - Distribute: ~40% immediate/week, ~30% month, ~30% narratively timed (return tier value "undetermined"; no fixed schedule, available for the roleplaying model to introduce when narratively appropriate)\n`;
    prompt += `    - World events per tier: max ${Math.min(5, Math.ceil(eventTargetMax / 4))}\n`;
    prompt += `    - Generated NPC events per tier: max ${Math.min(5, Math.ceil(eventTargetMax / 4))}\n`;
    prompt += `    - Detected NPC events: no cap (facts from chat)\n`;
    prompt += `  Secrets: 0–${secretTargetMax} (quality over quantity)\n`;
    prompt += `  Notebook fields: aim for ${notebookFieldTarget}–${notebookFieldTarget + 2} bullets per applicable field\n`;
    prompt += `  Communities: ${communityTarget} max (merge related factions)\n`;
    prompt += `\nThese are GUIDELINES, not hard limits. A chat with rich material should exceed the minimum; a sparse chat should not pad.\n\n`;

    // Reiterate the date priority inline in the user prompt so it's impossible to miss
    prompt += `REMINDER — DATE RESOLUTION PRIORITY:\n`;
    if (settingContext) {
        prompt += `Your setting context (already included above) contains the authoritative date anchor. `;
        prompt += `Use it. Do NOT produce "unknown era" or vague dates. `;
        prompt += `Advance from the setting context start date based on story time elapsed.\n\n`;
    } else {
        prompt += `No setting context was provided. Construct the most specific date possible from seasonal `;
        prompt += `and contextual clues. Use the world's own calendar system and era naming conventions.\n\n`;
    }

    // Inject the active generic calendar layout if configured. Lunisolar
    // calendars use the year-specific 29/30-day layout and any intercalary month.
    const calConfig = getCalendarConfig(chatId);
    if (calConfig.enabled) {
        const targetYear = extractYearFromText(settingContext || '') || 1;
        const layout = calendarMonthLayoutFor(calConfig, targetYear);
        const dayList = calConfig.weekDays.join(', ');
        prompt += `CALENDAR SYSTEM:
  Months (${layout.length} this year): ${layout.map(month => `${month.name} (${month.days} days)`).join(', ')}
  Days of the week (${calConfig.weekDays.length} total): ${dayList}
  Use these month and day names when generating dates.

`;
    }

    prompt += `CRITICAL DATE FORMAT RULES — READ BEFORE GENERATING:
`;
    prompt += `  1. dateDisplay MUST start with the configured day-of-week when the calendar has weekdays (for example, "${calConfig.enabled && calConfig.weekDays.length > 0 ? calConfig.weekDays[0] : 'Monday'}").\n`;
    prompt += `  2. dateDisplay MUST NOT contain a pipe | character — that belongs in dateSub\n`;
    prompt += `  3. Use dateSub for era/calendar context ONLY, in whatever era system fits the setting (for example, "Third Age 312", "Victorian Era", or "1st Century BC"). NEVER append a city, country, region, or general setting label.\n`;
    prompt += `  4. dayCount = the 1-based cyclical day position within the CURRENT configured calendar year. Its maximum is the sum of that year's configured month lengths; it resets to 1 at New Year.\n`;
    prompt += `  5. FAILURE TO FOLLOW THESE RULES WILL CORRUPT THE DATE DISPLAY IN THE UI.\n\n`;

    prompt += `CRITICAL — EVENTS MUST BE COMPLETE IN A SINGLE PASS:\n`;
    prompt += `  - Generate ALL events here. This is the ONLY event generation call.\n`;
    prompt += `  - You MUST produce TWO DISTINCT KINDS of events:\n\n`;
    prompt += `  KIND A — Chat-Detected Events (from conversation/context analysis):\n`;
    prompt += `    * Events that the CHAT CONTEXT suggests will happen NEXT\n`;
    prompt += `    * Character plans, rumors, threats discussed by characters\n`;
    prompt += `    * Example: "The merchant caravan is expected to arrive next week"\n`;
    prompt += `    * Example: "Bandit raids have been increasing along the eastern road"\n\n`;
    prompt += `  WRONG — DO NOT summarize past chat as events. These are WRONG:\n`;
    prompt += `    ✗ "A character used a mnemonic trigger on another character" — this ALREADY HAPPENED in chat\n`;
    prompt += `    ✗ "The cursed energy in the room became disturbed" — this ALREADY HAPPENED in chat\n`;
    prompt += `    ✗ "A completed memory-trigger attempt" — this ALREADY HAPPENED in chat\n\n`;
    prompt += `  RIGHT — Turn past events into future projections. Convert the above to:\n`;
    prompt += `    ✓ "The character may escalate memory-triggering tactics as the block resists" — what COMES NEXT\n`;
    prompt += `    ✓ "The cursed energy disturbance could attract unwanted attention" — what COMES NEXT\n`;
    prompt += `    ✓ "A character's buried memories may surface under continued pressure" — what COMES NEXT\n\n`;
    prompt += `  KIND B — World-Level Events (from setting, conditions, season, context):\n`;
    prompt += `    * Events that the WORLD itself is generating — natural, political, societal, seasonal\n`;
    prompt += `    * NOT mentioned in chat, but driven by the setting context and world conditions\n`;
    prompt += `    * Example (political): "Noble houses are maneuvering for position ahead of the succession council"\n`;
    prompt += `    * Example (seasonal): "The autumn harvest festival preparations are underway across the region"\n`;
    prompt += `    * Example (environmental): "The river's rise threatens low-lying farmlands as spring melt accelerates"\n`;
    prompt += `    * Example (supernatural): "Strange lights have been reported along the ley line convergence"\n\n`;
    prompt += `  EVENT COUNT LIMITS PER CATEGORY: max 5 WORLD events per ordinary tier, max 5 GENERATED NPC events per ordinary tier. DETECTED NPC events (explicitly stated plans) have NO cap.\n`;
    prompt += `  PERSISTENT EVENTS are a separate sparse category for durable ongoing pressures/states that should remain active until a concrete textual condition is explicitly shown in future narrative. Propose at most 1-2 strong Persistent events in this batch (hard tracker cap: 3 active). Do NOT use Persistent for appointments, one-time plans, current activities, ordinary unresolved questions, or anything that should age with the calendar. Every Persistent event MUST include one concise observable resolutionCondition and MUST omit scheduledDate. If nothing clearly merits persistence, propose none.\n`;
    prompt += `  scheduledDate — REQUIRED for seasonal/relative-timing events. Use a configured month/date when known, or calculate the actual target cyclical "Day #" from dayCount. Never emit arithmetic placeholders such as "Day N+14". Omit only for genuinely vague events.\n\n`;
    prompt += `  CRITICAL — SEED GENEROUSLY: This is the INITIAL batch scan. The tracker should start with a robust set of ordinary events so the world feels alive. Aim for roughly 12-20 ordinary events across immediate/week/month/undetermined, plus 0-2 Persistent events only when strongly justified. Distribute world events across multiple ordinary tiers — immediate (today/tomorrow), week (within the rolling seven-day horizon after the immediate window), month (later in the current calendar month), undetermined (narratively timed: no fixed schedule; the roleplaying model may introduce it whenever pacing and character logic make it appropriate).\n\n`;
    prompt += `  CRITICAL — USER CHARACTER BOUNDARY: NEVER create events about the user character's personal/mundane actions.\n`;
    prompt += `  Events must describe what the WORLD, NPCs, and natural/societal forces are doing — not what the user character will do.\n\n`;

    prompt += `=== SECRETS ===\n`;
    prompt += `Extract any notable secrets, hidden knowledge, or information asymmetries present in the chat history.\n`;
    prompt += `  - A secret must have clear narrative support in the messages — do not invent unrelated secrets.\n`;
    prompt += `  - When a secret involves the {{user}} character (the PC), use type "user_pc" — NOT "character".\n`;
    prompt += `  - Quality over quantity — 2-5 well-developed secrets are better than 10 shallow ones.\n`;
    prompt += `  - If no secrets are present, return an empty array [].\n`;
    prompt += `  - Set injectionPriority based on narrative urgency:\n`;
    prompt += `    "high" — secrets whose revelation would cause immediate, major consequences (active ticking bomb, imminent betrayal)\n`;
    prompt += `    "normal" — standard secrets with clear dramatic potential (default)\n`;
    prompt += `    "low" — minor secrets, background details, or secrets with low immediate impact\n\n`;

    prompt += `EVENT PARTICIPANTS — MANDATORY DATA RULES:\n`;
    prompt += `- Every event object MUST contain a participants array.\n`;
    prompt += `- NPC events MUST contain at least one named participant. Exhaust the supplied cast and community context. If no named participant can be responsibly identified, preserve the event with [] so NWST can flag it for user review; never invent a name and never omit the event solely for this field.\n`;
    prompt += `- Non-NPC events still require named participants when specific characters directly attend, organize, perform, review, inspect, lead, or carry responsibility for the event.\n`;
    prompt += `- Meetings, resource reviews, financial reviews, hearings, inspections, visits, outings, assignments, and scheduled obligations are NOT participant-free merely because isNPC is false.\n`;
    prompt += `- Use [] only for genuinely ambient world events with no direct named character involvement, such as weather, ecological shifts, or public festivals with no specified cast.\n`;
    prompt += `- Use exact names from the chat or community membership. Do not invent characters.\n\n`;

    prompt += `Use this EXACT JSON structure:\n\n`;
    prompt += `{
  "currentDay": {
    "dateDisplay": "Use the configured calendar and weekday labels. No pipe characters. Example Gregorian: 'Monday, April 15th, 2024'. Example custom: 'Moonday, Embermonth 6th, Year 312'.",
    "dateSub": "Era/calendar context only, matching the setting's culture and period — e.g. 'Third Age 312', 'Victorian Era', '21st Century', or another setting-appropriate era label. Never include a city, country, region, or general setting label. Leave empty if no applicable era.",
    "season": "Current season — evocative, sensory, grounded in the setting. Faction names fine if relevant; individual character actions should not appear.",
    "weatherToday": "Today's weather as a physical experience. Faction names fine if relevant; individual character actions should not appear.",
    "flora": "What is growing or changing in the natural world. Faction names fine if relevant; individual character actions should not appear.",
    "fauna": "Animal activity and presence. Faction names fine if relevant; individual character actions should not appear.",
    "spiritualClimate": "Metaphysical atmosphere if applicable. Faction names fine if relevant; individual character actions should not appear. Omit if no spiritual elements.",
    "dayCount": "CYCLICAL DAY POSITION WITHIN THE CURRENT CALENDAR YEAR (integer, 1-based). Compute it from the configured month lengths and current date. It resets to 1 at New Year; it is NOT days since story start. If no date exists, default to 1."
  },
  "events": [
    {
      "title": "FORWARD-FACING only. Ask: did this already happen in chat? If YES → DELETE it.",
      "description": "What is PROJECTED to happen NEXT. Future tense. NEVER a past-tense recap of chat content.",
      "tier": "immediate|week|month|undetermined|persistent",
      "isNPC": "true if NPC-driven (character struggles, relationships, backstory, decisions — NPC name appears in title/description), false if world/player-facing (factions, festivals, environment, rumors)",
      "scheduledDate": "REQUIRED when timing is clear for ordinary timed events. Use the configured month/date or calculate the actual target cyclical 'Day #' from dayCount, wrapping at the configured year length. NEVER output arithmetic placeholders like 'Day N+1'. OMIT for vague/uncertain timing and ALWAYS omit for persistent.",
      "resolutionCondition": "REQUIRED only when tier is persistent: one concrete, observable narrative condition whose explicit occurrence resolves the ongoing state. OMIT/null for all other tiers.",
      "participants": ["CharacterName1", "CharacterName2"]
    }
  ],

  "conditions": {
    "political": "Durable macro political/institutional/faction state. Do not summarize one case, target, operative, restraining order, arrest, or investigation unless it establishes a wider institutional/faction change.",
    "social": "Durable collective social behavior/norms/community/public routines/workplaces/commerce/social-space patterns. Season/weather may explain behavior but must not dominate; do not summarize private relationships.",
    "spiritual": "Durable setting-supported metaphysical/supernatural system, pressure, faction, ritual cycle, or regional phenomenon. Do not inflate one character's aura/encounter/emotion into world-scale metaphysics.",
    "environmental": "Durable physical-world pattern/state — climate/seasonal trend, ecology, landscape, water/air, regional hazard, flora/fauna. Do not duplicate one day's weather from Current Day."
  },
  "notebook": {
    "core": {
      "unresolvedDetail": ["string", "..."],
      "promiseThreatDeadline": ["string", "..."],
      "offscreenPressure": ["string", "..."],
      "doNotForget": ["string", "..."]
    },
    "mystery": {
      "establishedFacts": ["string", "..."],
      "plantedDetails": ["string", "..."],
      "characterWhereabouts": ["string", "..."],
      "inconsistenciesFlagged": ["string", "..."],
      "currentToneAtmosphere": ["string", "..."]
    }
  },
  "secrets": [
    {
      "title": "Short descriptive label for this secret",
      "type": "character|user_pc|world|dramatic_irony|unconfirmed_suspicion",
      "secret": "Detailed explanation of what the secret IS. 1-3 sentences.",
      "whoKnows": ["Character name who knows this secret"],
      "whoDoesNotKnow": ["Character name who does NOT know this secret"],
      "evidenceShown": "What evidence has been shown in the chat so far (if any)",
      "pressureRisk": "What pressure or risk would be created if this secret were revealed",
      "revealConditions": "Under what circumstances this secret might be revealed",
      "injectionPriority": "high|normal|low",
      "triggerAnchors": ["3-7 distinctive words or short phrases unique to this secret; include specific names, objects, places, or concepts and avoid generic themes"]
    }
  ],
  "communities": [
    {
      "name": "Community or faction name — CRITICAL: Check the existing communities list above. If this community already exists under a different name, MERGE into the existing entry instead. Do NOT create duplicates.",
      "members": "Comma-separated character names",
      "summary": "Analytical portrait of power dynamics and unspoken tensions — not a plot recap. Use bullet points (•) for observations, each a specific concrete observation. Do not pad — output only as many bullets as the community genuinely warrants. An optional 1-2 sentence overview paragraph may precede the bullets."
    }
  ]
}

SECRET KNOWLEDGE INTEGRITY:
- Never place the same character in both whoKnows and whoDoesNotKnow.
- Knowledge lists must reflect what the analyzed chat already establishes. A character who personally investigated, witnessed, or discovered evidence and understood a secret's core fact belongs in whoKnows even if a finer detail remains only inferred. If needed, represent only that finer uncertain detail as an unconfirmed_suspicion; do not mark the investigator unaware of the core fact they already discovered.

Respond with valid JSON ONLY. No markdown fences. No explanation outside the JSON.`;

    return prompt;
}

// ── Parse LLM response ────────────────────────────────────────────────────

function parseBatchSynthesis(response) {
    if (!response || typeof response !== 'string') return null;

    let jsonStr = response.trim();

    // Strip markdown fences
    const fenceMatch = jsonStr.match(/```(?:json)?\s*([\s\S]*?)```/);
    if (fenceMatch) jsonStr = fenceMatch[1].trim();

    // Find outermost JSON object
    const objMatch = jsonStr.match(/\{[\s\S]*\}/);
    if (objMatch) jsonStr = objMatch[0];

    try {
        return JSON.parse(jsonStr);
    } catch (e) {
        console.warn('[NWST BatchScan] Could not parse synthesis JSON:', e);
        dlog('Raw response (first 500 chars):', response.substring(0, 500));
        return null;
    }
}

// ── Apply batch results to storage ────────────────────────────────────────

async function applyBatchResults(chatId, result) {
    if (!isActiveBatchChat(chatId)) {
        dlog('[NWST BatchScan] Refusing to apply stale batch results to a different active chat.');
        return false;
    }
    // ── Process secrets first (before notebook saves, since secrets live in notebook) ──
    if (result.secrets && Array.isArray(result.secrets) && result.secrets.length > 0) {
        const { addSecret } = await import('../data/notebook.js');
        let addedCount = 0;
        for (const secret of result.secrets) {
            try {
                await addSecret(chatId, {
                    title: secret.title || 'Untitled secret',
                    type: secret.type || 'character',
                    secret: secret.secret || '',
                    whoKnows: Array.isArray(secret.whoKnows) ? secret.whoKnows : [],
                    whoDoesNotKnow: Array.isArray(secret.whoDoesNotKnow) ? secret.whoDoesNotKnow : [],
                    evidenceShown: secret.evidenceShown || '',
                    pressureRisk: secret.pressureRisk || '',
                    revealConditions: secret.revealConditions || '',
                    injectionPriority: secret.injectionPriority || 'normal',
                    triggerAnchors: secret.triggerAnchors
                });
                addedCount++;
            } catch (err) {
                console.warn('[NWST BatchScan] Failed to add secret from synthesis:', err, secret);
            }
        }
        if (addedCount > 0) {
            dlog(`[NWST BatchScan] Seeded ${addedCount} secret(s) from synthesis.`);
        }
    }

    if (result.currentDay) {
        const { replaceCurrentDay } = await import('../data/worldState.js');

        // ── Post-process dateDisplay ──────────────────────────────
        // If the LLM put sub-date information after a pipe, split it out. Storage
        // normalization later removes any accidental city/country setting label.
        // split it into dateDisplay and dateSub. Also ensure day-of-week is present.
        if (result.currentDay.dateDisplay && typeof result.currentDay.dateDisplay === 'string') {
            const pipeIdx = result.currentDay.dateDisplay.indexOf('|');
            if (pipeIdx !== -1) {
                const before = result.currentDay.dateDisplay.substring(0, pipeIdx).trim();
                const after = result.currentDay.dateDisplay.substring(pipeIdx + 1).trim();
                result.currentDay.dateDisplay = before;
                if (!result.currentDay.dateSub || result.currentDay.dateSub.trim() === '') {
                    result.currentDay.dateSub = after;
                    dlog(`[NWST BatchScan] Extracted dateSub from dateDisplay pipe: "${result.currentDay.dateSub}"`);
                }
            }
        }

        // ── dayCount computation (CRITICAL — ALWAYS override from dateDisplay) ──
        // computeDayOfYearFromDate() parses a Gregorian month-day-year from
        // dateDisplay (even with day-of-week prefix like "Thursday, October 17th, 2024").
        // When a parseable date exists, the computed day-of-year is ALWAYS more
        // reliable than whatever the LLM guessed. Override unconditionally.
        const calCfgForCurrentDate = getCalendarConfig(chatId);
        const parsedCurrentDate = parseCurrentCalendarDate(
            result.currentDay.dateDisplay || '',
            result.currentDay.dateSub || '',
            calCfgForCurrentDate,
            false
        );
        const computedDayCount = parsedCurrentDate
            ? dayOfYearFor(parsedCurrentDate, calCfgForCurrentDate)
            : computeDayOfYearFromDate(result.currentDay.dateDisplay, calCfgForCurrentDate);
        if (computedDayCount && computedDayCount > 0) {
            const oldVal = result.currentDay.dayCount;
            result.currentDay.dayCount = computedDayCount;
            dlog(`[NWST BatchScan] dayCount SET from dateDisplay: ${oldVal ?? 'none'} → ${computedDayCount} (from "${result.currentDay.dateDisplay}")`);
        } else {
            // Normalize dayCount to integer (LLM may output string, null, etc.)
            const rawDayCount = result.currentDay.dayCount;
            let parsedDayCount = (typeof rawDayCount === 'number' && !Number.isNaN(rawDayCount))
                ? Math.floor(rawDayCount)
                : (typeof rawDayCount === 'string' ? parseInt(rawDayCount, 10) : NaN);
            if (Number.isNaN(parsedDayCount) || parsedDayCount <= 0) {
                // No parseable date and no valid dayCount from LLM — fallback to existing storage or default
                const { getCurrentDay } = await import('../data/worldState.js');
                const existingDay = getCurrentDay(chatId);
                if (existingDay?.dayCount && existingDay.dayCount > 0) {
                    result.currentDay.dayCount = existingDay.dayCount;
                    dlog(`[NWST BatchScan] Preserved existing dayCount: ${result.currentDay.dayCount}`);
                } else {
                    result.currentDay.dayCount = 1;
                    dlog(`[NWST BatchScan] Set default dayCount: 1`);
                }
            }
            else {
                result.currentDay.dayCount = parsedDayCount;
            }
        }

        // ── Normalize season ──────────────────────────────────────
        // Strip verbose descriptions (e.g. "Spring — the chill of autumn lingers") to prevent
        // substring matching in getMoonPhenomena() which does season.includes('autumn').
        if (result.currentDay.season && typeof result.currentDay.season === 'string') {
            const seasonText = result.currentDay.season.trim();
            if (seasonText.split(' ').length > 3 || /[,;.—]/.test(seasonText)) {
                const seasonWords = ['spring', 'summer', 'autumn', 'fall', 'winter'];
                const lower = seasonText.toLowerCase();
                const foundSeason = seasonWords.find(sw => {
                    const regex = new RegExp(`\\b${sw}\\b`, 'i');
                    return regex.test(lower);
                });
                if (foundSeason) {
                    result.currentDay.season = foundSeason.charAt(0).toUpperCase() + foundSeason.slice(1);
                    dlog(`[NWST BatchScan] Normalized season from verbose description to "${result.currentDay.season}"`);
                } else {
                    const firstSentence = seasonText.split(/[.\n;]/)[0].trim();
                    result.currentDay.season = firstSentence;
                    dlog(`[NWST BatchScan] Trimmed season to first segment: "${result.currentDay.season.substring(0, 60)}"`);
                }
            }
        }

        // ── Override season with configured value ────────────────────
        // When the seasonal engine is active (mode 'auto' or 'static'), the
        // computed season OVERRIDES whatever the LLM wrote for the season field
        // (after basic normalization). The LLM writes evocative prose *about*
        // that season — the engine is the authority. This ensures custom season
        // names (e.g. "Springtide") appear in the Current Day display instead of
        // the LLM's default English name (e.g. "Spring").
        // ── Starting Date + elapsed story duration ────────────────────
        // Starting Date is the story-duration baseline, not the calendar clock.
        // If the scan already produced a parseable current date, keep it. If no
        // current date can be parsed and the player supplied a Starting Date,
        // use that Starting Date as the initial current date. elapsedStoryDays
        // begins at 0 on the Starting Date and is derived from configured
        // calendar arithmetic when the current date is later.
        {
            const { saveCalendarConfig } = await import('../data/worldState.js');
            const calCfg = getCalendarConfig(chatId);
            const userAnchor = getStartDate(chatId);
            let currentParsed = parseCurrentCalendarDate(
                result.currentDay.dateDisplay || '',
                result.currentDay.dateSub || '',
                calCfg,
                false
            );

            if (userAnchor && userAnchor.source === 'user') {
                if (!currentParsed) {
                    try {
                        const anchorDayCount = dayOfYearFor(userAnchor, calCfg);
                        const det = computeDeterministicDate(userAnchor, anchorDayCount, anchorDayCount, calCfg);
                        result.currentDay.dayCount = anchorDayCount;
                        result.currentDay.dateDisplay = det.dateDisplay;
                        const codeEraWins = calCfg.enabled && (calCfg.eraName || '').trim();
                        const llmEra = (typeof result.currentDay.dateSub === 'string') ? result.currentDay.dateSub.trim() : '';
                        result.currentDay.dateSub = codeEraWins ? (det.eraSub || '') : (llmEra || det.eraSub || '');
                        currentParsed = { year: userAnchor.year, month: userAnchor.month, day: userAnchor.day };
                    } catch (err) {
                        console.warn('[NWST BatchScan] Could not initialize Current Day from Starting Date:', err);
                    }
                }

                if (!calCfg.enabled && Array.isArray(calCfg.weekDays) && calCfg.weekDays.length === 7) {
                    const anchorDayCount = dayOfYearFor(userAnchor, calCfg);
                    calCfg.startWeekday = startWeekdayForAnchor(userAnchor, anchorDayCount, 7);
                    await saveCalendarConfig(chatId, calCfg);
                }

                if (currentParsed) {
                    result.currentDay.dayCount = dayOfYearFor(currentParsed, calCfg);
                    const elapsed = daysBetweenCalendarDates(userAnchor, currentParsed, calCfg);
                    result.currentDay.elapsedStoryDays = Number.isInteger(elapsed) && elapsed >= 0 ? elapsed : 0;
                } else {
                    result.currentDay.elapsedStoryDays = 0;
                }
            } else {
                result.currentDay.elapsedStoryDays = 0;
                // Preserve the existing Gregorian convenience: if no Starting
                // Date exists, the scanned current date may seed one as a
                // correctable baseline. This does not drive the calendar.
                if (!userAnchor && !calCfg.enabled && currentParsed) {
                    const anchorDayCount = dayOfYearFor(currentParsed, calCfg);
                    await saveStartDate(chatId, { ...currentParsed, anchorDayCount, source: 'scan', locked: false });
                    dlog(`[NWST BatchScan] Starting Date backfilled from scan: ${currentParsed.year}-${currentParsed.month}-${currentParsed.day} (elapsed story days 0)`);
                }
            }
        }

        // Player-pinned era (real-world calendars): the pin was set before
        // warmup, so it beats whatever the scan concluded.
        {
            const calCfgPin = getCalendarConfig(chatId);
            if (!calCfgPin.enabled) {
                const pin = getEraPin(chatId);
                if (pin) result.currentDay.dateSub = pin;
            }
        }

        if (result.currentDay.dayCount > 0) {
            const seasonConfig = getSeasonConfig(chatId);
            const calCfg = getCalendarConfig(chatId);
            const computedSeason = computeSeason(result.currentDay.dayCount, seasonConfig);
            if (computedSeason !== null && computedSeason !== undefined) {
                result.currentDay.season = computedSeason;
                dlog(`[NWST BatchScan] Overrode season with configured value: "${computedSeason}"`);
            }
        }

        await replaceCurrentDay(chatId, result.currentDay);
        nwstToast('Current Day block generated.', 'info');

        // If real-world holidays were enabled before warmup, the scan may be
        // the first moment NWST has a parseable story year. Seed the cache now;
        // failures stay uncached and will retry on future day advancement.
        try {
            const holidayResult = await ensureNagerHolidayCacheForCurrentWindow(chatId);
            if (!holidayResult.ok && holidayResult.failedYears?.length) {
                nwstToast(`Nager.Date holiday fetch failed for ${holidayResult.failedYears.join(', ')}. NWST will retry when the story date advances. Check F12 for details.`, 'error');
            }
        } catch (holidayErr) {
            console.error('[NWST BatchScan] Nager.Date holiday refresh failed:', holidayErr);
        }
    }

    if (result.events && Array.isArray(result.events)) {
        const { addEvent, getActivePersistentEvents, getTrackedEvents, MAX_ACTIVE_PERSISTENT_EVENTS } = await import('../data/events.js');
        const participantResult = await completeEventParticipants(chatId, result.events, {
            communities: Array.isArray(result.communities) ? result.communities : [],
            notebook: result.notebook || null,
            secrets: Array.isArray(result.secrets) ? result.secrets : [],
            reviewAll: true
        });
        result.events = participantResult.events;
        if (participantResult.invalidNPC.length) {
            for (const unresolved of participantResult.invalidNPC) {
                console.warn('[NWST BatchScan] Preserving NPC event that still needs participant review:', unresolved);
            }
        }

        // Persistent proposals are deliberately NOT auto-committed by Batch Scan.
        // They have their own max-3 pool and require player approval because a
        // mistaken durable tracker can influence the story for a long time.
        const persistentCandidates = result.events
            .filter(event => event?.tier === 'persistent')
            .map(event => ({
                ...event,
                title: String(event?.title || '').trim(),
                description: String(event?.description || '').trim(),
                tier: 'persistent',
                scheduledDate: null,
                resolutionCondition: String(event?.resolutionCondition || '').replace(/\s+/g, ' ').trim().slice(0, 600),
                participants: Array.isArray(event?.participants) ? event.participants : [],
                status: 'pending',
                origin: event?.origin || 'generated',
                npcOrigin: event?.isNPC ? (event?.npcOrigin || 'generated') : null,
            }))
            .filter(event => event.title && event.description && event.resolutionCondition)
            .slice(0, 2);

        if (persistentCandidates.length > 0) {
            const pending = getChatData(chatId, 'pendingEvents') || [];
            const activePersistent = getActivePersistentEvents(chatId).length;
            const pendingPersistent = pending.filter(event => event?.tier === 'persistent').length;
            let persistentSlots = Math.max(0, MAX_ACTIVE_PERSISTENT_EVENTS - activePersistent - pendingPersistent);
            const existingTitles = new Set([
                ...getTrackedEvents(chatId).map(event => String(event?.title || '').toLowerCase().trim()),
                ...(result.events || []).filter(event => event?.tier !== 'persistent').map(event => String(event?.title || '').toLowerCase().trim()),
                ...pending.map(event => String(event?.title || '').toLowerCase().trim()),
            ].filter(Boolean));

            for (const event of persistentCandidates) {
                if (persistentSlots <= 0) break;
                const key = event.title.toLowerCase();
                if (existingTitles.has(key)) continue;
                pending.push({
                    ...event,
                    id: `pending_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
                    proposedAt: Date.now(),
                });
                existingTitles.add(key);
                persistentSlots--;
            }
            await setChatData(chatId, 'pendingEvents', pending.slice(-100));
        }

        // Category-aware caps per ordinary tier (generous for initial seed):
        //   Detected NPC events  — no cap (facts from chat)
        //   Generated NPC events — max 5 per tier
        //   World events         — max 5 per tier
        // Persistent is excluded because it was staged above for review.
        const ordinaryEvents = result.events.filter(event => event?.tier !== 'persistent');
        const batchCounts = {};
        const cappedEvents = ordinaryEvents.filter(ev => {
            const tier = ev.tier || 'undetermined';
            if (!batchCounts[tier]) batchCounts[tier] = { detected_npc: 0, generated_npc: 0, world: 0 };
            const tc = batchCounts[tier];

            if (ev.isNPC && ev.npcOrigin === 'detected') {
                return true;
            } else if (ev.isNPC) {
                if (tc.generated_npc >= 5) return false;
                tc.generated_npc++;
                return true;
            } else {
                if (tc.world >= 5) return false;
                tc.world++;
                return true;
            }
        });

        // Respect active pool cap for generated ordinary events.
        // EXCEPTION: detected NPC events (explicit plans from chat) bypass it.
        const { getMaxActiveEvents } = await import('../settings.js');
        const poolCap = getMaxActiveEvents();
        let poolUsed = 0;
        let unresolvedParticipantCount = 0;

        for (const event of cappedEvents) {
            const isDetected = event.isNPC && event.npcOrigin === 'detected';
            if (!isDetected && poolUsed >= poolCap) {
                dlog(`[NWST BatchScan] Event pool cap (${poolCap}) reached — skipping generated event: "${event.title}"`);
                continue;
            }

            await addEvent(chatId, {
                ...event,
                status: 'pending',
                origin: isDetected ? 'detected' : 'generated',
                isNPC: event.isNPC || false,
                npcOrigin: event.isNPC ? (event.npcOrigin || 'generated') : null
            });

            if (!isDetected) poolUsed++;
            if (event.isNPC && (!Array.isArray(event.participants) || event.participants.length === 0)) unresolvedParticipantCount++;
        }
        if (unresolvedParticipantCount > 0) {
            nwstToast(`${unresolvedParticipantCount} NPC event(s) failed to generate with a named participant. They were preserved; review them in Events.`, 'warning');
        } else {
            nwstToast('Events complete.', 'info');
        }
    }

    if (result.conditions) {
        const { updateConditionContent } = await import('../data/worldState.js');
        for (const [key, content] of Object.entries(result.conditions)) {
            if (content && typeof content === 'string' && content.trim()) {
                await updateConditionContent(chatId, key, content.trim());
            }
        }
        nwstToast('World conditions complete.', 'info');
    }

    if (result.notebook) {
        // DIAGNOSTIC: Log notebook structure before save
        dlog(`[NWST BatchScan] DIAG: result.notebook has keys: [${Object.keys(result.notebook).join(', ')}], has secrets: ${'secrets' in result.notebook}`);
        // Check whether secrets from result.secrets were already added to metadata
        try {
            const { getNotebook } = await import('../data/notebook.js');
            const existingBeforeOverwrite = getNotebook(chatId);
            dlog(`[NWST BatchScan] DIAG: existing notebook before saveNotebook — secrets count: ${existingBeforeOverwrite.secrets?.length ?? 'N/A'}`);
            dlog(`[NWST BatchScan] DIAG: existing core.unresolvedDetail count: ${existingBeforeOverwrite.core?.unresolvedDetail?.length ?? 'N/A'}`);
        } catch (e) { /* non-fatal */ }

        // ── Validate & normalize notebook fields: ensure string[] fields are arrays, not raw strings ──
        // LLMs sometimes return "currentToneAtmosphere": "string" instead of ["string"],
        // which causes bullet rendering to iterate characters instead of array items.
        const ARRAY_FIELDS = ['unresolvedDetail', 'promiseThreatDeadline', 'offscreenPressure', 'doNotForget',
            'establishedFacts', 'plantedDetails', 'characterWhereabouts', 'inconsistenciesFlagged', 'currentToneAtmosphere'];
        let normalized = 0;
        for (const section of ['core', 'mystery']) {
            if (result.notebook[section]) {
                for (const field of ARRAY_FIELDS) {
                    const val = result.notebook[section][field];
                    if (typeof val === 'string') {
                        result.notebook[section][field] = [val];
                        normalized++;
                    }
                }
            }
        }
        if (normalized > 0) {
            dlog(`[NWST BatchScan] Normalized ${normalized} string fields to arrays in notebook`);
        }

        const { getNotebook, saveNotebook } = await import('../data/notebook.js');
        const existingNotebook = getNotebook(chatId);
        const notebookToSave = {
            ...result.notebook,
            // Batch Scan owns Core/Mystery seeding. Preserve the two private
            // ledgers that are maintained by their own dedicated systems.
            secrets: existingNotebook.secrets || [],
            hiddenIntentions: existingNotebook.hiddenIntentions || []
        };
        dlog(`[NWST BatchScan] DIAG: About to saveNotebook — preserving ${notebookToSave.secrets.length} existing secret(s), core keys: ${Object.keys(notebookToSave.core || {}).join(', ')}`);
        await saveNotebook(chatId, notebookToSave);
        // Verify after save
        try {
            const afterOverwrite = getNotebook(chatId);
            dlog(`[NWST BatchScan] DIAG: after saveNotebook — secrets count: ${afterOverwrite.secrets?.length ?? 'N/A'}, core.unresolvedDetail count: ${afterOverwrite.core?.unresolvedDetail?.length ?? 'N/A'}`);
        } catch (e) { /* non-fatal */ }
        nwstToast('Notebook seeded.', 'info');
    }

    if (result.communities && Array.isArray(result.communities)) {
        const { addCommunity } = await import('../data/communities.js');
        for (const com of result.communities) {
            if (com.name) await addCommunity(chatId, com);
        }
        nwstToast('Communities complete.', 'info');
    }

    // Save a post-batch-scan snapshot
    try {
        const { getWorldState: getWS, saveSnapshot: saveSnap } = await import('../data/worldState.js');
        const { getAllEvents: getEvts } = await import('../data/events.js');
        const { getNotebook: getNb } = await import('../data/notebook.js');
        await saveSnap(chatId, 'batch_scan', getWS(chatId), getEvts(chatId), getNb(chatId));
    } catch (e) {
        console.warn('[NWST BatchScan] Post-scan snapshot failed (non-fatal):', e);
    }

    // Seed the 7-day forecast via Day Advancement LLM
    if (!isActiveBatchChat(chatId)) {
        dlog('[NWST BatchScan] Active chat changed before forecast seeding; stopping stale batch apply.');
        return false;
    }
    nwstToast('Generating initial 7-day forecast...', 'info');
    try {
        await regenerateForecast();
        nwstToast('7-day forecast complete.', 'info');
    } catch (forecastErr) {
        console.warn('[NWST BatchScan] Forecast generation failed (non-fatal):', forecastErr);
        nwstToast('Forecast generation skipped. Use the Regen button on the Home tab to try again.', 'warning');
    }

    // Events are already complete — the batch synthesis prompt above was instructed to generate
    // BOTH detected events (from chat analysis) AND world-level events (from setting/conditions/season)
    // in a SINGLE pass. No separate world event generation call is needed.
    dlog('[NWST BatchScan] Events generated in single synthesis pass (no separate world event call).');
    return isActiveBatchChat(chatId);
}

// ── Loading UI ─────────────────────────────────────────────────────────────

function showBatchScanLoading(show) {
    const spinner = document.getElementById('nwst-batchScan-spinner');
    const btn = document.getElementById('nwst-setting-batchScan');
    if (spinner) spinner.style.display = show ? 'inline-block' : 'none';
    if (btn) {
        btn.disabled = show;
        btn.textContent = show ? 'Scanning...' : 'Run batch scan';
    }
}

// ── Event Participant Review (LLM-powered) ─────────────────────────────────

/**
 * Use the Planning LLM to review all events and add participants where missing.
 * Called by the debug button in the Events tab.
 *
 * For each event that has an empty or missing participants array, the LLM
 * analyzes the event title and description and determines which characters
 * are involved, then updates the event in-place.
 *
 * @param {string} chatId
 * @returns {Promise<{reviewed: number, updated: number}>}
 */
export async function reviewEventParticipants(chatId) {
    if (!chatId || !isActiveBatchChat(chatId)) return { reviewed: 0, updated: 0, invalidNPC: 0 };
    const { getAllEvents } = await import('../data/events.js');
    const events = getAllEvents(chatId);
    if (!events?.length) return { reviewed: 0, updated: 0, invalidNPC: 0 };

    const expectedEvents = JSON.parse(JSON.stringify(events));
    const before = new Map(events.map(event => [event.id, JSON.stringify(event.participants || [])]));
    const result = await completeEventParticipants(chatId, events, { reviewAll: true });
    if (!isActiveBatchChat(chatId)) return { reviewed: events.length, updated: 0, invalidNPC: result.invalidNPC.length };

    let updated = 0;
    for (const event of result.events) {
        if (before.get(event.id) !== JSON.stringify(event.participants || [])) updated++;
    }
    if (updated > 0) await setAllChatData(chatId, { events: result.events }, { events: expectedEvents });

    return { reviewed: events.length, updated, invalidNPC: result.invalidNPC.length };
}
