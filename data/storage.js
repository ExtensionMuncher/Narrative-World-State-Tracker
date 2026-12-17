/* eslint-disable */
// =============================================================================
// NWST Storage Layer — data/storage.js
// =============================================================================
// This is the SINGLE POINT OF CONTACT for all NWST data persistence.
// Every read and write to extension data flows through this module.
//
// ── STORAGE ARCHITECTURE ──────────────────────────────────────────────────
//
//   GLOBAL SETTINGS (extensionSettings.nwst):
//     User preferences — connection profiles, scan frequency, injection
//     settings, internal planner prompt, enable/pause state.
//     Written via saveSettingsDebounced(). Shared across all chats.
//
//   PER-CHAT NARRATIVE DATA (chatMetadata):
//     World state, events, notebook, communities, snapshots, Setting Context
//     profile library, Weather Profile library, calendar/season state.
//     Written through SillyTavern's stock saveMetadata queue with the native save result observed directly.
//     Switching chats automatically changes chatMetadata — zero crossover.
//
//   WHY chatMetadata AND NOT extensionSettings:
//     - extensionSettings is a single global file. Storing per-chat narrative
//       data there causes it to bloat with every new RP — every save writes
//       the entire file. For users with many long chats this becomes painful.
//     - chatMetadata is saved per-chat. Only the active chat's data is
//       touched on each write. ST handles file management automatically.
//     - chatMetadata is the ST-documented mechanism for per-chat data.
//
// ── CRITICAL: chatMetadata reference changes on chat switch ───────────────
//   Never cache a reference to chatMetadata between operations.
//   Always call SillyTavern.getContext().chatMetadata fresh — it returns
//   the current chat's metadata object, which changes when the user switches
//   chats. Cached references will silently read/write the wrong chat's data.
//
// ── KEY PATTERN ───────────────────────────────────────────────────────────
//   chatMetadata["nwst:worldState"]
//   chatMetadata["nwst:events"]
//   chatMetadata["nwst:notebook"]
//   chatMetadata["nwst:communities"]
//   chatMetadata["nwst:settingContext"]              (legacy active-text mirror)
//   chatMetadata["nwst:settingContextProfiles"]       (per-chat save slots)
//   chatMetadata["nwst:weatherProfiles"]              (per-chat severe-weather regions/state)
//   chatMetadata["nwst:snapshots"]                  (day/rewind history)
//   chatMetadata["nwst:contextSnapshots"]           (manual profile/context undo history)
import { dlog } from "../lib/debug.js";
import { captureChatScope, chatScopeKey, isChatScopeActive } from '../utils.js?v=1.3.88';
//   chatMetadata["nwst:seasonConfig"]
//   chatMetadata["nwst:calendarConfig"]
//
// ── ONE-TIME MIGRATION ────────────────────────────────────────────────────
//   On first load after this update, migrateLegacyData() checks whether the
//   current chat has data in the old extensionSettings.nwst.chatData[chatId]
//   location. If found, it copies it to chatMetadata and removes the old entry.
//   This preserves existing data for users who ran the earlier build.
// =============================================================================

const MODULE_NAME = 'nwst';
let stockSaveAdapterPromise = null;

class MetadataPersistenceError extends Error {
    constructor(message) {
        super(message);
        this.name = 'MetadataPersistenceError';
        this.code = 'NWST_PERSISTENCE_FAILED';
    }
}

class MetadataPersistenceUncertainError extends Error {
    constructor(message, cause = null) {
        super(message);
        this.name = 'MetadataPersistenceUncertainError';
        this.code = 'NWST_PERSISTENCE_UNCERTAIN';
        if (cause) this.cause = cause;
    }
}

class ChatScopeChangedError extends Error {
    constructor(message = 'The active conversation changed before NWST could finish saving.') {
        super(message);
        this.name = 'ChatScopeChangedError';
        this.code = 'NWST_CHAT_CHANGED';
    }
}

// ── Default data structures ───────────────────────────────────────────────

const DEFAULT_WORLD_STATE = {
    currentDay: {
        dateDisplay: '',
        dateSub: '',
        season: '',
        weatherToday: '',
        flora: '',
        fauna: '',
        spiritualClimate: '',
        lunarAngle: 0,
        dayCount: 0,
        elapsedStoryDays: 0
    },
    forecast: [],
    moonPhases: [],
    conditions: {
        political:     { enabled: true, content: '' },
        social:        { enabled: true, content: '' },
        spiritual:     { enabled: true, content: '' },
        environmental: { enabled: true, content: '' }
    }
};

const DEFAULT_EVENTS = [];

const DEFAULT_NOTEBOOK = {
    core: {
        unresolvedDetail: [],
        promiseThreatDeadline: [],
        offscreenPressure: [],
        doNotForget: []
    },
    mystery: {
        establishedFacts: [],
        plantedDetails: [],
        characterWhereabouts: [],
        inconsistenciesFlagged: [],
        currentToneAtmosphere: []
    },
    secrets: [],
    hiddenIntentions: []
};

const DEFAULT_COMMUNITIES = [];
const DEFAULT_SETTING_CONTEXT = '';

const DEFAULT_SETTING_CONTEXT_PROFILES = {
    activeProfileId: null,
    profiles: []
};

const DEFAULT_WEATHER_PROFILES = {
    enabled: false,
    affectForecast: true,
    showOnHome: true,
    activeProfileId: null,
    profiles: []
};


const DEFAULT_SEASON_CONFIG = {
    mode: 'auto',
    yearLength: 365,
    seasons: [
        { name: 'Spring', startDay: 1,   endDay: 91  },
        { name: 'Summer', startDay: 92,  endDay: 185 },
        { name: 'Autumn', startDay: 186, endDay: 275 },
        { name: 'Winter', startDay: 276, endDay: 365 }
    ]
};

const DEFAULT_MOON_CONFIG = {
    enableMoons: true,
    enableMoonPhenomena: true,
    moonCycleDays: 29.53,
    moons: [
        { id: 'primary', name: 'The Moon', cycleDays: 29.53, enabled: true }
    ]
};

const DEFAULT_MOON_PHENOMENON_OVERRIDES = [];

const DEFAULT_CALENDAR_CONFIG = {
    enabled: false,
    months: 12,
    monthNames: ['January','February','March','April','May','June','July','August','September','October','November','December'],
    monthDays: [31,28,31,30,31,30,31,31,30,31,30,31],
    weekDays: ['Monday','Tuesday','Wednesday','Thursday','Friday','Saturday','Sunday'],
    // Optional era label for CUSTOM calendars (e.g. "Third Age" or "Third Age {year}").
    // Substituted into the dateSub line by the deterministic date engine.
    eraName: '',
    // Calendar system. Gregorian uses the real-world month/week structure;
    // Custom uses configured static month lengths/names; Lunisolar uses NWST's
    // dynamic 29/30-day year layouts while retaining configured base month names.
    calendarSystem: 'gregorian',
    lunisolar: {
        engine: 'east_asian',
        leapMonthLabel: 'Intercalary {month}'
    },
    // Leap-year toggle for Gregorian and Gregorian-compatible custom calendars — adds Feb 29
    // in leap years so real-world dates stay true, including renamed custom sets.
    // Ignored while the lunisolar engine is active.
    leapYears: true,
    // Optional Nager.Date real-world holiday layer. Active for the default
    // Gregorian calendar and custom calendars that preserve Gregorian month/day
    // structure (renamed month/weekday labels are fine).
    // Raw responses are cached once per country + year inside this same
    // per-chat calendar config so region/type filter changes stay local.
    nagerDate: {
        enabled: false,
        countryCode: '',
        subdivisionCode: '',
        holidayTypes: ['Public'],
        showOnCalendar: true,
        includeInPrompt: true,
        upcomingDays: 7,
        cache: {}
    }
};

// Player-pinned era label for REAL-WORLD calendars (e.g. "Meiji 12"). Set from
// Settings when the LLM read the era wrong or had nothing to read. Seeds the
// sub-date immediately; day advancement treats the era line as player-verified
// from then on (maintaining era-relative year numbers at rollovers). Custom
// calendars ignore this — their era comes from calendarConfig.eraName.
const DEFAULT_ERA_PIN = '';

// Starting Date is the elapsed-story-duration baseline. elapsedStoryDays is 0
// on this date and counts upward only as canonical story days pass. Legacy
// anchorDayCount/anchorDate fields are retained for backward compatibility with
// older exports and the Adopt Computed Dates debug tool; they do not drive the
// cyclical calendar. source 'scan' entries remain correctable, while a confirmed
// player entry locks.
const DEFAULT_START_DATE = null;

const DEFAULT_SNAPSHOTS = {};
// Separate manual context/profile undo history. Never used by Previous Day.
const DEFAULT_CONTEXT_SNAPSHOTS = [];
const DEFAULT_ALIAS_REGISTRY = [];
const DEFAULT_ALIAS_BLACKLIST = [];
const DEFAULT_SECRETS_SIDECAR_STATE = null;
const DEFAULT_HIDDEN_INTENTIONS_REPAIR_BACKUP = null;
const DEFAULT_HIDDEN_INTENTIONS_BACKFILL_CHECKPOINT = null;
const DEFAULT_HIDDEN_INTENTIONS_STATE = {
    dirtyActors: [],
    worldDirty: false,
    reasons: [],
    lastScanMessageCount: 0,
    lastScanElapsedDay: null,
    lastScanAt: 0,
    cooldownUntilMessage: 0,
    lastScannedActorIds: [],
    lastScanTrigger: '',
    lastJsonRecovery: '',
    lastValidationSummary: '',
    lastWorkingSetRotations: [],
    lastError: '',
    scanInProgress: false,
    backfillInProgress: false,
    backfillTotalChunks: 0,
    backfillCompletedChunks: 0,
    backfillTotalBatches: 0,
    backfillCompletedBatches: 0,
    backfillPlanVersion: 0,
    backfillPlanSignature: '',
    backfillSourceMessageCount: 0,
    backfillNarrativeTokenBudget: 0,
    backfillNarrativeCharTarget: 0,
    backfillRequestCharLimit: 0,
    backfillSuccessfulSegments: [],
    backfillPlannedCalls: 0,
    backfillCompletedCalls: 0,
    backfillNextChunk: 0,
    backfillFinalPassCompleted: false,
    backfillMessagesScanned: 0,
    backfillActorsScanned: 0,
    backfillCreated: 0,
    backfillUpdated: 0,
    backfillParked: 0,
    backfillReactivated: 0,
    backfillRejected: 0,
    backfillFailedBatches: 0,
    backfillFailedSegments: [],
    backfillEmptySegments: 0,
    backfillSkippedSegments: 0,
    backfillJsonRecoveries: 0,
    backfillCompactRetries: 0,
    backfillReasoningExhaustions: 0,
    backfillActorSplits: 0,
    backfillNarrativeSplits: 0,
    backfillRollbacks: 0,
    backfillProactiveActorBatches: 0,
    backfillProactiveNarrativeBatches: 0,
    backfillRecoveryIncidents: [],
    backfillPauseRequested: false,
    backfillPausedByUser: false,
    backfillStartedAt: 0,
    backfillFinishedAt: 0,
    backfillSummary: '',
    lastRepairAt: 0,
    lastRepairSource: '',
    lastRepairSummary: ''
};
const DEFAULT_SECRETS_META = {
    userCharacterName: '',
    userCharacterAliases: ''
};
const DEFAULT_SCANNER_STATE = null;
const DEFAULT_PENDING_EVENTS = [];
const DEFAULT_NOTEBOOK_HISTORY = { entries: [], cursor: 0 };
const DEFAULT_SCANS_SINCE_RECONCILE = 0;

const DEFAULTS = {
    worldState:     DEFAULT_WORLD_STATE,
    events:         DEFAULT_EVENTS,
    notebook:       DEFAULT_NOTEBOOK,
    communities:    DEFAULT_COMMUNITIES,
    settingContext: DEFAULT_SETTING_CONTEXT,
    settingContextProfiles: DEFAULT_SETTING_CONTEXT_PROFILES,
    weatherProfiles: DEFAULT_WEATHER_PROFILES,
    seasonConfig:   DEFAULT_SEASON_CONFIG,
    calendarConfig: DEFAULT_CALENDAR_CONFIG,
    moonConfig:     DEFAULT_MOON_CONFIG,
    moonPhenomenonOverrides: DEFAULT_MOON_PHENOMENON_OVERRIDES,
    startDate:      DEFAULT_START_DATE,
    eraPin:         DEFAULT_ERA_PIN,
    snapshots:      DEFAULT_SNAPSHOTS,
    contextSnapshots: DEFAULT_CONTEXT_SNAPSHOTS,
    aliasRegistry:  DEFAULT_ALIAS_REGISTRY,
    aliasBlacklist: DEFAULT_ALIAS_BLACKLIST,
    secretsSidecarState: DEFAULT_SECRETS_SIDECAR_STATE,
    hiddenIntentionsState: DEFAULT_HIDDEN_INTENTIONS_STATE,
    hiddenIntentionsRepairBackup: DEFAULT_HIDDEN_INTENTIONS_REPAIR_BACKUP,
    hiddenIntentionsBackfillCheckpoint: DEFAULT_HIDDEN_INTENTIONS_BACKFILL_CHECKPOINT,
    secretsMeta:    DEFAULT_SECRETS_META,
    scannerState:   DEFAULT_SCANNER_STATE,
    pendingEvents:  DEFAULT_PENDING_EVENTS,
    notebookHistory: DEFAULT_NOTEBOOK_HISTORY,
    scansSinceReconcile: DEFAULT_SCANS_SINCE_RECONCILE
};

// Metadata is one shared mutable object per active chat. Serialize complete
// mutation+save+rollback transactions so an earlier failed save cannot roll
// back over a newer successful write from another NWST subsystem.
const metaMutationQueues = new Map();

function enqueueMetaMutation(scopeKey, task) {
    const key = String(scopeKey || '');
    const previous = metaMutationQueues.get(key) || Promise.resolve();
    const current = previous.catch(() => undefined).then(task);
    metaMutationQueues.set(key, current);
    return current.finally(() => {
        if (metaMutationQueues.get(key) === current) metaMutationQueues.delete(key);
    });
}

// ── Internal helpers ──────────────────────────────────────────────────────

function deepClone(obj) {
    return JSON.parse(JSON.stringify(obj));
}

function captureExpectedScope(chatId, operation) {
    const scope = captureChatScope();
    if (!scope || String(scope.chatId) !== String(chatId || '')) {
        throw new ChatScopeChangedError(`Cannot ${operation}: the active conversation changed.`);
    }
    return scope;
}

function jsonEqual(left, right) {
    return JSON.stringify(left) === JSON.stringify(right);
}

/**
 * Return the native chat-save endpoint for an exact conversation scope.
 */
function nativeSaveEndpoint(scope) {
    return scope?.ownerType === 'group' ? '/api/chats/group/save' : '/api/chats/save';
}

function fetchPath(input) {
    try {
        const raw = typeof input === 'string' ? input : input?.url;
        if (!raw) return '';
        return new URL(raw, globalThis.location?.origin || 'http://localhost').pathname;
    } catch {
        return '';
    }
}

/**
 * Run one NWST-owned native snapshot *inside* a SillyTavern saveMetadata()
 * ownership window. The ordinary stock save is only the carrier that holds
 * isChatSaving=true. Its request is allowed to settle first; before its
 * response is returned to the host (and therefore before the host can release
 * the save slot), NWST takes its private candidate snapshot with the stock
 * low-level writer. This closes the observation→ownership gap without a timer.
 *
 * The candidate is never left in shared chatMetadata while JavaScript can
 * yield. saveOwnedSnapshot() overlays the affected slots only for the
 * synchronous portion of saveChat/saveGroupChat that copies the chat header,
 * then restores the confirmed live slots immediately.
 */
async function persistInsideOwnedQueueSlot(scope, adapter, meta, expectations) {
    const originalFetch = globalThis.fetch;
    if (typeof originalFetch !== 'function') {
        throw new MetadataPersistenceUncertainError('SillyTavern fetch is unavailable; NWST cannot observe the native save result.');
    }

    const endpoint = nativeSaveEndpoint(scope);
    let candidateResult = null;
    let candidateStarted = false;
    let candidateActive = false;
    let displaced = false;

    const observedFetch = async function(input, init) {
        const matches = fetchPath(input) === endpoint;
        if (!matches) return originalFetch.call(this, input, init);

        // Nested fetch from NWST's private low-level snapshot. Attribute this
        // exact response to the candidate write and do not recursively start a
        // second transaction.
        if (candidateActive) {
            try {
                const response = await originalFetch.call(this, input, init);
                candidateResult = { ok: Boolean(response?.ok), status: Number(response?.status) || 0 };
                return response;
            } catch (error) {
                candidateResult = { ok: false, status: 0, transportError: error };
                throw error;
            }
        }

        // Any stock same-scope request that reaches fetch while our queue call
        // is waiting is valid ownership. Let its already-captured confirmed
        // baseline settle first. Keep its response held so isChatSaving remains
        // true while NWST takes the private candidate snapshot.
        let carrierResponse;
        let carrierError = null;
        try {
            carrierResponse = await originalFetch.call(this, input, init);
        } catch (error) {
            carrierError = error;
        }

        if (!candidateStarted) {
            candidateStarted = true;
            candidateActive = true;
            try {
                await adapter.saveOwnedSnapshot(scope, meta, expectations);
            } catch (error) {
                // The group writer propagates transport rejection; the individual
                // writer absorbs it. Settle the observed outcome in either case.
                if (!candidateResult?.transportError) throw error;
            } finally {
                candidateActive = false;
            }

            // Publish only after the exact candidate response is known, but
            // still before the carrier response returns and releases the stock
            // queue slot. Thus any waiter that runs next sees the correct live
            // state: candidate on success/ambiguity, baseline on known reject.
            if (candidateResult?.ok || candidateResult?.transportError) {
                applyExpectations(meta, expectations);
            }
        }

        if (carrierError) throw carrierError;
        return carrierResponse;
    };

    globalThis.fetch = observedFetch;
    try {
        await adapter.saveQueued(scope);
    } finally {
        if (globalThis.fetch === observedFetch) globalThis.fetch = originalFetch;
        else displaced = true;
    }

    if (displaced) {
        throw new MetadataPersistenceUncertainError('Another component replaced fetch during NWST persistence; the native save result is uncertain.');
    }
    if (!candidateStarted || !candidateResult) {
        throw new MetadataPersistenceUncertainError('SillyTavern released the save queue without exposing NWST\'s owned native snapshot result.');
    }
    if (candidateResult.transportError) {
        throw new MetadataPersistenceUncertainError('The NWST-owned native save lost its transport result; commit status is uncertain.', candidateResult.transportError);
    }
    if (!candidateResult.ok) {
        throw new MetadataPersistenceError(`SillyTavern rejected the NWST-owned save (HTTP ${candidateResult.status || 'error'}).`);
    }
}

/**
 * Load the stock save primitives NWST needs. saveQueued() acquires and holds
 * SillyTavern's own same-tab save slot. saveOwnedSnapshot() is called only
 * from inside that held slot and uses the stock low-level writer to capture a
 * private candidate snapshot synchronously before any await can expose it.
 */
async function getStockSaveAdapter() {
    if (globalThis.__NWST_TEST_STOCK_SAVE_ADAPTER__) {
        return globalThis.__NWST_TEST_STOCK_SAVE_ADAPTER__;
    }
    if (!stockSaveAdapterPromise) {
        stockSaveAdapterPromise = Promise.all([
            import('../../../../../script.js'),
            import('../../../../extensions.js'),
            import('../../../../group-chats.js')
        ]).then(([scriptModule, extensionsModule, groupModule]) => ({
            isSaving: () => Boolean(scriptModule.isChatSaving),
            cancelPending() {
                scriptModule.cancelDebouncedChatSave?.();
                extensionsModule.cancelDebouncedMetadataSave?.();
            },
            saveQueued() {
                const save = SillyTavern.getContext()?.saveMetadata;
                if (typeof save !== 'function') {
                    throw new MetadataPersistenceError('SillyTavern stock saveMetadata() is unavailable.');
                }
                return save();
            },
            saveOwnedSnapshot(scope, meta, expectations) {
                if (!isChatScopeActive(scope)) throw new ChatScopeChangedError();
                const keys = new Set(expectations.map(item => item.key));
                const saved = captureMetaSlots(meta, keys);
                applyExpectations(meta, expectations);
                let promise;
                try {
                    // Both stock low-level writers copy chat_metadata into the
                    // outgoing chat header synchronously before their first
                    // compression await. Restore shared metadata immediately
                    // after that snapshot is captured.
                    promise = scope.ownerType === 'group'
                        ? groupModule.saveGroupChat(scope.ownerId, false)
                        : scriptModule.saveChat();
                } finally {
                    restoreMetaSlots(meta, saved);
                }
                return promise;
            }
        }));
    }
    return stockSaveAdapterPromise;
}

function captureMetaSlots(meta, keys) {
    const saved = new Map();
    for (const key of keys) {
        saved.set(key, {
            present: Object.prototype.hasOwnProperty.call(meta, key),
            value: meta[key]
        });
    }
    return saved;
}

function restoreMetaSlots(meta, saved) {
    for (const [key, state] of saved) {
        if (state.present) meta[key] = state.value;
        else delete meta[key];
    }
}

function applyExpectations(meta, expectations) {
    for (const expectation of expectations) {
        if (expectation.present) meta[expectation.key] = deepClone(expectation.value);
        else delete meta[expectation.key];
    }
}

/**
 * Build the chatMetadata key for a given data type.
 * All NWST keys are prefixed with "nwst:" to avoid conflicts with other extensions.
 * @param {string} dataType
 * @returns {string}
 */
function metaKey(dataType) {
    return `${MODULE_NAME}:${dataType}`;
}

/**
 * Get the current chat's chatMetadata object from ST context.
 *
 * IMPORTANT: This must be called fresh on every operation.
 * The reference returned by getContext().chatMetadata changes when the
 * user switches chats. Never cache this reference between calls.
 *
 * @returns {object|null} The chatMetadata object, or null if unavailable
 */
function getChatMeta(expectedChatId = null, operation = 'read', expectedScope = null) {
    try {
        const ctx = SillyTavern.getContext();
        const currentChatId = ctx?.chatId || null;
        // Long-running LLM/scanner operations capture a chatId before awaiting.
        // If the user switches chats while that work is in flight, never let the
        // stale operation read from or write into the newly active chat.
        if (!currentChatId || (expectedChatId != null && String(expectedChatId) !== String(currentChatId))) {
            console.warn(`[NWST Storage] Blocked stale ${operation}: expected chat "${expectedChatId}", active chat is "${currentChatId}".`);
            return null;
        }
        if (expectedScope && !isChatScopeActive(expectedScope)) {
            console.warn(`[NWST Storage] Blocked stale ${operation}: the conversation owner or active chat instance changed.`);
            return null;
        }
        return ctx?.chatMetadata || null;
    } catch (e) {
        console.error('[NWST Storage] Could not access chatMetadata:', e);
        return null;
    }
}

/**
 * Persist an NWST metadata candidate through SillyTavern's normal same-tab
 * saveMetadata queue while observing that owned native save's actual HTTP result.
 * Known rejection rolls the candidate back before another queued save can run.
 *
 * @returns {Promise<void>}
 */
async function persistMeta(expectedScope, expectations = []) {
    const ctx = SillyTavern.getContext();
    const currentChatId = ctx?.chatId || null;
    if (!currentChatId || !expectedScope || !isChatScopeActive(expectedScope)) {
        const error = new ChatScopeChangedError(`Refused stale metadata save: expected conversation "${expectedScope?.chatId || ''}", active chat is "${currentChatId}".`);
        console.warn('[NWST Storage]', error.message);
        throw error;
    }

    const meta = getChatMeta(expectedScope.chatId, 'stage metadata persistence', expectedScope);
    if (!meta) throw new ChatScopeChangedError();
    const adapter = await getStockSaveAdapter();
    if (!adapter || typeof adapter.saveQueued !== 'function') {
        throw new MetadataPersistenceError('SillyTavern stock chat persistence is unavailable.');
    }

    // Root persistence invariant:
    //   1) the candidate stays private while NWST waits for ownership;
    //   2) a stock saveMetadata request holds SillyTavern's same-tab save slot;
    //   3) while that slot is still held, NWST takes its own private native
    //      snapshot and observes that exact response;
    //   4) live metadata is published before the slot is released, so the next
    //      ordinary waiter can only serialize the correct confirmed/uncertain state;
    //   5) no timer or historical readback is treated as ownership or commit proof.
    adapter.cancelPending?.();
    if (!isChatScopeActive(expectedScope)) throw new ChatScopeChangedError();
    if (typeof adapter.saveOwnedSnapshot !== 'function') {
        throw new MetadataPersistenceError('SillyTavern stock low-level snapshot writer is unavailable.');
    }

    await persistInsideOwnedQueueSlot(expectedScope, adapter, meta, expectations);

    if (!isChatScopeActive(expectedScope)) throw new ChatScopeChangedError();
}


// ── Public API ────────────────────────────────────────────────────────────
// The public signature (chatId, dataType) is preserved for compatibility
// with all callers in worldState.js, events.js, notebook.js, communities.js.
// chatMetadata is already scoped to the active chat by ST. The chatId
// parameter is retained as a safety token: reads/writes are rejected when a
// long-running operation's captured chatId no longer matches the active chat.

/**
 * Get a specific data type for the current chat.
 * Returns a deep clone — mutations won't affect stored data.
 * Returns the appropriate default if no data exists yet.
 *
 * @param {string} chatId - Accepted for API compatibility; chatMetadata is already chat-scoped
 * @param {string} dataType - 'worldState' | 'events' | 'notebook' | 'communities' | 'settingContext' | 'snapshots' | 'seasonConfig' | 'calendarConfig'
 * @returns {*} The data (deep cloned), or default if not found
 */
function getChatData(chatId, dataType) {
    const meta = getChatMeta(chatId, `read ${dataType}`);
    if (!meta) return deepClone(DEFAULTS[dataType] ?? null);

    const stored = meta[metaKey(dataType)];
    if (stored === undefined || stored === null) {
        return deepClone(DEFAULTS[dataType] ?? null);
    }

    return deepClone(stored);
}

/**
 * Set (save) a specific data type for the current chat.
 * Deep clones the value before storing.
 * Persists through the same-tab stock save queue and native-result boundary.
 *
 * @param {string} chatId - Accepted for API compatibility
 * @param {string} dataType
 * @param {*} value - JSON-serializable value to store
 * @returns {Promise<void>}
 */
async function setChatDataNow(chatId, dataType, value, scope) {
    const meta = getChatMeta(chatId, `write ${dataType}`, scope);
    if (!meta) {
        throw new Error(`Cannot save "${dataType}": chat metadata is unavailable or the active chat changed.`);
    }

    const key = metaKey(dataType);
    const snapshot = deepClone(value);
    await persistMeta(scope, [{ key, present: true, value: snapshot }]);
}

function setChatData(chatId, dataType, value) {
    const snapshot = deepClone(value);
    let scope;
    try {
        scope = captureExpectedScope(chatId, `save "${dataType}"`);
    } catch (error) {
        return Promise.reject(error);
    }
    return enqueueMetaMutation(chatScopeKey(scope), () => setChatDataNow(chatId, dataType, snapshot, scope));
}

/**
 * Serialize a data-type read, validation/mutation, and durable save as one
 * chat-owned transaction. The mutator must be synchronous and return the next
 * complete value; it receives a clone of the freshest queued value.
 */
function mutateChatData(chatId, dataType, mutator) {
    let scope;
    try {
        scope = captureExpectedScope(chatId, `mutate "${dataType}"`);
    } catch (error) {
        return Promise.reject(error);
    }
    return enqueueMetaMutation(chatScopeKey(scope), async () => {
        const meta = getChatMeta(chatId, `mutate ${dataType}`, scope);
        if (!meta) throw new ChatScopeChangedError();

        const key = metaKey(dataType);
        const current = Object.prototype.hasOwnProperty.call(meta, key)
            ? deepClone(meta[key])
            : deepClone(DEFAULTS[dataType] ?? null);
        const next = mutator(current);
        if (next && typeof next.then === 'function') {
            throw new Error('NWST mutateChatData mutators must be synchronous.');
        }
        if (next === undefined) return deepClone(current);
        const snapshot = deepClone(next);
        await persistMeta(scope, [{ key, present: true, value: snapshot }]);
        return deepClone(snapshot);
    });
}

/**
 * Delete a specific data type for the current chat.
 * After deletion, getChatData returns the default value.
 *
 * @param {string} chatId - Accepted for API compatibility
 * @param {string} dataType
 * @returns {Promise<void>}
 */
async function deleteChatDataNow(chatId, dataType, scope) {
    const meta = getChatMeta(chatId, `delete ${dataType}`, scope);
    if (!meta) throw new Error(`Cannot delete "${dataType}": chat metadata is unavailable or the active chat changed.`);

    const key = metaKey(dataType);
    await persistMeta(scope, [{ key, present: false }]);
}

function deleteChatData(chatId, dataType) {
    let scope;
    try {
        scope = captureExpectedScope(chatId, `delete "${dataType}"`);
    } catch (error) {
        return Promise.reject(error);
    }
    return enqueueMetaMutation(chatScopeKey(scope), () => deleteChatDataNow(chatId, dataType, scope));
}

/**
 * Check whether data exists for a given data type in the current chat.
 *
 * @param {string} chatId - Accepted for API compatibility
 * @param {string} dataType
 * @returns {boolean}
 */
function chatDataExists(chatId, dataType) {
    const meta = getChatMeta(chatId, `exists ${dataType}`);
    if (!meta) return false;
    return meta[metaKey(dataType)] !== undefined;
}

/**
 * Get ALL data types for the current chat as a single bundle.
 * Used for export and snapshot operations.
 *
 * @param {string} chatId - Accepted for API compatibility
 * @returns {object}
 */
function getAllChatData(chatId) {
    const result = {};
    for (const dataType of Object.keys(DEFAULTS)) {
        result[dataType] = getChatData(chatId, dataType);
    }
    return result;
}

/**
 * Set ALL data types for the current chat at once.
 * Used for import operations and snapshot restoration.
 * Performs one stock queued chat save for the whole import transaction.
 *
 * @param {string} chatId - Accepted for API compatibility
 * @param {object} dataBundle - Object with data types as keys
 * @returns {Promise<void>}
 */
async function setAllChatDataNow(chatId, dataBundle, expectedData = null, scope) {
    if (!dataBundle) return;

    const meta = getChatMeta(chatId, 'bulk write', scope);
    if (!meta) {
        throw new Error('Cannot import NWST data: chat metadata is unavailable or the active chat changed.');
    }

    // Compare inside the serialized transaction, not before waiting in the queue.
    if (expectedData) {
        for (const [type, expected] of Object.entries(expectedData)) {
            if (JSON.stringify(getChatData(chatId, type)) !== JSON.stringify(expected)) {
                throw new Error('NWST data changed while this review was open. Refresh and review again.');
            }
        }
    }
    const expectations = [];

    for (const [dataType, value] of Object.entries(dataBundle)) {
        if (!Object.prototype.hasOwnProperty.call(DEFAULTS, dataType)) continue;
        let normalizedValue = deepClone(value);
        if (dataType === 'notebook' && normalizedValue && typeof normalizedValue === 'object') {
            // Older exports predate the Hidden Intentions Notebook ledger.
            // Materialize the empty section during import so the next export is
            // already canonical even before the first intention scan runs.
            if (!Array.isArray(normalizedValue.hiddenIntentions)) normalizedValue.hiddenIntentions = [];
        }
        if (dataType === 'hiddenIntentionsState' && normalizedValue && typeof normalizedValue === 'object') {
            // Never import an in-flight lock from a different browser/session.
            normalizedValue.scanInProgress = false;
            normalizedValue.backfillInProgress = false;
        }
        expectations.push({ key: metaKey(dataType), present: true, value: normalizedValue });
    }

    await persistMeta(scope, expectations);
}

function setAllChatData(chatId, dataBundle, expectedData = null) {
    // Validate and freeze the entire payload before the first metadata mutation.
    const snapshot = deepClone(dataBundle);
    const expected = expectedData == null ? null : deepClone(expectedData);
    let scope;
    try {
        scope = captureExpectedScope(chatId, 'import NWST data');
    } catch (error) {
        return Promise.reject(error);
    }
    return enqueueMetaMutation(chatScopeKey(scope), () => setAllChatDataNow(chatId, snapshot, expected, scope));
}

/**
 * Delete ALL NWST data for the current chat.
 * Removes all nwst: prefixed keys from chatMetadata.
 *
 * @param {string} chatId - Accepted for API compatibility
 * @returns {Promise<void>}
 */
async function deleteAllChatDataNow(chatId, scope) {
    const meta = getChatMeta(chatId, 'delete all', scope);
    if (!meta) throw new Error('Cannot clear NWST data: chat metadata is unavailable or the active chat changed.');

    const expectations = [];

    for (const dataType of Object.keys(DEFAULTS)) {
        expectations.push({ key: metaKey(dataType), present: false });
    }

    // Also clear standalone NWST metadata keys that aren't part of DEFAULTS.
    // Without this, clear-all would leave orphaned state — e.g. the notebook
    // undo history would still reference now-deleted bullets, and pressing Undo
    // could resurrect cleared data.
    const STANDALONE_KEYS = [
        'nwst:notebookHistory',
        'nwst:pendingEvents',
        'nwst:scannerState',
        'nwst:scansSinceReconcile'
    ];
    for (const key of STANDALONE_KEYS) {
        expectations.push({ key, present: false });
    }

    await persistMeta(scope, expectations);
}

function deleteAllChatData(chatId) {
    let scope;
    try {
        scope = captureExpectedScope(chatId, 'clear NWST data');
    } catch (error) {
        return Promise.reject(error);
    }
    return enqueueMetaMutation(chatScopeKey(scope), () => deleteAllChatDataNow(chatId, scope));
}

/**
 * Check if the current chat has ANY meaningful NWST content.
 * Used as a generic meaningful-content guard (for example, Batch Scan overwrite safety).
 * Scanner grounding is tracked separately in scannerState.groundingComplete.
 * Ignores auxiliary keys (settingContext, snapshots) — only checks
 * content keys that batch scan actually populates.
 *
 * @param {string} chatId - Accepted for API compatibility
 * @returns {boolean}
 */
function chatHasData(chatId) {
    const meta = getChatMeta(chatId, 'has data');
    if (!meta) {
        dlog('[NWST Storage] chatHasData: chatMetadata unavailable, returning false');
        return false;
    }

    // Key existence alone is not enough. Clear All, an empty import, or an old
    // temporal migration may leave a stored default-shaped object behind. That
    // must not trick the scanner into skipping warmup as though a batch scan had
    // populated the chat.
    const ws = meta[metaKey('worldState')];
    const day = ws?.currentDay || {};
    const hasCurrentDay = [
        day.dateDisplay, day.dateSub, day.season, day.weatherToday,
        day.flora, day.fauna, day.spiritualClimate
    ].some(value => String(value || '').trim().length > 0);
    const hasForecast = Array.isArray(ws?.forecast) && ws.forecast.length > 0;
    const hasMoonState = Array.isArray(ws?.moonPhases) && ws.moonPhases.length > 0;
    const hasConditionContent = ws?.conditions && Object.values(ws.conditions)
        .some(condition => String(condition?.content || '').trim().length > 0);
    const hasWorldState = Boolean(ws && (hasCurrentDay || hasForecast || hasMoonState || hasConditionContent));

    const events = meta[metaKey('events')];
    const hasEvents = Array.isArray(events) && events.length > 0;

    const notebook = meta[metaKey('notebook')];
    const hasNotebook = Boolean(notebook && [notebook.core, notebook.mystery]
        .filter(section => section && typeof section === 'object')
        .some(section => Object.values(section).some(list => Array.isArray(list) && list.length > 0)))
        || (Array.isArray(notebook?.secrets) && notebook.secrets.length > 0)
        || (Array.isArray(notebook?.hiddenIntentions) && notebook.hiddenIntentions.length > 0);

    const communities = meta[metaKey('communities')];
    const hasCommunities = Array.isArray(communities) && communities.length > 0;

    const found = [];
    if (hasWorldState) found.push('worldState');
    if (hasEvents) found.push('events');
    if (hasNotebook) found.push('notebook');
    if (hasCommunities) found.push('communities');

    dlog(`[NWST Storage] chatHasData: meaningful content found: ${found.join(', ') || 'none'}`);
    return found.length > 0;
}

/**
 * List all NWST data type keys present in the current chat's metadata.
 * Useful for diagnostics.
 *
 * @returns {string[]} Array of data type names (without the nwst: prefix)
 */
function listCurrentChatKeys() {
    const meta = getChatMeta();
    if (!meta) return [];

    const prefix = `${MODULE_NAME}:`;
    return Object.keys(meta)
        .filter(k => k.startsWith(prefix))
        .map(k => k.slice(prefix.length));
}

// ── One-time migration from extensionSettings → chatMetadata ──────────────

/**
 * Migrate any existing per-chat data from the old extensionSettings storage
 * to the new chatMetadata storage. Runs once per chat per session, only if
 * old data is found. Safe to call repeatedly — it checks before acting.
 *
 * After migration, the old data is removed from extensionSettings to prevent
 * the settings file from continuing to bloat.
 *
 * @param {string} chatId - The current chat ID
 * @returns {Promise<boolean>} True if migration was performed
 */
async function migrateLegacyData(chatId) {
    if (!chatId) return false;

    try {
        const ctx = SillyTavern.getContext();
        const legacyBucket = ctx.extensionSettings?.[MODULE_NAME]?.chatData?.[chatId];

        if (!legacyBucket || Object.keys(legacyBucket).length === 0) {
            return false; // Nothing to migrate
        }

        dlog(`[NWST Storage] Migrating legacy data for chatId="${chatId}" from extensionSettings → chatMetadata...`);

        // Only migrate if the new location is empty (don't overwrite newer data)
        if (chatHasData(chatId)) {
            dlog('[NWST Storage] New storage already has data — skipping migration to avoid overwrite.');
            return false;
        }

        // Copy each data type to the new location
        await setAllChatData(chatId, legacyBucket);

        // Remove the old data from extensionSettings to stop settings file bloat
        delete ctx.extensionSettings[MODULE_NAME].chatData[chatId];

        // Clean up empty chatData container if nothing left
        if (Object.keys(ctx.extensionSettings[MODULE_NAME].chatData || {}).length === 0) {
            delete ctx.extensionSettings[MODULE_NAME].chatData;
        }

        ctx.saveSettingsDebounced();

        dlog(`[NWST Storage] Migration complete for chatId="${chatId}". Old data removed from extensionSettings.`);
        return true;

    } catch (e) {
        console.error('[NWST Storage] Migration failed (non-fatal):', e);
        return false;
    }
}

// ── Exports ───────────────────────────────────────────────────────────────

export {
    // Core CRUD
    getChatData,
    setChatData,
    mutateChatData,
    deleteChatData,
    chatDataExists,

    // Bulk operations
    getAllChatData,
    setAllChatData,
    deleteAllChatData,

    // Utilities
    listCurrentChatKeys,
    chatHasData,

    // Migration
    migrateLegacyData,

    // Defaults
    DEFAULT_WORLD_STATE,
    DEFAULT_EVENTS,
    DEFAULT_NOTEBOOK,
    DEFAULT_COMMUNITIES,
    DEFAULT_SETTING_CONTEXT,
    DEFAULT_SETTING_CONTEXT_PROFILES,
    DEFAULT_WEATHER_PROFILES,
    DEFAULT_SEASON_CONFIG,
    DEFAULT_CALENDAR_CONFIG,
    DEFAULT_MOON_CONFIG,
    DEFAULT_MOON_PHENOMENON_OVERRIDES,
    DEFAULT_START_DATE,
    DEFAULT_ERA_PIN,
    DEFAULT_SNAPSHOTS,
    DEFAULT_CONTEXT_SNAPSHOTS,
    DEFAULT_ALIAS_REGISTRY,
    DEFAULT_ALIAS_BLACKLIST,
    DEFAULT_SECRETS_SIDECAR_STATE,
    DEFAULT_HIDDEN_INTENTIONS_REPAIR_BACKUP,
    DEFAULT_SECRETS_META,
    DEFAULTS,

    // Persistence diagnostics for callers that need to distinguish a confirmed
    // host failure from a readback whose outcome is uncertain.
    MetadataPersistenceError,
    MetadataPersistenceUncertainError,
    ChatScopeChangedError
};
