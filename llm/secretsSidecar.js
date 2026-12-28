import { captureRumorReader, recordText } from './rumorReader.js?v=1.4.7';
/* eslint-disable */
// =============================================================================
// NWST Secrets Sidecar — llm/secretsSidecar.js
// =============================================================================
// The comprehension layer for the prose-based secrets engine.
//
// WHAT IT DOES:
//   Runs on its own cadence (default every 10 messages) via a cheap, dedicated
//   connection profile (Mistral-Nemo, Haiku, a local 8B — NOT the heavy
//   Narrative Consistency model). It reads recent prose and returns a small
//   structured object describing the scene, which the JS scoring engine then
//   consumes to decide which secrets to inject.
//
// WHY IT EXISTS:
//   Pure JS prose-scanning (via aliasRegistry.scanProse) reliably detects
//   characters NAMED in the prose. It cannot resolve pronouns ("he watched
//   for six paragraphs"), recognize scene TYPE (cutaway vs player-present),
//   or detect active narrative PRESSURE (is this a surveillance scene?).
//   Those are semantic judgments only an LLM can make. The sidecar fills
//   exactly that gap — nothing more.
//
// WHAT IT RETURNS (cached in chatMetadata, consumed by the scoring engine):
//   {
//     charactersPresent: ["alden", "mira"],   // canonical IDs, pronouns resolved
//     sceneType: "npc_cutaway",                   // player_present|npc_cutaway|surveillance|faction|mixed
//     activePressures: ["alden_surveillance"],   // free-text pressure tags
//     sceneSummary: "Alden and Mira observe...", // one-line Qvink-style
//     analyzedAtMessageIndex: 142                  // for staleness tracking
//   }
//
// IT DOES NOT decide injection. It only produces scene comprehension.
// =============================================================================

import { getChatId } from '../utils.js?v=1.4.7';
import { resolveProfile, generateWithProfile } from './connections.js?v=1.4.7';
import { LLM_TOKEN_BUDGETS } from './tokenBudgets.js?v=1.4.7';
import { isEnabled, isPaused, getSidecarScanRange } from '../settings.js?v=1.4.7';
import { getAllSecrets } from '../data/notebook.js?v=1.4.7';
import { buildAliasRegistry } from '../data/aliasRegistry.js?v=1.4.7';
import { getUserCharacterIdentity } from '../data/secretsMeta.js?v=1.4.7';
import { dlog } from '../lib/debug.js?v=1.4.7';
import { getChatData, setChatData } from '../data/storage.js?v=1.4.7';
import { isNarrativeChatMessage } from './detectedEventValidation.js?v=1.4.7';

let sidecarInFlight = false;

// ── Sidecar system prompt ─────────────────────────────────────────────────

const SIDECAR_SYSTEM_PROMPT = `You are a scene analyzer for a roleplay's hidden-knowledge tracking system. You read recent prose and produce a compact structured analysis. You do NOT write story or make decisions — you only describe what the scene IS.

You will receive:
- Recent prose messages
- A roster of known character canonical IDs and their display names
- A short list of the narrative pressures being tracked (from secrets)

Produce a JSON object with these fields:
{
  "charactersPresent": [],   // canonical IDs of characters ACTUALLY present and acting in the scene, including those referred to only by pronoun. Resolve pronouns to the character they refer to. Use ONLY canonical IDs from the provided roster.
  "sceneType": "",            // one of: "player_present" (the user's character is in the scene), "npc_cutaway" (scene among NPCs with the user's character absent), "surveillance" (someone is watching/monitoring another), "faction" (group/organization politics or planning), "mixed"
  "activePressures": [],      // short free-text tags for narrative pressures live in THIS scene, drawn from the tracked-pressures list when they apply (e.g. "surveillance", "jealousy", "stalking", "faction_scheming"). Only include pressures actually active in the prose.
  "sceneSummary": ""          // ONE sentence, Qvink-style: who is doing what to whom. Factual, terse, no flourish.
}

RULES FOR charactersPresent (read carefully — this is the most error-prone field):
- Include ONLY characters who are physically in the scene and speaking, acting, or being acted upon RIGHT NOW.
- Use canonical IDs from the roster exactly. If someone acts but isn't in the roster, omit them.
- Resolve pronouns: if "he"/"she"/"they" clearly refers to a rostered character acting across several lines, include that character.
- DO NOT include a character who is only:
  * mentioned in passing ("she thought about Alden") — that is a thought, not presence
  * named inside an in-world document the characters are reading (a surveillance report, an order record, a text message, a file, an email, a database result, a printout) — being NAMED IN DATA is not being PRESENT
  * referenced as absent, remembered, or discussed but not there
- Organizations, teams, and groups (e.g. a syndicate, a "surveillance team", a "staff") are NOT characters — do not put them in charactersPresent. They belong in sceneType reasoning only.
- Be conservative. If you are unsure whether someone is actually present or just mentioned, LEAVE THEM OUT. A short, correct list is far better than a long, polluted one. Most scenes have 1-4 characters actually present.

OTHER RULES:
- sceneType: if the user's character (provided separately) is absent and only NPCs act, it's "npc_cutaway" (or "surveillance"/"faction" if those fit better).
- activePressures: only pressures actually active in the prose right now.
- Output ONLY the JSON object. No markdown fences, no explanation.`;

// ── Build the sidecar user prompt ─────────────────────────────────────────

function buildSidecarPrompt(recentMessages, registry, secrets, userIdentity) {
    let prompt = '';

    // Roster of canonical entities
    prompt += '=== CHARACTER ROSTER (canonical ID → display name) ===\n';
    const entities = registry.allEntities();
    for (const e of entities) {
        prompt += `  ${e.canonical} → ${e.display}\n`;
    }
    prompt += '\n';

    // User / player character identity — lets the analyzer reliably map the
    // [USER/PC] prose to a roster entity and distinguish the player from NPCs.
    if (userIdentity && (userIdentity.name || (userIdentity.aliases && userIdentity.aliases.length))) {
        prompt += '=== USER / PLAYER CHARACTER IDENTITY ===\n';
        prompt += `Name: ${userIdentity.name || '(not configured)'}\n`;
        prompt += `Aliases: ${(userIdentity.aliases || []).join(', ') || '(none)'}\n`;
        prompt += 'The [USER/PC] prose below is authored by/for this character. Treat them as present unless the prose clearly indicates otherwise.\n\n';
    }

    // Tracked pressures from secret titles/pressureRisk
    prompt += '=== TRACKED NARRATIVE PRESSURES (from secrets) ===\n';
    for (const s of secrets) {
        const tag = s.title || '(untitled)';
        const risk = s.pressureRisk ? ` — ${s.pressureRisk}` : '';
        prompt += `  • ${tag}${risk}\n`;
    }
    prompt += '\n';

    // Recent prose
    prompt += '=== RECENT PROSE ===\n';
    for (const msg of recentMessages) {
        // We deliberately do NOT label by msg.name (it's the card title and
        // misleading). We pass raw prose so the analyzer judges from content.
        const speaker = msg.is_user ? '[USER/PC]' : '[NARRATION]';
        prompt += `${speaker}: ${msg.mes}\n\n`;
    }

    prompt += 'Analyze the scene and output the JSON object.';
    return prompt;
}

// ── Get recent messages (prose only, visibility-respecting) ───────────────

function getRecentProseMessages(count = 5) {
    try {
        const ctx = SillyTavern.getContext();
        const chat = (ctx.chat || []).filter(isNarrativeChatMessage);
        return chat.slice(Math.max(0, chat.length - Math.max(1, Number(count) || 5)));
    } catch (e) {
        return [];
    }
}

function currentNarrativeMessageCount() {
    try {
        return (SillyTavern.getContext().chat || []).filter(isNarrativeChatMessage).length;
    } catch (_) {
        return 0;
    }
}

/**
 * Scene-sidecar presence is only safe while its analyzed window still overlaps
 * the current prose window. At an age exactly equal to the scan range there is
 * zero overlap, so the cache is stale (strict `<`, not `<=`). New builds stamp
 * narrative-message count directly; legacy states fall back to raw chat length.
 */
export function sidecarFreshness(sidecar, { rawCount = 0, narrativeCount = 0, scanRange = 5 } = {}) {
    if (!sidecar || typeof sidecar !== 'object') return { fresh: false, presenceFresh: false, age: null, basis: 'none' };
    const windowSize = Math.max(1, Number(sidecar.scanRange || scanRange) || 5);
    const analyzedNarrative = Number(sidecar.analyzedAtNarrativeMessageCount);
    if (Number.isFinite(analyzedNarrative) && analyzedNarrative >= 0) {
        const age = Math.max(0, Number(narrativeCount || 0) - analyzedNarrative);
        return { fresh: age < windowSize, presenceFresh: age === 0, age, basis: 'narrative' };
    }
    const analyzedRaw = Number(sidecar.analyzedAtMessageIndex);
    if (Number.isFinite(analyzedRaw) && analyzedRaw >= 0) {
        const age = Math.max(0, Number(rawCount || 0) - analyzedRaw);
        return { fresh: age < windowSize, presenceFresh: age === 0, age, basis: 'raw-legacy' };
    }
    return { fresh: false, presenceFresh: false, age: null, basis: 'unstamped' };
}

// ── Parse sidecar JSON response ───────────────────────────────────────────

function parseSidecarResponse(response, registry) {
    if (!response) return null;
    try {
        // Strip markdown fences if the model added them despite instructions
        let cleaned = response.trim()
            .replace(/^```(?:json)?\s*/i, '')
            .replace(/\s*```$/i, '')
            .trim();

        const parsed = JSON.parse(cleaned);

        // Validate and canonicalize charactersPresent against the registry.
        // Safety net: drop anything that resolves to a group/organization —
        // those are never "characters present" even if the model lists them.
        const validChars = [];
        if (Array.isArray(parsed.charactersPresent)) {
            for (const c of parsed.charactersPresent) {
                const resolved = registry.resolve(c);
                if (!resolved) continue;
                if (registry.isGroup && registry.isGroup(resolved)) continue;
                validChars.push(resolved);
            }
        }

        return {
            charactersPresent: Array.from(new Set(validChars)),
            sceneType: typeof parsed.sceneType === 'string' ? parsed.sceneType : 'mixed',
            activePressures: Array.isArray(parsed.activePressures)
                ? parsed.activePressures.filter(p => typeof p === 'string') : [],
            sceneSummary: typeof parsed.sceneSummary === 'string' ? parsed.sceneSummary : ''
        };
    } catch (e) {
        dlog('[NWST SecretsSidecar] Failed to parse response as JSON:', e);
        return null;
    }
}

// ── State persistence (the latest scene read) ─────────────────────────────

export function getSidecarState(chatId) {
    if (!chatId) chatId = getChatId();
    if (!chatId) return null;
    return getChatData(chatId, 'secretsSidecarState');
}

async function saveSidecarState(chatId, state, validate = null) {
    if (!chatId) chatId = getChatId();
    if (!chatId) return;
    try {
        await setChatData(chatId, 'secretsSidecarState', state, validate);
        return true;
    } catch (e) {
        dlog('[NWST SecretsSidecar] Failed to save state:', e);
        return false;
    }
}

// ── Main sidecar run ──────────────────────────────────────────────────────

/**
 * Run the secrets sidecar: analyze the current scene and cache the result.
 * Called on the sidecar cadence by the scanner. Requires the secretsSidecarLLM
 * profile. Skips silently (cheap) if no secrets exist or no profile is set.
 *
 * @returns {Promise<object|null>} The scene analysis, or null if skipped/failed
 */
export async function runSecretsSidecar() {
    if (!isEnabled() || isPaused()) return null;
    if (sidecarInFlight) {
        dlog('[NWST SecretsSidecar] A scene analysis is already running; duplicate call skipped.');
        return null;
    }

    const chatId = getChatId();
    if (!chatId) return null;

    // No secrets → nothing to analyze, don't spend an API call
    const secrets = getAllSecrets(chatId);
    if (!secrets || secrets.length === 0) {
        dlog('[NWST SecretsSidecar] No secrets — skipping sidecar.');
        return null;
    }

    const profile = resolveProfile('secretsSidecarLLM');
    if (!profile) {
        dlog('[NWST SecretsSidecar] No Secrets Sidecar profile configured — skipping.');
        return null;
    }

    sidecarInFlight = true;
    try {
        const reader = captureRumorReader(chatId);
        const registry = buildAliasRegistry(chatId);
        const scanRange = Math.max(1, parseInt(getSidecarScanRange(), 10) || 5);
        const recentMessages = getRecentProseMessages(scanRange);
        if (recentMessages.length === 0) return null;

        const windowBaseline = JSON.stringify(recentMessages);
        const rawCount = (SillyTavern.getContext().chat || []).length;
        const valid = () => reader.validate() && (SillyTavern.getContext().chat || []).length === rawCount
            && JSON.stringify(getRecentProseMessages(scanRange)) === windowBaseline;
        const userPrompt = buildSidecarPrompt(recentMessages, registry, secrets, getUserCharacterIdentity(chatId));
        const messages = [
            { role: 'system', content: SIDECAR_SYSTEM_PROMPT },
            { role: 'user', content: userPrompt + reader.prompt(userPrompt) }
        ];

        dlog(`[NWST SecretsSidecar] Running scene analysis on last ${recentMessages.length}/${scanRange} prose messages...`);
        const response = await generateWithProfile(profile, messages, { maxTokens: LLM_TOKEN_BUDGETS.MEDIUM, validateBeforeSend: valid });
        if (!valid()) {
            dlog('[NWST SecretsSidecar] Active chat changed during analysis; discarding stale sidecar result.');
            return null;
        }
        if (!response) return null;

        const analysis = parseSidecarResponse(response, registry);
        if (!analysis) return null;
        // Presence and scene classification are often expressed separately
        // from the allegation. Treat a related scene analysis as one unit.
        if (!reader.allow(recordText(analysis))) { reader.report(); return null; }

        // Stamp both raw and narrative counts. Presence freshness is based on
        // narrative overlap so utility/system messages cannot extend a stale
        // semantic scene read. Keep the raw stamp for legacy/debug continuity.
        const ctx = SillyTavern.getContext();
        analysis.analyzedAtMessageIndex = (ctx.chat || []).length;
        analysis.analyzedAtNarrativeMessageCount = currentNarrativeMessageCount();
        analysis.scanRange = scanRange;
        analysis.messagesAnalyzed = recentMessages.length;
        analysis.messageRangeStart = Math.max(1, analysis.analyzedAtMessageIndex - recentMessages.length + 1);
        analysis.messageRangeEnd = analysis.analyzedAtMessageIndex;

        if (!await saveSidecarState(chatId, analysis, valid)) return null;
        dlog('[NWST SecretsSidecar] Scene analysis complete:', analysis);

        return analysis;
    } catch (err) {
        console.error('[NWST SecretsSidecar] Sidecar failed:', err);
        return null;
    } finally {
        sidecarInFlight = false;
    }
}

/**
 * Get the best-available scene context for scoring.
 * Combines the cached sidecar analysis (semantic layer) with a fresh pure-JS
 * prose scan (reliable named-entity layer). If the sidecar has never run, the
 * JS scan alone still provides character presence — degraded but functional.
 *
 * @param {string} chatId
 * @returns {object} sceneContext
 */
export function getSceneContext(chatId) {
    if (!chatId) chatId = getChatId();

    const registry = buildAliasRegistry(chatId);
    const scanRange = Math.max(1, parseInt(getSidecarScanRange(), 10) || 5);
    const userIdentity = getUserCharacterIdentity(chatId);
    const userCanonical = userIdentity.name ? registry.resolve(userIdentity.name) : null;

    // Always run the cheap JS prose scan on the most recent messages.
    // User/PC identity is the only non-prose exception: if a recent user message
    // exists and a PC identity is configured, add it explicitly so first-person
    // user prose still counts as the PC being present.
    const recentMessages = getRecentProseMessages(scanRange);
    const jsDetected = new Set();
    let userMessagePresent = false;
    for (const msg of recentMessages) {
        if (msg.is_user) userMessagePresent = true;
        for (const c of registry.scanProse(msg.mes || '')) {
            jsDetected.add(c);
        }
    }
    if (userMessagePresent && userCanonical) jsDetected.add(userCanonical);

    // Layer the cached sidecar analysis on top (if present)
    const sidecar = getSidecarState(chatId);

    let charactersPresent = Array.from(jsDetected);
    let sceneType = 'unknown';
    let activePressures = [];
    let sceneSummary = '';
    let sidecarFresh = false;
    let sidecarPresenceFresh = false;

    if (sidecar) {
        // Staleness: only trust semantic sidecar output while it is fresh.
        // Stale sceneType/pressures/characters can otherwise haunt later scenes.
        try {
            const ctx = SillyTavern.getContext();
            const freshnessWindow = Math.max(1, parseInt(getSidecarScanRange(), 10) || 5);
            const freshness = sidecarFreshness(sidecar, {
                rawCount: (ctx.chat || []).length,
                narrativeCount: currentNarrativeMessageCount(),
                scanRange: freshnessWindow
            });
            sidecarFresh = freshness.fresh;
            sidecarPresenceFresh = freshness.presenceFresh;
        } catch (e) { /* default false */ }

        if (sidecarFresh) {
            // Semantic scene type/pressure data may remain useful while the
            // windows overlap, but character presence becomes stale as soon as
            // any newer narrative message exists. Otherwise an old cast can
            // suppress the current scene for several turns.
            if (sidecarPresenceFresh) {
                const sidecarChars = new Set(sidecar.charactersPresent || []);
                if (userMessagePresent && userCanonical) sidecarChars.add(userCanonical);
                charactersPresent = Array.from(sidecarChars);
            }
            sceneType = sidecar.sceneType || 'unknown';
            activePressures = sidecar.activePressures || [];
            sceneSummary = sidecar.sceneSummary || '';
        }
    }

    return {
        charactersPresent,        // canonical IDs
        groupsPresent: charactersPresent.filter(c => registry.isGroup?.(c)),
        userCharacter: userCanonical,
        isPlayerPresent: !!(userCanonical && charactersPresent.includes(userCanonical)),
        sceneType,
        activePressures,
        sceneSummary,
        sidecarFresh,             // semantic sidecar overlap
        sidecarPresenceFresh,     // true only when the sidecar includes the latest narrative message
        sidecarAge: (() => {
            try {
                return sidecarFreshness(sidecar, {
                    rawCount: (SillyTavern.getContext().chat || []).length,
                    narrativeCount: currentNarrativeMessageCount(),
                    scanRange: Math.max(1, parseInt(getSidecarScanRange(), 10) || 5)
                }).age;
            } catch (_) { return null; }
        })(),
        sidecarScanRange: Math.max(1, parseInt(getSidecarScanRange(), 10) || 5),
        recentMessageCount: recentMessages.length,
        recentText: recentMessages.map(m => m.mes || '').join('\\n'),
        currentText: recentMessages.slice(-2).map(m => m.mes || '').join('\\n'),
        registry                  // pass through so scoring can resolve names
    };
}
