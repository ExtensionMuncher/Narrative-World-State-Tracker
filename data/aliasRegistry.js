/* eslint-disable */
// =============================================================================
// NWST Alias Registry — data/aliasRegistry.js
// =============================================================================
// Resolves the many ways a character/entity can be named in prose down to a
// single canonical ID. This is the foundation of the prose-based secrets
// engine: character identities are discovered from narrative prose and existing
// NWST state. SillyTavern character-card titles / assistant speaker labels are
// deliberately excluded because a card can narrate multiple NPCs and is not
// itself a character.
// Automatic normalization handles spelling-form differences; semantic titles or
// honorific variants should be connected explicitly through manual aliases.
//
// TWO SOURCES, MERGED:
//   1. AUTO-BUILT — names pulled from existing NWST data (whoKnows lists,
//      whoDoesNotKnow lists, community members, event participants). Every
//      name seen becomes its own canonical entity with itself as an alias.
//   2. MANUAL — user-defined alias groups via the Alias Manager UI. These
//      take precedence and let the user collapse variants the auto-builder
//      can't know are the same person ("the Captain" → Renée Dubois).
//
// Manual aliases are stored per-chat through NWST's guarded storage layer.
// Auto-built entries are computed fresh each call (not persisted) so they
// always reflect current data. Auto-detected groups that the user deletes are
// persisted separately as blacklist entries and filtered before manual aliases
// are applied, so a deliberate manual group can still override a suppression.
// =============================================================================

import { getChatId } from '../utils.js?v=1.4.6';
import { getAllSecrets } from './notebook.js?v=1.4.6';
import { getHiddenIntentions } from './hiddenIntentions.js?v=1.4.6';
import { getAllEvents } from './events.js?v=1.4.6';
import { getAllCommunities } from './communities.js?v=1.4.6';
import { getUserCharacterIdentity } from './secretsMeta.js?v=1.4.6';
import { getChatData, setChatData } from './storage.js?v=1.4.6';
import { toCanonicalId, normalizeBlacklistAliases, aliasOverlapMatch, buildAliasRegistryFromSources } from './aliasRegistryCore.js?v=1.4.6';
export { toCanonicalId };

// ── Manual alias storage ──────────────────────────────────────────────────

/**
 * Get the manual alias groups for this chat.
 * Shape: [{ canonical: "renee dubois", display: "Renée Dubois", aliases: ["renee", "captain dubois", "the captain"] }]
 * @param {string} chatId
 * @returns {object[]}
 */
export function getManualAliases(chatId) {
    if (!chatId) chatId = getChatId();
    if (!chatId) return [];
    const groups = getChatData(chatId, 'aliasRegistry');
    return Array.isArray(groups) ? groups : [];
}

/**
 * Save the manual alias groups for this chat.
 * @param {string} chatId
 * @param {object[]} aliasGroups
 */
export async function saveManualAliases(chatId, aliasGroups) {
    if (!chatId) chatId = getChatId();
    if (!chatId) return;
    try {
        await setChatData(chatId, 'aliasRegistry', Array.isArray(aliasGroups) ? aliasGroups : []);
    } catch (e) {
        console.error('[NWST AliasRegistry] Failed to save manual aliases:', e);
    }
}

/**
 * Add a single manual alias group.
 * @param {string} chatId
 * @param {string} displayName - The canonical display name (e.g. "Renée Dubois")
 * @param {string[]} aliases - Alternate names that resolve to it
 */
function normalizeManualAliasDisplays(values) {
    const out = [];
    const seen = new Set();
    for (const raw of Array.isArray(values) ? values : []) {
        const display = String(raw || '').trim();
        const key = toCanonicalId(display);
        if (!display || !key || seen.has(key)) continue;
        seen.add(key);
        out.push(display);
    }
    return out;
}

export async function addManualAlias(chatId, displayName, aliases) {
    if (!chatId) chatId = getChatId();
    const groups = getManualAliases(chatId);
    const canonical = toCanonicalId(displayName);
    if (!canonical) return null;

    // Merge into existing group if canonical already exists. Preserve display
    // spelling/case in storage; buildAliasRegistry canonicalizes only for matching.
    const existing = groups.find(g => g.canonical === canonical);
    if (existing) {
        existing.aliases = normalizeManualAliasDisplays([...(existing.aliases || []), ...(aliases || [])]);
        existing.display = String(displayName || '').trim() || existing.display || canonical;
    } else {
        groups.push({
            canonical,
            display: String(displayName || '').trim() || canonical,
            aliases: normalizeManualAliasDisplays(aliases)
        });
    }
    await saveManualAliases(chatId, groups);
    return groups.find(g => g.canonical === canonical) || null;
}

/**
 * Edit an existing manual group without changing its stable internal ID.
 * The visible canonical/display name may be corrected freely; it is also
 * registered as an alias so resolution follows the edited spelling.
 */
export async function updateManualAlias(chatId, originalCanonical, displayName, aliases) {
    if (!chatId) chatId = getChatId();
    const groups = getManualAliases(chatId);
    const group = groups.find(g => g.canonical === originalCanonical);
    if (!group) return null;
    const display = String(displayName || '').trim();
    if (!display) return null;
    group.display = display;
    group.aliases = normalizeManualAliasDisplays([display, ...(aliases || [])])
        .filter(alias => toCanonicalId(alias) !== group.canonical);
    await saveManualAliases(chatId, groups);
    return group;
}

/**
 * Remove a manual alias group by canonical ID.
 * @param {string} chatId
 * @param {string} canonical
 */
export async function removeManualAlias(chatId, canonical) {
    if (!chatId) chatId = getChatId();
    const groups = getManualAliases(chatId).filter(g => g.canonical !== canonical);
    await saveManualAliases(chatId, groups);
}


// ── Auto-detected alias blacklist ─────────────────────────────────────────

function normalizeBlacklistEntry(raw, index = 0) {
    if (!raw || typeof raw !== 'object') return null;
    const canonical = toCanonicalId(raw.canonical || raw.display || '');
    const aliases = normalizeBlacklistAliases([
        canonical,
        raw.display,
        ...(Array.isArray(raw.aliases) ? raw.aliases : [])
    ]);
    if (!canonical && !aliases.length) return null;
    return {
        id: String(raw.id || `alias_blacklist_${canonical || index}`),
        canonical: canonical || aliases[0],
        display: String(raw.display || raw.canonical || aliases[0] || '').trim(),
        aliases,
        kinds: normalizeBlacklistAliases(raw.kinds || []),
        blacklistedAt: Number(raw.blacklistedAt) || 0
    };
}

/** Return persistent suppressions for deleted auto-detected alias groups. */
export function getAutoAliasBlacklist(chatId) {
    if (!chatId) chatId = getChatId();
    if (!chatId) return [];
    const raw = getChatData(chatId, 'aliasBlacklist');
    return (Array.isArray(raw) ? raw : [])
        .map((entry, index) => normalizeBlacklistEntry(entry, index))
        .filter(Boolean);
}

export async function saveAutoAliasBlacklist(chatId, entries) {
    if (!chatId) chatId = getChatId();
    if (!chatId) return;
    const normalized = (Array.isArray(entries) ? entries : [])
        .map((entry, index) => normalizeBlacklistEntry(entry, index))
        .filter(Boolean);
    await setChatData(chatId, 'aliasBlacklist', normalized);
}

/**
 * Persistently suppress an auto-detected alias group. The complete alias set is
 * stored so the group stays hidden even if auto-merging later picks a different
 * canonical member as the survivor.
 */
export async function blacklistAutoAliasGroup(chatId, entity) {
    if (!chatId) chatId = getChatId();
    if (!chatId || !entity) return null;
    const canonical = toCanonicalId(entity.canonical || entity.display || '');
    const aliases = normalizeBlacklistAliases([
        canonical,
        entity.display,
        ...(Array.isArray(entity.aliases) ? entity.aliases : [])
    ]);
    if (!canonical || !aliases.length) return null;

    const entries = getAutoAliasBlacklist(chatId);
    const existing = entries.find(entry => aliasOverlapMatch(entry, canonical, aliases));
    if (existing) {
        existing.aliases = normalizeBlacklistAliases([...(existing.aliases || []), ...aliases]);
        existing.display = String(entity.display || existing.display || canonical).trim();
        existing.kinds = normalizeBlacklistAliases([...(existing.kinds || []), ...(entity.kinds || [])]);
        existing.blacklistedAt = Date.now();
        await saveAutoAliasBlacklist(chatId, entries);
        return existing;
    }

    const entry = {
        id: `alias_blacklist_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        canonical,
        display: String(entity.display || entity.canonical || canonical).trim(),
        aliases,
        kinds: normalizeBlacklistAliases(entity.kinds || []),
        blacklistedAt: Date.now()
    };
    entries.push(entry);
    await saveAutoAliasBlacklist(chatId, entries);
    return entry;
}

/** Restore a previously deleted auto-detected group. */
export async function restoreAutoAliasGroup(chatId, blacklistId) {
    if (!chatId) chatId = getChatId();
    if (!chatId || !blacklistId) return;
    const entries = getAutoAliasBlacklist(chatId).filter(entry => entry.id !== blacklistId);
    await saveAutoAliasBlacklist(chatId, entries);
}

// ── Registry building ─────────────────────────────────────────────────────

/**
 * Build the complete alias registry for this chat.
 * Merges auto-built entries (from NWST data) with manual alias groups.
 *
 * Returns a resolver object with:
 *   - resolve(name): string|null   — canonical ID for any name/alias/prose mention
 *   - getDisplay(canonical): string — pretty display name for a canonical ID
 *   - allEntities(): object[]       — every known entity with its aliases
 *   - allAliasStrings(): string[]   — flat list of every alias string (for prose scanning)
 *
 * @param {string} chatId
 * @returns {object} resolver
 */
export function buildAliasRegistry(chatId, { messages = null } = {}) {
    if (!chatId) chatId = getChatId();
    const runtimeNames = new Set();
    try {
        const ctx = SillyTavern.getContext();
        for (const candidate of [ctx?.name1, ctx?.user_name, ctx?.userName, ctx?.persona?.name]) {
            const name = String(candidate || '').trim();
            if (name && !/^(user|you|me)$/i.test(name)) runtimeNames.add(name);
        }
        for (const msg of (Array.isArray(messages) ? messages : ctx?.chat || [])) {
            if (!msg?.is_user) continue;
            const name = String(msg?.name || '').trim();
            if (name && !/^(user|you|me)$/i.test(name)) runtimeNames.add(name);
        }
    } catch (_) { runtimeNames.clear(); /* Runtime identity is optional outside SillyTavern. */ }
    return buildAliasRegistryFromSources({
        secrets: getAllSecrets(chatId) || [],
        intentions: getHiddenIntentions(chatId) || [],
        pc: getUserCharacterIdentity(chatId),
        runtimeNames,
        events: getAllEvents(chatId) || [],
        communities: getAllCommunities(chatId) || [],
        autoBlacklist: getAutoAliasBlacklist(chatId),
        manualGroups: getManualAliases(chatId),
    });
}
