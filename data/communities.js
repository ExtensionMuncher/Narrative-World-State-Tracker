import { resolveCharacterName } from './characterLibrary.js?v=1.4.7';
import { splitMemberText, individualMemberLabels } from './characterIdentityAdmission.js?v=1.4.7';
/* eslint-disable */
// =============================================================================
// NWST Communities Data Module — data/communities.js
// =============================================================================
// Typed CRUD operations for the communities array (per chat).
// Communities are internal-only — they are NEVER injected into the main prompt.
// They exist to help the Planning LLM understand social dynamics.
//
// Community structure:
// {
//   id: string,
//   name: string,
//   members: string,              // comma-separated display string
//   avatarInitials: string,
//   avatarColors: { bg: string, text: string },
//   summary: string
// }
// =============================================================================

import {
    getChatData,
    setChatData, readStoredCharacterLibrary, mutateStoredCharacterLibrary
} from './storage.js?v=1.4.7';
import { projectLegacyIdentitySources } from './characterLibraryPersistence.js?v=1.4.7';
import { communityMetadata, maintainCommunityIdentities, communityMembershipView, applyAutomaticMembershipRoles, applyCommunityMembershipEdits, removeCommunityMembership } from './communityMembership.js?v=1.4.7';

// ── Default avatar color palette ──────────────────────────────────────────
// Rotates through these colors for new communities so each has a distinct look.

const AVATAR_COLOR_PALETTE = [
    { bg: '#EEEDFE', text: '#3C3489' },  // Purple
    { bg: '#E1F5EE', text: '#085041' },  // Green
    { bg: '#FDE8E3', text: '#993C1D' },  // Red/Orange
    { bg: '#FEF3E2', text: '#8a5a00' },  // Amber
    { bg: '#E3F0FD', text: '#1D5E9E' },  // Blue
    { bg: '#FDE8F5', text: '#851D5E' },  // Pink
    { bg: '#E8F5E9', text: '#2E5E30' },  // Dark Green
    { bg: '#FFF3E0', text: '#8A4E00' },  // Brown
];

/**
 * Get the next avatar color from the palette based on how many communities exist.
 * @param {number} existingCount - Number of existing communities
 * @returns {object} { bg, text } color pair
 */
function getNextAvatarColor(existingCount) {
    return AVATAR_COLOR_PALETTE[existingCount % AVATAR_COLOR_PALETTE.length];
}

// ── Unique ID generator ───────────────────────────────────────────────────

function generateCommunityId() {
    if (typeof crypto !== 'undefined' && crypto.randomUUID) {
        return crypto.randomUUID();
    }
    return `com_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
}

// ── Duplicate detection helpers ──────────────────────────────────────────

/**
 * Normalize a string for fuzzy comparison — lowercase, trim, collapse whitespace.
 * @param {string} str
 * @returns {string}
 */
function normalize(str) {
    return String(str).toLowerCase().trim().replace(/\s+/g, ' ');
}

/**
 * Parse a comma-separated members string into a normalized set.
 * @param {string} membersStr
 * @returns {Set<string>}
 */
function parseMembers(membersStr) {
    if (!membersStr || typeof membersStr !== 'string') return new Set();
    return new Set(
        splitMemberText(membersStr).map(m => normalize(m.raw))
            .filter(m => m.length > 0)
    );
}

/**
 * Compute Jaccard similarity between two sets.
 * @param {Set} a
 * @param {Set} b
 * @returns {number} 0-1
 */
function jaccardSimilarity(a, b) {
    if (a.size === 0 && b.size === 0) return 0;
    const intersection = new Set([...a].filter(x => b.has(x)));
    const union = new Set([...a, ...b]);
    return intersection.size / union.size;
}

/**
 * Find an existing community that is genuinely near-duplicate. Community
 * membership overlap alone is NOT enough: the same characters can belong to
 * multiple distinct factions, teams, households, or subgroups.
 *
 * Match rules:
 * 1. Exact case-insensitive name match -> match.
 * 2. Same normalized name tokens in a different order -> match.
 * 3. Very high name-word similarity (>= 0.8) PLUS strong member overlap
 *    (>= 0.6) -> match.
 *
 * Substring containment and member overlap by themselves are deliberately not
 * merge signals; they caused parent groups and subgroups to collapse together.
 */
export function findSimilarCommunity(existingCommunities, name, members) {
    if (!Array.isArray(existingCommunities) || existingCommunities.length === 0) return null;
    if (!name && !members) return null;

    const proposedName = normalize(name || '');
    const proposedMembers = parseMembers(members);
    const proposedWords = new Set(proposedName.split(/[^\p{L}\p{N}]+/u).filter(Boolean));

    for (const com of existingCommunities) {
        const existingName = normalize(com.name || '');
        if (proposedName && existingName === proposedName) return com;

        const existingWords = new Set(existingName.split(/[^\p{L}\p{N}]+/u).filter(Boolean));
        const sameNameTokens = proposedWords.size > 0
            && proposedWords.size === existingWords.size
            && [...proposedWords].every(word => existingWords.has(word));
        if (sameNameTokens) return com;

        const nameOverlap = jaccardSimilarity(proposedWords, existingWords);
        const existingMembers = parseMembers(com.members);
        const memberOverlap = (proposedMembers.size > 0 && existingMembers.size > 0)
            ? jaccardSimilarity(proposedMembers, existingMembers)
            : 0;

        if (nameOverlap >= 0.8 && memberOverlap >= 0.6) return com;
    }

    return null;
}

function mergeMemberDisplayStrings(existing, incoming) {
    const merged = [];
    const seen = new Set();
    for (const source of [existing, incoming]) {
        for (const {raw} of splitMemberText(source)) {
            const display = raw.trim();
            if (!display) continue;
            const key = normalize(display);
            if (seen.has(key)) continue;
            seen.add(key);
            merged.push(display);
        }
    }
    return merged.join(', ');
}

async function notifyHiddenIntentionsOfCommunityChange(chatId, community, reason) {
    try {
        const actors = individualMemberLabels(community?.members);
        const { markHiddenIntentionsDirty } = await import('../llm/hiddenIntentions.js?v=1.4.7');
        await markHiddenIntentionsDirty(chatId, actors, reason, { worldDirty: true });
    } catch (e) {
        console.warn('[NWST Communities] Hidden Intentions community notice skipped:', e);
    }
}

// ── CRUD ──────────────────────────────────────────────────────────────────

/**
 * Get all communities for a chat.
 * @param {string} chatId
 * @returns {object[]} Array of community objects (deep cloned)
 */
export function getAllCommunities(chatId) {
    return getChatData(chatId, 'communities');
}

/**
 * Save the complete communities array.
 * @param {string} chatId
 * @param {object[]} communities
 */
// The legacy per-chat switch defaults on to preserve existing cadence.
function automaticEnabled(chatId){return getChatData(chatId,'characterLibraryControls')?.communityAutomatic!==false;}
function allowedAuto(chatId,community,options){return !options.automatic||(automaticEnabled(chatId)&&community?.locked!==true);}
export async function saveAllCommunities(chatId, communities, validate = null, options = {}) {
    const baseline=JSON.stringify(options.before??getAllCommunities(chatId));
    const snapshot=structuredClone(communities);
    const before=JSON.parse(baseline);
    const beforeById=new Map(before.map(c=>[c.id,c]));
    const nextById=new Map(snapshot.map(c=>[c.id,c]));
    const changed=snapshot.filter(c=>JSON.stringify(beforeById.get(c.id))!==JSON.stringify(c)||options.targetId===c.id);
    const deleted=before.filter(c=>!nextById.has(c.id));
    const explicit=options.memberEdits??[];
    const needsPair=deleted.length>0||(!options.historical&&changed.length>0)||explicit.length>0;
    const guard=()=>JSON.stringify(getAllCommunities(chatId))===baseline&&
        (!validate||validate()===true)&&allowedAuto(chatId,beforeById.get(options.targetId),options);
    if(!guard())throw Error('Community changed; refresh and review again.');
    const {initialized}=readStoredCharacterLibrary(chatId);
    if(needsPair&&initialized){
        await mutateStoredCharacterLibrary(chatId,({library},sources)=>{
            const projection=projectLegacyIdentitySources({...sources,communities:snapshot});
            const day=sources.worldState?.currentDay?.elapsedStoryDays;
            let next=library;
            for(const c of deleted)next=removeCommunityMembership(next,c.id);
            if(explicit.length)next=applyCommunityMembershipEdits(next,options.targetId,explicit,projection,Number.isSafeInteger(day)&&day>=0?day:null);
            if(!options.historical){
                // Explicit current roster edits and current scanner roster
                // updates may enroll; automatic OFF only reconciles known IDs.
                const eligible=changed.filter(c=>!options.automatic||!c.locked);
                const canEnroll=eligible.filter(c=>next.state.evidenceFloor===undefined||options.rosterConfirmed||beforeById.get(c.id)?.members!==c.members);
                const date=Number.isSafeInteger(day)&&day>=0?day:null;
                if(next.controls.automatic&&canEnroll.length)next=maintainCommunityIdentities(next,canEnroll,projection,{enroll:true,day:date});
                next=maintainCommunityIdentities(next,eligible.filter(c=>!canEnroll.includes(c)),projection,{day:date,upgrade:true,bindNew:false});
                if(!next.controls.automatic&&canEnroll.length)next=maintainCommunityIdentities(next,canEnroll,projection,{day:date});
                if(options.automatic&&options.memberRoles?.length)for(const c of eligible.filter(c=>c.id===options.targetId))next=applyAutomaticMembershipRoles(next,c,projection,options.memberRoles,sources.notebook,options.roleEvidenceMessages);
            }
            return {library:next,communities:snapshot};
        },guard);
    }else{
        if(explicit.length)throw Error('Open or reopen Character Library before linking profiles.');
        // No new CL pair for the legacy/uninitialized case. The normal
        // initialization migration will seed the appropriate public links.
        await setChatData(chatId,'communities',snapshot,()=>guard()&&(!needsPair||!readStoredCharacterLibrary(chatId).initialized));
    }
}

/**
 * Get a single community by ID.
 * @param {string} chatId
 * @param {string} communityId
 * @returns {object|null}
 */
export function getCommunityById(chatId, communityId) {
    const communities = getAllCommunities(chatId);
    return communities.find(c => c.id === communityId) || null;
}

/**
 * Add a new community. Guards against duplicates by checking findSimilarCommunity().
 * If a similar community already exists, the new data is MERGED into the existing
 * community (updating summary, members, etc.) instead of creating a duplicate entry.
 *
 * Auto-generates avatar initials from the name and assigns a color from the palette.
 *
 * @param {string} chatId
 * @param {object} communityData - Community fields
 * @param {string} communityData.name - Community name
 * @param {string} [communityData.members] - Comma-separated member list
 * @param {string} [communityData.summary] - Community summary text
 * @param {string} [communityData.avatarInitials] - Override auto-generated initials
 * @param {object} [communityData.avatarColors] - Override auto-assigned colors
 * @returns {object} The newly created (or merged) community
 */
export async function addCommunity(chatId, communityData, validate = null, allowExisting = null, options = {}) {
    if(!allowedAuto(chatId,null,options))return null;
    const communities = getAllCommunities(chatId);

    // ── Duplicate guard ───────────────────────────────────────────────────
    const similar = findSimilarCommunity(communities, communityData.name, communityData.members);
    if (similar) {
        if (!allowedAuto(chatId,similar,options)||(allowExisting && !allowExisting(similar))) return null;
        // Merge new data into the existing community instead of creating a duplicate
        const updates = {};
        if (communityData.summary && communityData.summary.trim()) {
            updates.summary = communityData.summary.trim();
        }
        if (communityData.members && communityData.members.trim()) {
            // Merge member lists without lowercasing the saved display names.
            updates.members = mergeMemberDisplayStrings(similar.members, communityData.members);
        }
        // Duplicate discovery merges legacy text only. Never overwrite explicit
        // lock/type/exclusion on an existing ID just because a new-form default
        // was supplied. Explicit link edits must target the retained ID.
        if(options.memberEdits?.length)throw Error('A matching community exists. Edit that community before linking characters.');
        if (Object.keys(updates).length > 0||options.memberEdits?.length) {
            await updateCommunity(chatId, similar.id, updates, validate, options);
        }
        return getCommunityById(chatId, similar.id);
    }

    // ── Normal creation path ──────────────────────────────────────────────
    let autoInitials = '??';
    if (communityData.name) {
        const words = communityData.name.trim().split(/\s+/);
        autoInitials = words.slice(0, 2).map(w => w.charAt(0).toUpperCase()).join('');
    }

    const newCommunity = {
        id: communityData.id || generateCommunityId(),
        name: communityData.name || 'Unnamed Community',
        members: communityData.members || '',
        avatarInitials: communityData.avatarInitials || autoInitials,
        avatarColors: communityData.avatarColors || getNextAvatarColor(communities.length),
        summary: communityData.summary || '',
        ...(!options.automatic?communityMetadata(communityData):{})
    };

    if(communities.some(c=>c.id===newCommunity.id))throw Error('Duplicate community ID.');
    const before=structuredClone(communities);
    communities.push(newCommunity);
    await saveAllCommunities(chatId, communities, validate,{...options,before,targetId:newCommunity.id,rosterConfirmed:!!newCommunity.members});
    await notifyHiddenIntentionsOfCommunityChange(chatId, newCommunity, 'A community or faction was added.');
    return newCommunity;
}

/**
 * Update an existing community by ID. Only provided fields are changed.
 * @param {string} chatId
 * @param {string} communityId
 * @param {object} updates - Partial community fields
 * @returns {object|null} The updated community
 */
export async function updateCommunity(chatId, communityId, updates, validate = null, options = {}) {
    const communities = getAllCommunities(chatId);
    const index = communities.findIndex(c => c.id === communityId);
    if (index === -1||!allowedAuto(chatId,communities[index],options)) return null;
    const before=structuredClone(communities);
    // Scanner may only supply the two established output fields. User controls
    // are never accepted from generated response objects.
    const changes=options.automatic?Object.fromEntries(Object.entries(updates).filter(([key])=>['summary','members'].includes(key))):{...updates,...communityMetadata(updates)};
    if(Object.hasOwn(changes,'id')&&changes.id!==communityId)throw Error('Community ID is immutable.');
    communities[index] = { ...communities[index], ...changes };
    await saveAllCommunities(chatId, communities, validate,{...options,before,targetId:communityId,rosterConfirmed:Object.hasOwn(changes,'members')});
    await notifyHiddenIntentionsOfCommunityChange(chatId, communities[index], 'A community or faction changed.');
    return communities[index];
}

/**
 * Delete a community by ID.
 * @param {string} chatId
 * @param {string} communityId
 * @returns {boolean} True if deleted
 */
export async function deleteCommunity(chatId, communityId, validate=null) {
    const communities = getAllCommunities(chatId);
    const index = communities.findIndex(c => c.id === communityId);
    if (index === -1) return false;

    const removed = communities[index];
    const before=structuredClone(communities);
    communities.splice(index, 1);
    await saveAllCommunities(chatId, communities,validate,{before,targetId:communityId});
    await notifyHiddenIntentionsOfCommunityChange(chatId, removed, 'A community or faction was deleted.');
    return true;
}

/**
 * Update a community's summary text.
 * @param {string} chatId
 * @param {string} communityId
 * @param {string} summary - New summary text
 * @returns {object|null}
 */
export async function updateCommunitySummary(chatId, communityId, summary) {
    return updateCommunity(chatId, communityId, { summary });
}

/**
 * Update a community's member list.
 * @param {string} chatId
 * @param {string} communityId
 * @param {string} members - Comma-separated member string
 * @returns {object|null}
 */
export async function updateCommunityMembers(chatId, communityId, members) {
    return updateCommunity(chatId, communityId, { members });
}

// ── Bulk operations ───────────────────────────────────────────────────────


// Intentional batch recovery from the selected current roster. Does not
// enable automatic discovery, alter member text, or guess disputed IDs.
export async function enrollCommunityMembers(chatId,communityId,validate=null,confirmedNames=[]){
    return mutateStoredCharacterLibrary(chatId,({initialized,library},sources)=>{
        if(!initialized)throw Error('Character Library is not initialized.');
        const community=sources.communities.find(c=>c.id===communityId);
        if(!community)throw Error('Community changed.');
        const projection=projectLegacyIdentitySources(sources),day=sources.worldState?.currentDay?.elapsedStoryDays;
        if(!Array.isArray(confirmedNames)||confirmedNames.some(n=>typeof n!=='string'))throw Error('Invalid individual selection.');
        const next=maintainCommunityIdentities(library,[community],projection,{enroll:true,confirmedNames,day:Number.isSafeInteger(day)&&day>=0?day:null,upgrade:true});
        if(confirmedNames.length){
            const remaining=communityMembershipView(next,community,projection);
            if(confirmedNames.some(n=>!remaining.members.some(m=>resolveCharacterName(next,n,{aliasProjection:projection}).characterId===m.characterId)))
                throw Object.assign(Error('Selected identity could not be linked. Check for conflicting aliases, locks or manual membership overrides.'),{code:'NWST_CHARACTER_LIBRARY_INVALID'});
        }
        if(JSON.stringify(next)===JSON.stringify(library))return undefined;
        return {library:next};
    },validate);
}
