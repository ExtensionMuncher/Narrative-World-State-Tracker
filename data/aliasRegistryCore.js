// Pure legacy alias resolver; sources are injected so the Character Library can exclude private evidence.
// The original resolver matching/merge/blacklist rules are preserved.
export function toCanonicalId(name) {
    if (!name || typeof name !== 'string') return '';
    return name
        .toLowerCase()
        .normalize('NFD').replace(/[\u0300-\u036f]/g, '') // strip diacritics: ō → o
        .replace(/[^\w\s-]/g, '')                          // drop punctuation
        .replace(/\s+/g, ' ')
        .trim();
}

export function normalizeBlacklistAliases(values) {
    const out = [];
    const seen = new Set();
    for (const raw of Array.isArray(values) ? values : []) {
        const key = toCanonicalId(String(raw || ''));
        if (!key || seen.has(key)) continue;
        seen.add(key);
        out.push(key);
    }
    return out;
}

export function aliasOverlapMatch(entry, canonical, aliases) {
    const entryAliases = new Set(normalizeBlacklistAliases([
        entry?.canonical,
        entry?.display,
        ...(entry?.aliases || [])
    ]));
    const entityAliases = new Set(normalizeBlacklistAliases([canonical, ...(aliases || [])]));
    if (!entryAliases.size || !entityAliases.size) return false;

    if (canonical && entry.canonical === canonical) return true;

    const overlap = [];
    for (const alias of entityAliases) {
        if (entryAliases.has(alias)) overlap.push(alias);
    }
    if (overlap.length >= 2) return true;

    // A matching multi-word/full-name alias is strong enough on its own. This
    // avoids suppressing an unrelated future character merely because both use
    // the same short first name.
    return overlap.some(alias => alias.includes(' ') || alias.length >= 8);
}

export function buildAliasRegistryFromSources({ secrets = [], intentions = [], pc = {}, runtimeNames = [], events = [], communities = [], autoBlacklist = [], manualGroups = [] } = {}) {

    // entity map: canonicalId -> { canonical, display, aliases:Set }
    const entities = new Map();

    function ensureEntity(canonical, display, kind = 'character') {
        if (!canonical) return null;
        if (!entities.has(canonical)) {
            entities.set(canonical, {
                canonical,
                display: display || canonical,
                aliases: new Set([canonical]),
                kinds: new Set([kind])
            });
        }
        const e = entities.get(canonical);
        e.kinds.add(kind);
        // Prefer a non-canonical-looking display if we get a better one
        if (display && display.length > 0 && e.display === e.canonical) {
            e.display = display;
        }
        return e;
    }

    function addName(rawName, kind = 'character') {
        if (!rawName || typeof rawName !== 'string') return;
        const trimmed = rawName.trim();
        if (!trimmed) return;
        const canonical = toCanonicalId(trimmed);
        if (!canonical) return;
        const e = ensureEntity(canonical, trimmed, kind);
        e.aliases.add(canonical);
    }

    function mergeEntities(sourceCanonical, targetCanonical) {
        if (!sourceCanonical || !targetCanonical || sourceCanonical === targetCanonical) return;
        const source = entities.get(sourceCanonical);
        const target = entities.get(targetCanonical);
        if (!source || !target) return;
        for (const a of source.aliases) target.aliases.add(a);
        for (const k of source.kinds) target.kinds.add(k);
        if (source.display) {
            const targetWords = toCanonicalId(target.display || '').split(' ').filter(Boolean).length;
            const sourceWords = toCanonicalId(source.display || '').split(' ').filter(Boolean).length;
            // Prefer an informative full personal name over a bare short name.
            // Title wrappers were already collapsed by mergeContainedNameVariants,
            // so this selects "Alex Morgan" rather than "Morgan" without
            // restoring "Captain Alex Morgan" as the display label.
            if (target.display === target.canonical || sourceWords > targetWords) target.display = source.display;
        }
        entities.delete(sourceCanonical);
    }

    const UNSAFE_SHORT_ALIASES = new Set([
        'the','and','of','no','de','la','le','el','a','an','to','in','on','for',
        'king','queen','lord','lady','sir','madam','master','mistress','oyabun',
        'team','group','faction','network','committee','staff','servants',
        'surveillance','operatives','unknown','someone','everyone'
    ]);

    function isSafeShortAlias(token) {
        return token && token.length >= 3 && !UNSAFE_SHORT_ALIASES.has(token) && !/^\d+$/.test(token);
    }

    function mergeContainedNameVariants() {
        // Fold exact title/full-name wrappers before short-name collision
        // analysis. Example: "Captain Alex Morgan" contains the complete
        // canonical name "Alex Morgan"; treating those as separate people
        // later defeats per-actor caps and duplicate reconciliation.
        let changed = true;
        while (changed) {
            changed = false;
            const names = Array.from(entities.keys()).sort((a, b) => b.length - a.length);
            outer: for (const longer of names) {
                if (!entities.has(longer) || !longer.includes(' ')) continue;
                for (const shorter of names.slice().sort((a, b) => b.length - a.length)) {
                    if (longer === shorter || !entities.has(shorter) || !shorter.includes(' ')) continue;
                    if (longer.endsWith(' ' + shorter) || longer.startsWith(shorter + ' ')) {
                        const preferredDisplay = entities.get(shorter)?.display;
                        mergeEntities(longer, shorter);
                        if (preferredDisplay && entities.get(shorter)) entities.get(shorter).display = preferredDisplay;
                        changed = true;
                        break outer;
                    }
                }
            }
        }
    }

    function addOrMergeShortNameAliases() {
        const snapshot = Array.from(entities.values());
        const tokenOwners = new Map();
        for (const e of snapshot) {
            const parts = e.canonical.split(' ').filter(isSafeShortAlias);
            if (parts.length < 2) continue;
            for (const token of [parts[0], parts[parts.length - 1]]) {
                if (!isSafeShortAlias(token)) continue;
                if (!tokenOwners.has(token)) tokenOwners.set(token, new Set());
                tokenOwners.get(token).add(e.canonical);
            }
        }
        for (const e of Array.from(entities.values())) {
            if (!entities.has(e.canonical)) continue;
            const parts = e.canonical.split(' ').filter(isSafeShortAlias);
            if (parts.length < 2) continue;
            for (const token of [parts[0], parts[parts.length - 1]]) {
                if (!isSafeShortAlias(token)) continue;
                const owners = tokenOwners.get(token);
                if (!owners || owners.size !== 1) continue; // collision guard
                if (entities.has(token)) {
                    mergeEntities(e.canonical, token); // prefer explicit short-name entity when it exists
                } else {
                    const current = entities.get(e.canonical);
                    if (current) current.aliases.add(token);
                }
            }
        }
    }

    // ── 1. Auto-build from secrets ─────────────────────────────
    const userPcSecrets = secrets.filter(secret => secret?.type === 'user_pc');
    const userPcKnowerCounts = new Map();
    for (const secret of secrets) {
        for (const n of (secret.whoKnows || [])) {
            addName(n);
            if (secret?.type === 'user_pc') {
                const key = toCanonicalId(n);
                if (key) userPcKnowerCounts.set(key, (userPcKnowerCounts.get(key) || 0) + 1);
            }
        }
        for (const n of (secret.whoDoesNotKnow || []))  addName(n);
        // Trigger anchors if present (v2 secrets)
        if (secret.triggerAnchors) {
            for (const n of (secret.triggerAnchors.characters || [])) addName(n, 'character');
            for (const n of (secret.triggerAnchors.aliases   || [])) addName(n, 'character');
            for (const n of (secret.triggerAnchors.groups    || [])) addName(n, 'group');
            for (const n of (secret.triggerAnchors.organizations || [])) addName(n, 'group');
        }
    }

    // When explicit/runtime persona metadata is missing, repeated User / PC
    // secrets still provide a cautious fallback: only a single name shared by
    // every User / PC secret is treated as the protagonist. Do not mark every
    // knower, because an NPC confidant may legitimately know a PC secret too.
    if (userPcSecrets.length) {
        const sharedPcCandidates = Array.from(userPcKnowerCounts.entries())
            .filter(([, count]) => count === userPcSecrets.length)
            .map(([canonical]) => canonical);
        if (sharedPcCandidates.length === 1) {
            const canonical = sharedPcCandidates[0];
            const entity = entities.get(canonical);
            if (entity) entity.kinds.add('user_pc');
        }
    }

    // Hidden Intention actors are canonical entities even when they are not
    // currently present in events/communities/secrets.
    for (const intention of intentions) {
        if (intention.actor) addName(intention.actor, 'character');
    }

    // Configured user/PC identity is treated as a real entity, but only
    // sceneContext decides whether it is present in a user message.
    if (pc.name) {
        addName(pc.name, 'user_pc');
        const pcCanonical = toCanonicalId(pc.name);
        const e = ensureEntity(pcCanonical, pc.name, 'user_pc');
        for (const alias of pc.aliases || []) {
            const ac = toCanonicalId(alias);
            if (ac) e.aliases.add(ac);
        }
    }

    // SillyTavern already knows which speaker is the user/active persona. Use
    // those runtime names as additional authoritative PC signals. This covers
    // older chats where the Secrets identity fields were never configured.
    for (const name of runtimeNames) addName(name, 'user_pc');

    // ── 2. Auto-build from events ──────────────────────────────
    for (const evt of events) {
        if (Array.isArray(evt.participants)) {
            for (const n of evt.participants) addName(n, 'character');
        }
    }

    // ── 3. Auto-build from communities (members) ───────────────
    for (const com of communities) {
        if (com.members && typeof com.members === 'string') {
            for (const m of com.members.split(',')) {
                addName(m, 'character');
            }
        }
        // Community name itself can be a group entity
        if (com.name) addName(com.name, 'group');
    }

    // ── 3.25 Character-card titles are intentionally excluded ──
    // Do not add ctx.name2 / character_name / non-user msg.name here. Those
    // values identify the SillyTavern card or narrator surface, not necessarily
    // an in-story NPC. Real actors are recovered from prose and structured NWST
    // state instead.

    // ── 3.5 Auto-merge safe title/full/short-name variants ─────
    mergeContainedNameVariants();
    addOrMergeShortNameAliases();

    // ── 3.75 Apply persistent auto-detected suppressions ──────
    // Suppress only the auto-built registry. Manual groups are merged afterward
    // and therefore remain an intentional user-controlled override.
    if (autoBlacklist.length) {
        for (const [canonical, entity] of Array.from(entities.entries())) {
            const aliases = Array.from(entity.aliases || []);
            if (autoBlacklist.some(entry => aliasOverlapMatch(entry, canonical, aliases))) {
                entities.delete(canonical);
            }
        }
    }

    // ── 4. Merge manual alias groups (these take precedence) ───
    for (const group of manualGroups) {
        const e = ensureEntity(group.canonical, group.display, 'manual');
        e.aliases.add(group.canonical);
        for (const a of (group.aliases || [])) {
            const ac = toCanonicalId(a);
            if (ac) e.aliases.add(ac);
        }
        // A manual alias may point variants at a canonical that auto-build
        // created as its own separate entity. Fold those in.
        for (const a of (group.aliases || [])) {
            const ac = toCanonicalId(a);
            if (ac && ac !== group.canonical && entities.has(ac)) {
                // Absorb the separate auto-entity's aliases, then remove it
                const absorbed = entities.get(ac);
                for (const sub of absorbed.aliases) e.aliases.add(sub);
                entities.delete(ac);
            }
        }
    }

    // ── Merge word-order permutation duplicates ────────────────
    // "Maya Ishikawa" and "Ishikawa Maya" produce different canonical IDs
    // (we never reorder words in toCanonicalId, to stay safe). But they are the
    // same person. Detect entities whose canonical token-sets are identical and
    // merge them into the one with the most aliases (most established).
    {
        const tokenKey = (canonical) => canonical.split(' ').filter(Boolean).sort().join(' ');
        const byTokenKey = new Map(); // sorted-tokens -> [canonical,...]
        for (const canonical of entities.keys()) {
            // Only consider multi-word names; single tokens can't be reordered
            if (!canonical.includes(' ')) continue;
            const key = tokenKey(canonical);
            if (!byTokenKey.has(key)) byTokenKey.set(key, []);
            byTokenKey.get(key).push(canonical);
        }
        for (const [, group] of byTokenKey) {
            if (group.length < 2) continue;
            // Keep the entity with the most aliases as the survivor
            group.sort((a, b) => (entities.get(b)?.aliases.size || 0) - (entities.get(a)?.aliases.size || 0));
            const survivor = entities.get(group[0]);
            for (let i = 1; i < group.length; i++) {
                const dup = entities.get(group[i]);
                if (!dup) continue;
                for (const a of dup.aliases) survivor.aliases.add(a);
                survivor.aliases.add(group[i]); // ensure the dup's own ID resolves to survivor
                // Merge kinds (group/org/user_pc flags) so nothing is lost
                if (dup.kinds) {
                    if (!survivor.kinds) survivor.kinds = new Set();
                    for (const k of dup.kinds) survivor.kinds.add(k);
                }
                entities.delete(group[i]);
            }
        }
    }

    // Word-order duplicate merging can remove the collision that originally
    // prevented a unique short name from being attached (e.g. "Alex Morgan"
    // and "Morgan Alex" both blocked "Morgan" on the first pass). Run
    // the guarded short-name merge once more against the consolidated registry.
    addOrMergeShortNameAliases();

    // ── Build reverse lookup: alias string -> canonical ID ─────
    const aliasToCanonical = new Map();
    for (const [canonical, e] of entities) {
        for (const alias of e.aliases) {
            aliasToCanonical.set(alias, canonical);
        }
    }

    // ── Resolver API ───────────────────────────────────────────
    return {
        /**
         * Resolve any name/alias/prose mention to a canonical ID.
         * Tries exact canonical match first, then substring containment
         * (so "captain renee dubois" can resolve via an explicitly registered "renee" alias).
         */
        resolve(name) {
            if (!name) return null;
            const c = toCanonicalId(name);
            if (!c) return null;
            // Exact alias match
            if (aliasToCanonical.has(c)) return aliasToCanonical.get(c);
            // Containment match — does any alias appear within this name or vice versa?
            for (const [alias, canonical] of aliasToCanonical) {
                if (alias.length < 3) continue; // skip ultra-short aliases to avoid noise
                if (c.includes(alias) || alias.includes(c)) return canonical;
            }
            return null;
        },

        getDisplay(canonical) {
            const e = entities.get(canonical);
            return e ? e.display : canonical;
        },

        allEntities() {
            return Array.from(entities.values()).map(e => ({
                canonical: e.canonical,
                display: e.display,
                aliases: Array.from(e.aliases),
                kinds: Array.from(e.kinds || [])
            }));
        },

        allAliasStrings() {
            const out = [];
            for (const e of entities.values()) {
                for (const alias of e.aliases) {
                    if (alias.length >= 3) out.push(alias);
                }
            }
            return out;
        },

        isGroup(canonical) {
            const e = entities.get(canonical);
            return !!e && (e.kinds?.has('group') || e.kinds?.has('organization'));
        },

        isUserPc(canonical) {
            const e = entities.get(canonical);
            return !!e && e.kinds?.has('user_pc');
        },

        /**
         * Scan a block of prose and return the set of canonical entity IDs
         * mentioned in it. This is the core prose-based detection primitive.
         */
        scanProse(text) {
            if (!text) return [];
            // Normalize: lowercase, strip diacritics, convert all apostrophe/quote
            // variants to a single space so "Renée's" → "renee s" and the
            // name still matches at a word boundary. Replace all non-word chars
            // with spaces so punctuation never blocks a match.
            const normalized = text.toLowerCase()
                .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
                .replace(/[^\w\s]/g, ' ')   // all punctuation → space (handles ' " — etc.)
                .replace(/\s+/g, ' ');
            const padded = ' ' + normalized + ' ';
            const found = new Set();
            for (const e of entities.values()) {
                for (const alias of e.aliases) {
                    if (alias.length < 3) continue;
                    const aliasNorm = alias
                        .replace(/[^\w\s]/g, ' ')
                        .replace(/\s+/g, ' ')
                        .trim();
                    if (aliasNorm.length < 3) continue;
                    // Multi-word aliases: check as a phrase. Single-word: word boundary.
                    if (padded.includes(' ' + aliasNorm + ' ')) {
                        found.add(e.canonical);
                        break;
                    }
                }
            }
            return Array.from(found);
        }
    };
}
