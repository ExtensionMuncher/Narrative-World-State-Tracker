import {INITIALIZATION_KEY, markInitializationUncertain, pendingInitialization} from '../llm/initializationRecovery.js?v=1.4.7';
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
import { packWeatherSnapshots, unpackWeatherSnapshots, hasPackedWeatherSnapshots, projectWeatherSnapshotRows, readWeatherSnapshotRow } from './weatherSnapshotCodec.js?v=1.4.7';
import {packContextSnapshots,unpackContextSnapshots,hasPackedContextSnapshots,projectContextSnapshotHeaders,readContextSnapshotRow} from './contextSnapshotCodec.js?v=1.4.7';
import { ART_KEYS, decodeRiskBundle, encodeRiskBundle, validateRiskSnapshots, mergeRiskImport, rebaseRisk, rewindRisk, elapsed } from './ambientRiskTimeline.js?v=1.4.7';
import { reservePotentialExposure } from './rumorExposure.js?v=1.4.7';
import { reconcileSecretGrants } from './rumorProjection.js?v=1.4.7';
import { defaultRumorMill, defaultRumorControls, normalizeRumorMill, normalizeRumorControls } from './rumorSchema.js?v=1.4.7';
import { CHARACTER_KEYS, CHARACTER_STATE, CHARACTER_CONTROLS, IDENTITY_SOURCE_KEYS, decodeCharacterBundle,
    encodeCharacterBundle, seedLegacyCharacterBundle, rewindCharacterBundle, validateCharacterSnapshots } from './characterLibraryPersistence.js?v=1.4.7';
import { projectLegacyIdentitySources } from './characterLibraryPersistence.js?v=1.4.7';
import { communityMetadata, upgradeCommunityMembership, maintainCommunityIdentities, projectRiskCommunities } from './communityMembership.js?v=1.4.7';
import { defaultCharacterLibraryState, defaultCharacterLibraryControls, invalid, nameKey } from './characterLibrarySchema.js?v=1.4.7';
import { dlog } from "../lib/debug.js?v=1.4.7";
import { getActiveStoryOperation, getStoryOperationEpoch } from '../lib/storyOperationLock.js?v=1.4.7';
import { captureChatScope, chatScopeKey, isChatScopeActive } from '../utils.js?v=1.4.7';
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
    backfillSourceRevision: '',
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
    [INITIALIZATION_KEY]: null,
    ambientRiskState: null,
    ambientRiskControls: null,
    characterLibraryState: defaultCharacterLibraryState(),
    characterLibraryControls: defaultCharacterLibraryControls(),
    rumorMill: defaultRumorMill(),
    rumorControls: defaultRumorControls(),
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
// A lost native response is not a failed save. Do not offer the optimistic
// candidate to shared readers or retry it against the same loaded metadata.
// A cold reopen loads the authoritative native header and validates both keys.
const uncertainCharacterLibrary = new WeakSet();
const pendingCharacterWrites=new Map();
const characterPhysicalKey=scope=>scope?JSON.stringify([scope.ownerType,scope.ownerId,scope.chatId]):null;
const uncertainRisk=new WeakSet();
const uncertainWeather=new WeakSet();
const pendingWeatherWrites=new Map();
function weatherUncertain(meta, scope) {
    const owner=pendingWeatherWrites.get(characterPhysicalKey(scope));
    if(owner&&owner!==meta)uncertainWeather.add(meta);
    if(uncertainWeather.has(meta))throw new MetadataPersistenceUncertainError("Weather save status is uncertain. Reopen the chat before retrying.");
}
const pendingRiskWrites=new Map();
const riskMetaKeys=new Set(ART_KEYS.map(k=>'nwst:'+k));
// Prompt-only fence; does not change the native transaction or reader contract.
const riskPromptFences=new WeakMap(),pendingRiskPromptWrites=new Map();
function invalidateRiskPrompt(){try{globalThis.window?.__nwstInvalidateAmbientRiskInjection?.();}catch{}}
export function isAmbientRiskPromptCurrent(chatId){
    try{
        const scope=captureChatScope();
        if(!scope?.metadataRef||scope.chatId!==String(chatId))return false;
        const f=riskPromptFences.get(scope.metadataRef);
        const physical=characterPhysicalKey(scope);
        const owner=pendingRiskPromptWrites.get(physical);
        if(owner&&owner!==scope.metadataRef){
            riskPromptFences.set(scope.metadataRef,{pending:false,uncertain:true});return false;
        }
        if(f?.pending||f?.uncertain||owner||pendingRiskWrites.has(physical)||pendingCharacterWrites.has(physical))return false;
        riskUncertain(scope.metadataRef);characterUncertain(scope.metadataRef);
        return isChatScopeActive(scope);
    }catch{return false;}
}

function riskUncertain(meta){
    const owner=pendingRiskWrites.get(characterPhysicalKey(captureChatScope()));
    if(owner&&owner!==meta)uncertainRisk.add(meta);
    if(uncertainRisk.has(meta))throw new MetadataPersistenceUncertainError('ART save status is uncertain. Reopen the chat to reconcile before retrying.');
}
function rawRiskBundle(meta){riskUncertain(meta);return decodeRiskBundle(meta,'nwst:');}
const characterMetaKeys = new Set(CHARACTER_KEYS.map(k=>'nwst:'+k));
function characterUncertain(meta) {
    const owner=pendingCharacterWrites.get(characterPhysicalKey(captureChatScope()));
    // Reopening the same physical chat before its old native response arrives
    // may load a stale header. That instance must reopen again after settlement.
    if(owner&&owner!==meta)uncertainCharacterLibrary.add(meta);
    if(uncertainCharacterLibrary.has(meta))throw new MetadataPersistenceUncertainError(
        'Character Library save status is uncertain. Reopen the chat to reconcile before retrying.');
}
function rawCharacterBundle(meta) {
    characterUncertain(meta);
    return decodeCharacterBundle(meta,'nwst:');
}

// A live candidate may reflect an uncertain native response. Future read-only
// consumers must require both this gate and the matching reservation.
const uncertainRumorExposure = new WeakSet();
// Authorization has a narrower lifetime than exposure reservations. A
// semantic commit stages its own exposure ledger, so that ordinary pending
// reservation must not invalidate the permission which authorized the job.
// Permission-affecting writes, however, retire every previously captured
// authorization immediately, even before an asynchronous native receipt.
const rumorPermissionFences = new WeakMap();
function rumorPermissionFence(meta) {
    let fence=rumorPermissionFences.get(meta);
    if(!fence){fence={epoch:0,pending:false,uncertain:false};rumorPermissionFences.set(meta,fence);}
    return fence;
}
// Main-prompt registration must not retain a previous confirmed variant
// while a relevant native candidate is pending or has an uncertain receipt.
const rumorPromptFences = new WeakMap();
export function isRumorPromptCurrent(chatId) {
    const meta=getChatMeta(chatId,'rumor prompt validity');
    const fence=meta&&rumorPromptFences.get(meta);
    return Boolean(meta&&!fence?.pending&&!fence?.uncertain);
}
function refreshRumorPrompt(){
    try{globalThis.window?.__nwstRefreshRumorInjection?.();}catch{}
}
export function isRumorExposureDurable(chatId) {
    const meta=getChatMeta(chatId,'rumor exposure durability');
    return Boolean(meta&&!uncertainRumorExposure.has(meta)&&!rumorPermissionFences.get(meta)?.pending&&!rumorPermissionFences.get(meta)?.uncertain);
}
export function captureRumorPermissionValidity(chatId) {
    const scope=captureExpectedScope(chatId,'capture rumor permission validity');
    const meta=getChatMeta(chatId,'capture rumor permission validity',scope);
    const fence=rumorPermissionFence(meta), epoch=fence.epoch;
    const initiallyDurable=isRumorExposureDurable(chatId);
    return ()=>initiallyDurable&&isChatScopeActive(scope)&&fence.epoch===epoch&&!fence.pending&&!fence.uncertain;
}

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

function normalizeDataValue(dataType, value) {
    if (dataType === 'snapshots') {validateCharacterSnapshots(value);validateRiskSnapshots(value);}
    if (dataType === 'rumorMill') return normalizeRumorMill(value);
    if (dataType === 'rumorControls') return normalizeRumorControls(value);
    return value;
}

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
async function persistInsideOwnedQueueSlot(scope, adapter, meta, expectations, validate = null) {
    const originalFetch = globalThis.fetch;
    if (typeof originalFetch !== 'function') {
        throw new MetadataPersistenceUncertainError('SillyTavern fetch is unavailable; NWST cannot observe the native save result.');
    }

    const endpoint = nativeSaveEndpoint(scope);
    let candidateResult = null;
    let candidateStarted = false;
    let candidateRejected = null;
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

        if (!candidateStarted && !candidateRejected) {
            // RM03-01: the carrier's await is an invalidation window. Check
            // ownership and the original transaction guard with the confirmed
            // metadata still live, immediately before taking the native-owned
            // snapshot. No await may separate this check from snapshot capture.
            try {
                if (!isChatScopeActive(scope)) throw new ChatScopeChangedError();
                if (validate) validate();
            } catch (error) {
                // No candidate was sent: this is a definite cancellation,
                // not an uncertain native result. Let the ordinary carrier
                // settle normally so the host releases its save slot.
                candidateRejected = error instanceof Error ? error : new Error('NWST mutation is no longer valid.');
            }
        }

        if (!candidateStarted && !candidateRejected) {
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
                if(candidateResult?.transportError && expectations.some(e=>characterMetaKeys.has(e.key)))
                    uncertainCharacterLibrary.add(meta);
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

    if (candidateRejected) throw candidateRejected;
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
async function persistMeta(expectedScope, expectations = [], validate = null) {
    // This executes at the existing NWST metadata-queue head. Snapshot
    // staging and permission reconciliation both contain awaits; invalidate
    // old permission-bearing captures before either can yield.
    const meta=expectedScope&&isChatScopeActive(expectedScope)
        ? getChatMeta(expectedScope.chatId,'stage rumor authorization',expectedScope) : null;
    // Whole-chat native save carries all metadata. Fence the affected loaded
    // conversation after ambiguous ART writes, rather than overwrite a possible commit.
    if(meta){riskUncertain(meta);weatherUncertain(meta,expectedScope);}
    const riskPair=expectations.filter(e=>riskMetaKeys.has(e.key));
    const riskWrite=!!meta&&(riskPair.length>0||ART_KEYS.some(k=>meta[metaKey(k)]!=null)&&expectations.some(e=>e.key===metaKey('snapshots')||e.key===metaKey('worldState')));
    if(riskPair.length){
        if(meta&&ART_KEYS.some(k=>meta[metaKey(k)]!=null)&&riskPair.every(e=>!e.present)&&getActiveStoryOperation(expectedScope.chatId))throw Error('Cannot reset ART during a story operation.');
        if(riskPair.length!==2||riskPair[0].key===riskPair[1].key||riskPair[0].present!==riskPair[1].present)throw Error('ART requires an atomic pair.');
        if(riskPair[0].present)decodeRiskBundle(Object.fromEntries(riskPair.map(e=>[e.key,e.value])),'nwst:');
    }
    if(riskWrite){
        const existing=rawRiskBundle(meta);
        const worldChange=expectations.find(e=>e.key===metaKey('worldState'));
        const proposedWorld=worldChange?.present?worldChange.value:meta[metaKey('worldState')]??DEFAULTS.worldState;
        if(riskPair.length&&riskPair[0].present){
            const proposed=decodeRiskBundle(Object.fromEntries(riskPair.map(e=>[e.key,e.value])),'nwst:');
            if(proposed&&proposed.state.cursor!==elapsed(proposedWorld))throw Error('ART pair cursor does not match world.');
        }else if(!riskPair.length&&existing&&worldChange){
            if(!worldChange.present)throw Error('Cannot delete world state with ART initialized.');
            if(elapsed(proposedWorld)!==elapsed(meta[metaKey('worldState')]??DEFAULTS.worldState)){
                const active=getActiveStoryOperation(expectedScope.chatId);
                const snapshots=projectWeatherSnapshotRows(meta[metaKey('snapshots')]??{},['pendingDayAdvance','pendingTimeSkip']);
                if(!active||Object.values(snapshots).filter(s=>s?.pendingDayAdvance||s?.pendingTimeSkip).length!==1)throw Error('ART elapsed-day change requires a story boundary.');
            }
        }
        if(existing&&!riskPair.length&&expectations.some(e=>e.key===metaKey('snapshots'))){
            const incoming=expectations.find(e=>e.key===metaKey('snapshots'));
            if(existing.state.cursor!==elapsed(proposedWorld)&&(!incoming.present||!Object.values(incoming.value??{}).some(s=>s?.pendingDayAdvance||s?.pendingTimeSkip)))throw Error('ART pending marker cannot be cleared separately from timeline.');
        }
        const keys=[...ART_KEYS,'snapshots','worldState'];
        const baseline=keys.map(k=>JSON.stringify(meta[metaKey(k)]));
        const previous=validate;validate=()=>{previous?.();riskUncertain(meta);if(keys.some((k,i)=>JSON.stringify(meta[metaKey(k)])!==baseline[i]))throw Error('ART timeline inputs changed before native save.');};
    }
    const characterWrite=!!meta&&expectations.some(e=>characterMetaKeys.has(e.key));
    const physical=characterPhysicalKey(expectedScope);
    if(characterWrite){
        characterUncertain(meta);
        const pair=expectations.filter(e=>characterMetaKeys.has(e.key));
        if(pair.length!==2||pair[0].key===pair[1].key||pair[0].present!==pair[1].present)
            invalid('Character Library must be written or cleared as a complete pair.');
        if(pair[0].present)decodeCharacterBundle(Object.fromEntries(pair.map(e=>[e.key,e.value])),'nwst:');
        const baseline=CHARACTER_KEYS.map(k=>JSON.stringify(meta[metaKey(k)]));
        const prev=validate;
        validate=()=>{
            prev?.();
            characterUncertain(meta);
            if(CHARACTER_KEYS.some((k,i)=>JSON.stringify(meta[metaKey(k)])!==baseline[i]))
                throw new Error('Character Library changed before native snapshot.');
        };
    }
    const controlsKey=metaKey('rumorControls');
    const previous=meta?.[controlsKey]?.secretPermissions||{};
    const incoming=expectations.find(e=>e.key===controlsKey);
    const next=incoming?(incoming.present?incoming.value?.secretPermissions||{}:{}):previous;
    const hasGrants=Object.keys(previous).length>0||Object.keys(next).length>0;
    const permissionChange=!!meta&&hasGrants&&(
        JSON.stringify(previous)!==JSON.stringify(next)||
        expectations.some(e=>e.key===metaKey('notebook')||e.key===metaKey('settingContextProfiles'))||
        (incoming&&JSON.stringify(meta?.[controlsKey]?.revokedSecretGrants||[])!==JSON.stringify(incoming.value?.revokedSecretGrants||[])));
    const fence=permissionChange?rumorPermissionFence(meta):null;
    const promptKeys=new Set(['rumorMill','rumorControls','notebook','settingContext','settingContextProfiles','communities','events','worldState'].map(metaKey));
    const affectsPrompt=!!meta&&expectations.some(e=>promptKeys.has(e.key));
    let promptFence=meta&&rumorPromptFences.get(meta);
    if(affectsPrompt){
        if(!promptFence){promptFence={pending:false,uncertain:false};rumorPromptFences.set(meta,promptFence);}
        promptFence.pending=true;
        refreshRumorPrompt();
    }
    if(fence){
        fence.epoch++;fence.pending=true;
        try{globalThis.window?.nwstRefreshRumorMill?.();}catch{}
    }
    // Any current eligibility/identity/chronology input invalidates a captured
    // ART packet before native ownership or provider prompt assembly can yield.
    const riskPromptKeys=new Set([...ART_KEYS,...CHARACTER_KEYS,...IDENTITY_SOURCE_KEYS,'snapshots','worldState'].map(metaKey));
    const affectsRiskPrompt=!!meta&&expectations.some(e=>riskPromptKeys.has(e.key));
    let riskPromptFence=meta&&riskPromptFences.get(meta);
    if(affectsRiskPrompt){
        if(!riskPromptFence){riskPromptFence={pending:false,uncertain:false};riskPromptFences.set(meta,riskPromptFence);}
        riskPromptFence.pending=true;pendingRiskPromptWrites.set(physical,meta);invalidateRiskPrompt();
    }
    if(characterWrite)pendingCharacterWrites.set(physical,meta);
    const weatherWrite=!!meta&&expectations.some(e=>e.key===metaKey("weatherProfiles"));
    const weatherIncoming=weatherWrite&&expectations.find(e=>e.key===metaKey('weatherProfiles'));
    const profileIds=value=>Array.isArray(value?.profiles)?value.profiles.filter(p=>p&&typeof p==='object'&&!Array.isArray(p)).map((p,i)=>String(p.id||`weather_profile_${i+1}`)):[];
    const oldWeatherIds=weatherWrite?profileIds(meta[metaKey('weatherProfiles')]):[];
    const newWeatherIds=profileIds(weatherIncoming?.value);
    if(weatherWrite)pendingWeatherWrites.set(physical,meta);
    if(riskWrite)pendingRiskWrites.set(physical,meta);
    try {
        await persistMetaCandidate(expectedScope,expectations,validate);
        if(weatherWrite&&(!weatherIncoming.present||oldWeatherIds.some(id=>!newWeatherIds.includes(id))))bumpWeatherAssessmentEpoch(meta);
        if(fence)fence.uncertain=false;
        // Confirmed rumor persistence carries the entire current metadata
        // snapshot, resolving earlier authorization uncertainty as well.
        else if(meta&&expectations.some(e=>e.present&&(e.key===metaKey('rumorMill')||e.key===controlsKey))){
            const prior=rumorPermissionFences.get(meta);
            if(prior?.uncertain){
                prior.uncertain=false;
                try{globalThis.window?.nwstRefreshRumorMill?.();}catch{}
            }
        }
        if(promptFence)promptFence.uncertain=false;
    }catch(error){
        if(error?.code==='NWST_PERSISTENCE_UNCERTAIN' && (pendingInitialization(meta?.[metaKey(INITIALIZATION_KEY)])||expectations.some(e=>e.key===metaKey(INITIALIZATION_KEY))))markInitializationUncertain(meta);
        if(riskWrite&&error?.code==='NWST_PERSISTENCE_UNCERTAIN')uncertainRisk.add(meta);
        if(weatherWrite&&error?.code==='NWST_PERSISTENCE_UNCERTAIN')uncertainWeather.add(meta);
        if(characterWrite&&error?.code==='NWST_PERSISTENCE_UNCERTAIN')uncertainCharacterLibrary.add(meta);
        if(fence&&error?.code==='NWST_PERSISTENCE_UNCERTAIN')fence.uncertain=true;
        if(affectsPrompt&&error?.code==='NWST_PERSISTENCE_UNCERTAIN')promptFence.uncertain=true;
        if(affectsRiskPrompt&&error?.code==='NWST_PERSISTENCE_UNCERTAIN')riskPromptFence.uncertain=true;
        throw error;
    }finally{
        if(weatherWrite){const active=captureChatScope();if(characterPhysicalKey(active)===physical&&active.metadataRef!==meta&&active.metadataRef)uncertainWeather.add(active.metadataRef);if(pendingWeatherWrites.get(physical)===meta)pendingWeatherWrites.delete(physical);}
        if(riskWrite){const active=captureChatScope();if(characterPhysicalKey(active)===physical&&active.metadataRef!==meta&&active.metadataRef)uncertainRisk.add(active.metadataRef);if(pendingRiskWrites.get(physical)===meta)pendingRiskWrites.delete(physical);}
        if(characterWrite){
            const active=captureChatScope();
            if(characterPhysicalKey(active)===physical&&active.metadataRef!==meta&&active.metadataRef)
                uncertainCharacterLibrary.add(active.metadataRef);
            if(pendingCharacterWrites.get(physical)===meta)pendingCharacterWrites.delete(physical);
        }
        if(fence){
            fence.pending=false;
            try{globalThis.window?.nwstRefreshRumorMill?.();}catch{}
        }
        if(affectsRiskPrompt){
            riskPromptFence.pending=false;
            const active=captureChatScope();
            if(characterPhysicalKey(active)===physical&&active.metadataRef&&active.metadataRef!==meta)riskPromptFences.set(active.metadataRef,{pending:false,uncertain:true});
            if(pendingRiskPromptWrites.get(physical)===meta)pendingRiskPromptWrites.delete(physical);
            invalidateRiskPrompt();
        }
        if(affectsPrompt)promptFence.pending=false;
        if(promptFence)refreshRumorPrompt();
    }
}

async function persistMetaCandidate(expectedScope, expectations = [], validate = null) {
    const ctx = SillyTavern.getContext();
    const currentChatId = ctx?.chatId || null;
    if (!currentChatId || !expectedScope || !isChatScopeActive(expectedScope)) {
        const error = new ChatScopeChangedError(`Refused stale metadata save: expected conversation "${expectedScope?.chatId || ''}", active chat is "${currentChatId}".`);
        console.warn('[NWST Storage]', error.message);
        throw error;
    }

    const meta = getChatMeta(expectedScope.chatId, 'stage metadata persistence', expectedScope);
    if (!meta) throw new ChatScopeChangedError();
    // Reserve claim variants at the native transaction boundary, including
    // author, semantic, direct, snapshot and import writes. Ordinary NWST
    // writes never enter this path. Existing ledger history survives partial
    // or older imports; explicit deletion of all NWST keys remains separate.
    const stateKey=metaKey('rumorMill'), controlsKey=metaKey('rumorControls'), notebookKey=metaKey('notebook');
    const hasSecretGrants=Object.keys(meta[controlsKey]?.secretPermissions||{}).length>0;
    const clearAll=Object.keys(DEFAULTS).every(k=>expectations.some(e=>e.key===metaKey(k)&&!e.present));
    const rumorTransaction=!clearAll&&(expectations.some(e=>e.present&&(e.key===stateKey||e.key===controlsKey))||
        (hasSecretGrants&&expectations.some(e=>e.key===notebookKey||e.key===controlsKey))||
        (meta[controlsKey]?.revokedSecretGrants?.length>0&&expectations.some(e=>e.key===controlsKey)));
    if(rumorTransaction) {
        const keys=[stateKey,controlsKey,notebookKey];
        const baseline=keys.map(k=>JSON.stringify(meta[k]));
        const incoming=k=>expectations.find(e=>e.key===k&&e.present)?.value;
        const previous=normalizeRumorControls(meta[controlsKey]??DEFAULTS.rumorControls);
        const proposed=normalizeRumorControls(expectations.some(e=>e.key===controlsKey&&!e.present)?DEFAULTS.rumorControls:incoming(controlsKey)??previous);
        const state=normalizeRumorMill(incoming(stateKey)??meta[stateKey]??DEFAULTS.rumorMill);
        const notebooks=[meta[notebookKey]??DEFAULTS.notebook];
        if(incoming(notebookKey))notebooks.push(incoming(notebookKey));
        const afterNotebook=expectations.some(e=>e.key===notebookKey)?incoming(notebookKey)??DEFAULTS.notebook:notebooks[0];
        const reconciled=await reconcileSecretGrants(previous,proposed,notebooks[0],afterNotebook);
        const reserved=await reservePotentialExposure(state,reconciled,previous,notebooks);
        if(JSON.stringify(reserved)!==JSON.stringify(proposed)) {
            reserved.revision=Math.max(proposed.revision,previous.revision+1);
            expectations=expectations.filter(e=>e.key!==controlsKey);
            expectations.push({key:controlsKey,present:true,value:normalizeRumorControls(reserved)});
        }
        const priorValidate=validate;
        validate=()=>{
            priorValidate?.();
            if(keys.some((k,i)=>JSON.stringify(meta[k])!==baseline[i]))throw new Error('Rumor reservation inputs changed before persistence.');
        };
        validate();
    }
    // Encode only inside the existing native transaction, after logical
    // validation. Legacy histories are compacted on the next successful NWST
    // save, never by a separate startup write. A rejected carrier leaves the
    // original bytes intact. Existing compact rows remain untouched on small
    // unrelated writes; clear/reset still deletes the entire slot atomically.
    const snapshotKey = metaKey('snapshots');
    const incomingSnapshots = expectations.find(e => e.key === snapshotKey);
    if (incomingSnapshots?.present) {
        const packed = packWeatherSnapshots(incomingSnapshots.value);
        expectations = expectations.map(e => e === incomingSnapshots ? {...e,value:packed} : e);
    } else if (!incomingSnapshots && meta[snapshotKey] && !hasPackedWeatherSnapshots(meta[snapshotKey])) {
        const original = meta[snapshotKey];
        const packed = packWeatherSnapshots(original);
        if (packed !== original) {
            const baseline = JSON.stringify(original);
            const priorValidate = validate;
            validate = () => {
                priorValidate?.();
                if (JSON.stringify(meta[snapshotKey]) !== baseline) throw Error('Snapshot history changed before native migration.');
            };
            expectations = [...expectations,{key:snapshotKey,present:true,value:packed}];
        }
    }
    const contextKey=metaKey('contextSnapshots');
    const incomingContext=expectations.find(e=>e.key===contextKey);
    if(incomingContext?.present){
        const packed=packContextSnapshots(incomingContext.value);
        expectations=expectations.map(e=>e===incomingContext?{...e,value:packed}:e);
    }else if(!incomingContext&&Array.isArray(meta[contextKey])){
        const original=meta[contextKey],packed=packContextSnapshots(original);
        if(packed!==original){
            const baseline=JSON.stringify(original),priorValidate=validate;
            validate=()=>{priorValidate?.();if(JSON.stringify(meta[contextKey])!==baseline)throw Error('Context snapshot history changed before native migration.');};
            expectations=[...expectations,{key:contextKey,present:true,value:packed}];
        }
    }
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

    const alreadyUncertain=uncertainRumorExposure.has(meta);
    const refreshPermissions=()=>{if(hasSecretGrants||expectations.some(e=>e.key===controlsKey&&Object.keys(e.value?.secretPermissions||{}).length)){
        try{globalThis.window?.nwstRefreshRumorMill?.();}catch{}
    }};
    if(rumorTransaction){uncertainRumorExposure.add(meta);refreshPermissions();}
    try {
        await persistInsideOwnedQueueSlot(expectedScope, adapter, meta, expectations, validate);
        if(rumorTransaction)uncertainRumorExposure.delete(meta);
    } catch(error) {
        if(rumorTransaction&&!alreadyUncertain&&error?.code!=='NWST_PERSISTENCE_UNCERTAIN')uncertainRumorExposure.delete(meta);
        throw error;
    }finally{if(rumorTransaction)refreshPermissions();}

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

    if(ART_KEYS.includes(dataType)){const b=rawRiskBundle(meta);return deepClone(b?(dataType===ART_KEYS[0]?b.state:b.controls):null);}
    if(CHARACTER_KEYS.includes(dataType)){
        const decoded=rawCharacterBundle(meta);
        return deepClone(dataType===CHARACTER_STATE?decoded.library.state:decoded.library.controls);
    }
    const stored = meta[metaKey(dataType)];
    if (stored === undefined || stored === null) {
        return deepClone(DEFAULTS[dataType] ?? null);
    }

    return dataType === 'snapshots' ? unpackWeatherSnapshots(stored) : dataType==='contextSnapshots'?unpackContextSnapshots(stored):deepClone(stored);
}

// Exact scoped native archive readers. Validate all refs before projecting any
// header; no cache, no raw-marker bypass, no mutable internal references.
export function getStorySnapshotHeaders(chatId,fields=['pendingDayAdvance','pendingTimeSkip']){
    const meta=getChatMeta(chatId,'read story snapshot headers');
    if(!meta)throw new ChatScopeChangedError();
    return projectWeatherSnapshotRows(meta[metaKey('snapshots')]??{},fields);
}
export function hasPendingStorySnapshot(chatId){
    return Object.values(getStorySnapshotHeaders(chatId)).some(s=>s?.pendingDayAdvance||s?.pendingTimeSkip);
}
export function getStorySnapshotRow(chatId,key){
    const meta=getChatMeta(chatId,'read story snapshot row');
    if(!meta)throw new ChatScopeChangedError();
    return readWeatherSnapshotRow(meta[metaKey('snapshots')]??{},key);
}
export function captureStorySnapshotView(chatId,fields){
    const scope=captureExpectedScope(chatId,'capture story snapshots');
    const meta=getChatMeta(chatId,'capture story snapshots',scope);
    if(!meta)throw new ChatScopeChangedError();
    const key=metaKey('snapshots'),raw=meta[key]??{},baseline=JSON.stringify(raw);
    const rows=projectWeatherSnapshotRows(raw,fields);
    return {rows,validate:()=>isChatScopeActive(scope)&&JSON.stringify(meta[key]??{})===baseline};
}
export function getContextSnapshotHeaders(chatId){
    const meta=getChatMeta(chatId,'read context snapshot headers');
    if(!meta)throw new ChatScopeChangedError();
    return projectContextSnapshotHeaders(meta[metaKey('contextSnapshots')]??[]);
}
// A rendered list is only valid for its exact physical owner and carrier.
// Capture raw serialization, not expanded weather payloads. This prevents an
// old DOM row from acting on a replacement imported under the same ID.
export function captureContextSnapshotView(chatId){
    const scope=captureExpectedScope(chatId,'capture context snapshots');
    const meta=getChatMeta(chatId,'capture context snapshots',scope);
    if(!meta)throw new ChatScopeChangedError();
    const key=metaKey('contextSnapshots'),raw=meta[key]??[],baseline=JSON.stringify(raw);
    const rows=projectContextSnapshotHeaders(raw);
    return {rows,validate:()=>isChatScopeActive(scope)&&JSON.stringify(meta[key]??[])===baseline};
}
export function getContextSnapshotRow(chatId,id){
    const meta=getChatMeta(chatId,'read context snapshot row');
    if(!meta)throw new ChatScopeChangedError();
    return readContextSnapshotRow(meta[metaKey('contextSnapshots')]??[],id);
}
// Diagnostics contain counts/bytes only; logical expansion is explicit.
export function getStorageDiagnostics(chatId,{logical=false}={}){
    const scope=captureExpectedScope(chatId,'inspect storage sizes');
    const meta=getChatMeta(chatId,'inspect storage sizes',scope);
    if(!meta)throw new ChatScopeChangedError();
    const bytes=v=>new TextEncoder().encode(JSON.stringify(v)??'').length;
    const nativeEntries=Object.entries(meta).filter(([k])=>k.startsWith('nwst:'));
    const entries=nativeEntries.filter(([k])=>Object.hasOwn(DEFAULTS,k.slice(5)));
    const result=entries.map(([key,value])=>{
        const type=key.slice(5),row={key:type,nativeBytes:bytes(value)};
        if(type==='snapshots'||type==='contextSnapshots'){
            try{
                const context=type==='contextSnapshots';
                const headers=context?projectContextSnapshotHeaders(value):projectWeatherSnapshotRows(value,[]);
                row.count=Object.keys(headers).length;row.encoding=context?(hasPackedContextSnapshots(value)?'context pool v1':'plain'):(hasPackedWeatherSnapshots(value)?'weather pool v1':'plain');row.validation='valid';
                const nativeWeather=context?(hasPackedContextSnapshots(value)?Object.values(value.rows).map(r=>r.weatherSimulationSnapshot):value.map(r=>r?.payload?.weatherProfilesSnapshot)):Object.values(value).map(r=>r?.weatherSimulationSnapshot);
                row.nativeWeatherBytes=nativeWeather.reduce((n,v)=>n+bytes(v),0);row.nativeOtherBytes=row.nativeBytes-row.nativeWeatherBytes;
                if(logical){const data=context?unpackContextSnapshots(value):unpackWeatherSnapshots(value);row.logicalBytes=bytes(data);
                    if(!context){row.weatherBytes=Object.values(data).reduce((n,r)=>n+bytes(r?.weatherSimulationSnapshot),0);row.otherBytes=row.logicalBytes-row.weatherBytes;}
                    else{row.weatherBytes=data.reduce((n,r)=>n+bytes(r?.payload?.weatherProfilesSnapshot),0);row.otherBytes=row.logicalBytes-row.weatherBytes;}
                }
            }catch{row.validation='invalid';}
        }else if(type==='weatherProfiles'){row.count=Array.isArray(value?.profiles)?value.profiles.length:0;row.runtimeBytes=(Array.isArray(value?.profiles)?value.profiles:[]).reduce((n,p)=>n+bytes(p?.naturalHazardRuntime),0);row.profileSizes=(Array.isArray(value?.profiles)?value.profiles:[]).map((p,index)=>({index:index+1,bytes:bytes(p),runtimeBytes:bytes(p?.naturalHazardRuntime)}));}
        return row;
    });
    const unknown=nativeEntries.filter(([k])=>!Object.hasOwn(DEFAULTS,k.slice(5)));
    return {keys:result,unknownKeyCount:unknown.length,unknownNativeBytes:unknown.length?bytes(Object.fromEntries(unknown)):0,totalNativeBytes:bytes(Object.fromEntries(nativeEntries)),logicalRequested:logical};
}

/**
 * Set (save) a specific data type for the current chat.
 * Deep clones the value before storing.
 * Persists through the same-tab stock save queue and native-result boundary.
 *
 * @param {string} chatId - Accepted for API compatibility
 * @param {string} dataType
 * @param {*} value - JSON-serializable value to store
 * Optional synchronous validate callback on setChatData: check at queue head
 * and native snapshot with the original destination baseline. Legacy callers
 * omit it and retain the original save behavior.
 * @returns {Promise<void>}
 */
async function setChatDataNow(chatId, dataType, value, scope, validate = null) {
    const meta = getChatMeta(chatId, `write ${dataType}`, scope);
    if (!meta) {
        throw new Error(`Cannot save "${dataType}": chat metadata is unavailable or the active chat changed.`);
    }

    const key = metaKey(dataType);
    const snapshot = normalizeDataValue(dataType, deepClone(value));
    const check = validate ? (insideOwnedMutation = false) => {
        const result = insideOwnedMutation && dataType === 'notebook' && typeof validate.ownedNotebookMutation === 'function'
            ? validate.ownedNotebookMutation() : validate();
        if (result !== true) throw new Error('NWST mutation is no longer valid.');
    } : null;
    // The first validation runs at queue head, before this transaction owns
    // any permission/exposure fence. Only subsequent checks within this same
    // serialized mutation may distinguish its own pending fence.
    check?.();
    // Pair explicit identity-source corrections with affected current roster
    // reconciliation. Do not backfill non-temporal community prose on rewind.
    if(['aliasRegistry','secretsMeta'].includes(dataType)&&
        JSON.stringify(getChatData(chatId,dataType))!==JSON.stringify(snapshot)&&
        !getActiveStoryOperation(chatId)&&Object.prototype.hasOwnProperty.call(meta,metaKey(CHARACTER_STATE))){
        const {initialized,library}=rawCharacterBundle(meta);
        if(initialized&&!library.state.rosterRewindHold&&(library.controls.communityAdmissionVersion===1||library.state.evidenceFloor===undefined)){
            const keys=[...CHARACTER_KEYS,...IDENTITY_SOURCE_KEYS],baseline=keys.map(k=>JSON.stringify(meta[metaKey(k)]));
            const source=Object.fromEntries(IDENTITY_SOURCE_KEYS.map(k=>[k,getChatData(chatId,k)]));
            const before=projectLegacyIdentitySources(source),after=projectLegacyIdentitySources({...source,[dataType]:snapshot});
            const oldCandidates=new Set(before.candidates.map(c=>JSON.stringify(c)));
            const changedLabels=new Set(after.candidates.filter(c=>!oldCandidates.has(JSON.stringify(c))).flatMap(c=>[c.displayName,...c.manualAliases]).map(nameKey));
            const selected=(source.communities??[]).filter(c=>!c.locked&&after.communityMembers.find(r=>r.communityId===c.id)?.members.some(n=>changedLabels.has(nameKey(n))));
            if(selected.length){
                const day=source.worldState?.currentDay?.elapsedStoryDays;
                const next=maintainCommunityIdentities(library,selected,after,{enroll:library.controls.automatic,upgrade:true,day:Number.isSafeInteger(day)&&day>=0?day:null});
                if(JSON.stringify(next)!==JSON.stringify(library)){
                    const epoch=getStoryOperationEpoch(chatId);
                    const guard=()=>{check?.(true);if(getActiveStoryOperation(chatId)||getStoryOperationEpoch(chatId)!==epoch||keys.some((k,i)=>JSON.stringify(meta[metaKey(k)])!==baseline[i]))throw Error('Character Library source changed.');};
                    guard();
                    await persistMeta(scope,[{key,present:true,value:snapshot},...Object.entries(encodeCharacterBundle(next)).map(([k,value])=>({key:metaKey(k),present:true,value}))],guard);
                    return;
                }
            }
        }
    }
    if(dataType==='worldState'){
        const risk=rawRiskBundle(meta);
        if(risk&&elapsed(snapshot)!==elapsed(getChatData(chatId,'worldState'))){
            const active=getActiveStoryOperation(chatId);
            const pending=Object.values(getStorySnapshotHeaders(chatId)).filter(s=>s?.pendingDayAdvance||s?.pendingTimeSkip);
            if(!active||pending.length!==1)throw Error('ART chronology change requires a guarded story boundary or explicit rebase.');
        }
    }
    await persistMeta(scope, [{ key, present: true, value: snapshot }], check ? () => check(true) : null);
}

// Capture the raw weather library and physical chat owner at the read boundary.
// Reused by the ordinary native metadata queue; no separate lock or write path.
const weatherAssessmentEpochs = new WeakMap();
function bumpWeatherAssessmentEpoch(meta) {
    if(meta)weatherAssessmentEpochs.set(meta,(weatherAssessmentEpochs.get(meta)||0)+1);
}
// Scope + lifecycle fence, independent of ordinary disjoint profile edits.
export function captureWeatherAssessmentGuard(chatId) {
    const scope=captureChatScope(),meta=scope?.metadataRef;
    const epoch=getStoryOperationEpoch(chatId), lifetime=weatherAssessmentEpochs.get(meta)||0;
    return () => {
        if(!meta||scope.chatId!==String(chatId)||!isChatScopeActive(scope))return false;
        weatherUncertain(meta,scope);
        return !getActiveStoryOperation(chatId)&&getStoryOperationEpoch(chatId)===epoch
            &&(weatherAssessmentEpochs.get(meta)||0)===lifetime
            &&!hasPendingStorySnapshot(chatId);
    };
}
export function captureWeatherWriteGuard(chatId) {
    const scope = captureChatScope();
    const key = metaKey('weatherProfiles');
    const meta = scope?.metadataRef;
    const raw = JSON.stringify(meta?.[key]);
    const epoch = getStoryOperationEpoch(chatId);
    return () => {
        if (!meta || scope.chatId !== String(chatId) || !isChatScopeActive(scope)) return false;
        weatherUncertain(meta,scope);
        return getStoryOperationEpoch(chatId) === epoch && JSON.stringify(meta[key]) === raw;
    };
}

function setChatData(chatId, dataType, value, validate = null) {
    if(ART_KEYS.includes(dataType)||CHARACTER_KEYS.includes(dataType))return Promise.reject(new Error('Use an atomic Character Library bundle transaction.'));
    const snapshot = deepClone(value);
    let scope;
    try {
        scope = captureExpectedScope(chatId, `save "${dataType}"`);
    } catch (error) {
        return Promise.reject(error);
    }
    if(dataType==="weatherProfiles"&&!validate)validate=captureWeatherWriteGuard(chatId);
    const expected = validate ? JSON.stringify(getChatData(chatId, dataType)) : null;
    const check = validate ? () => validate() === true && JSON.stringify(getChatData(chatId, dataType)) === expected : null;
    if(check && dataType==='notebook' && typeof validate?.ownedNotebookMutation==='function')
        check.ownedNotebookMutation=()=>validate.ownedNotebookMutation()===true && JSON.stringify(getChatData(chatId,dataType))===expected;
    return enqueueMetaMutation(chatScopeKey(scope), () => setChatDataNow(chatId, dataType, snapshot, scope, check));
}

/**
 * Serialize a data-type read, validation/mutation, and durable save as one
 * chat-owned transaction. The mutator must be synchronous and return the next
 * complete value; it receives a clone of the freshest queued value. Optional
 * validate uses the fresh queue-head value as its native snapshot baseline.
 */
function mutateChatData(chatId, dataType, mutator, validate = null) {
    if(ART_KEYS.includes(dataType)||CHARACTER_KEYS.includes(dataType))return Promise.reject(new Error('Use an atomic Character Library bundle transaction.'));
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
            ? (dataType === 'snapshots' ? unpackWeatherSnapshots(meta[key]) : dataType==='contextSnapshots'?unpackContextSnapshots(meta[key]):deepClone(meta[key]))
            : deepClone(DEFAULTS[dataType] ?? null);
        const contextBaseline=dataType==='contextSnapshots'?JSON.stringify(meta[key]):null;
        const expected = validate ? JSON.stringify(getChatData(chatId, dataType)) : null;
        const check = (validate||dataType==='contextSnapshots') ? (insideOwnedMutation = false) => {
            const result = !validate|| (insideOwnedMutation && dataType === 'notebook' && typeof validate.ownedNotebookMutation === 'function'
                ? validate.ownedNotebookMutation() : validate());
            if (result !== true || validate&&JSON.stringify(getChatData(chatId, dataType)) !== expected || dataType==='contextSnapshots'&&JSON.stringify(meta[key])!==contextBaseline)
                throw new Error('NWST mutation is no longer valid.');
        } : null;
        // First check the ordinary guard at queue head; allow the special
        // owned guard only inside this exact mutation's native fence.
        check?.();
        const next = mutator(current);
        if (next && typeof next.then === 'function') {
            throw new Error('NWST mutateChatData mutators must be synchronous.');
        }
        if (next === undefined) return deepClone(current);
        const snapshot = normalizeDataValue(dataType, deepClone(next));
        await persistMeta(scope, [{ key, present: true, value: snapshot }], check ? () => check(true) : null);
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
    if(ART_KEYS.includes(dataType)||CHARACTER_KEYS.includes(dataType))return Promise.reject(new Error('Use explicit whole-library/chat reset.'));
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
function getAllChatData(chatId, { preserveUninitializedCharacterLibrary=false }={}) {
    // Exports must represent absence, not synthesize a valid initialized pair.
    // Internal snapshots retain the prior default-returning behavior.
    const initialized=preserveUninitializedCharacterLibrary
        ? readStoredCharacterLibrary(chatId).initialized : true;
    const result = {};
    for (const dataType of Object.keys(DEFAULTS)) {
        if(preserveUninitializedCharacterLibrary&&dataType===INITIALIZATION_KEY)continue;
        if(!initialized&&CHARACTER_KEYS.includes(dataType))continue;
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
async function setAllChatDataNow(chatId, dataBundle, expectedData = null, scope, validate = null, liveBackfill = false, legacyCharacterImport = false, riskRebase = false) {
    if (!dataBundle) return;

    const meta = getChatMeta(chatId, 'bulk write', scope);
    if (!meta) {
        throw new Error('Cannot import NWST data: chat metadata is unavailable or the active chat changed.');
    }

    // Check both at the metadata-queue head and at native snapshot capture.
    // Expected values and caller validity must survive the host carrier await.
    const importEpoch=getStoryOperationEpoch(chatId);
    const validateTransaction = () => {
        if(legacyCharacterImport&&(getActiveStoryOperation(chatId)||getStoryOperationEpoch(chatId)!==importEpoch||hasPendingStorySnapshot(chatId)))throw Error('Cannot import during a story operation or recovery.');
        if (validate && validate() !== true) throw new Error('NWST mutation is no longer valid.');
        if (expectedData) {
            for (const [type, expected] of Object.entries(expectedData)) {
                if (JSON.stringify(getChatData(chatId, type)) !== JSON.stringify(expected)) {
                    throw new Error('NWST data changed while this review was open. Refresh and review again.');
                }
            }
        }
    };
    validateTransaction();
    if(legacyCharacterImport)dataBundle={...dataBundle,[INITIALIZATION_KEY]:null};
    const hasRisk=ART_KEYS.some(k=>Object.hasOwn(dataBundle,k));
    const oldRisk=rawRiskBundle(meta);
    if(legacyCharacterImport){
        if(getActiveStoryOperation(chatId)||hasPendingStorySnapshot(chatId))throw Error('Cannot import during a story operation or recovery.');
        if(hasRisk||oldRisk&&Object.hasOwn(dataBundle,'worldState')){
            const incoming=hasRisk?decodeRiskBundle(dataBundle):null;
            const day=elapsed(dataBundle.worldState??getChatData(chatId,'worldState'));
            dataBundle={...dataBundle,...encodeRiskBundle(mergeRiskImport(oldRisk,incoming,day))};
        }
    }else{
        if(hasRisk){
            if(!oldRisk&&ART_KEYS.every(k=>Object.hasOwn(dataBundle,k)&&dataBundle[k]===null)){dataBundle={...dataBundle};for(const k of ART_KEYS)delete dataBundle[k];}
            else throw Error('Use guarded ART transaction or explicit import.');
        }
        if(oldRisk&&Object.hasOwn(dataBundle,'worldState')&&elapsed(dataBundle.worldState)!==elapsed(getChatData(chatId,'worldState'))){
            if(!riskRebase)throw Error('ART chronology change requires explicit rebase.');
            dataBundle={...dataBundle,...encodeRiskBundle(rebaseRisk(oldRisk,elapsed(dataBundle.worldState)))};
        }
    }
    // A pre-library full narrative import must not retain abandoned future
    // profile facts. Keep explicit durable user controls, seed ONLY imported
    // identity sources, and carry the resulting pair in the SAME native save.
    const hasPair=CHARACTER_KEYS.some(k=>Object.prototype.hasOwnProperty.call(dataBundle,k));
    if(hasPair){
        const decoded=decodeCharacterBundle(dataBundle);
        const upgraded=Array.isArray(dataBundle.communities)?upgradeCommunityMembership(decoded.library,dataBundle.communities,projectLegacyIdentitySources(dataBundle)):decoded.library;
        dataBundle={...dataBundle,...encodeCharacterBundle(upgraded)};
    }else if(legacyCharacterImport&&IDENTITY_SOURCE_KEYS.some(k=>['events','communities','notebook','aliasRegistry','secretsMeta'].includes(k)&&Object.prototype.hasOwnProperty.call(dataBundle,k))){
        const old=rawCharacterBundle(meta).library;
        const reset=rewindCharacterBundle(old,undefined);
        const seeded=seedLegacyCharacterBundle(reset,{...dataBundle,notebook:Object.prototype.hasOwnProperty.call(dataBundle,'notebook')?dataBundle.notebook:getChatData(chatId,'notebook')});
        dataBundle={...dataBundle,...encodeCharacterBundle(seeded.library)};
    }
    const expectations = [];

    for (const [dataType, value] of Object.entries(dataBundle)) {
        if (!Object.prototype.hasOwnProperty.call(DEFAULTS, dataType)) continue;
        let normalizedValue = normalizeDataValue(dataType, deepClone(value));
        if(dataType==='communities'&&Array.isArray(normalizedValue))for(const c of normalizedValue){
            if(c&&typeof c==='object')communityMetadata(c);
        }
        if (dataType === 'notebook' && normalizedValue && typeof normalizedValue === 'object') {
            // Older exports predate the Hidden Intentions Notebook ledger.
            // Materialize the empty section during import so the next export is
            // already canonical even before the first intention scan runs.
            if (!Array.isArray(normalizedValue.hiddenIntentions)) normalizedValue.hiddenIntentions = [];
        }
        if (!liveBackfill && dataType === 'hiddenIntentionsState' && normalizedValue && typeof normalizedValue === 'object') {
            // Never import an in-flight lock from a different browser/session.
            normalizedValue.scanInProgress = false;
            normalizedValue.backfillInProgress = false;
        }
        expectations.push({ key: metaKey(dataType), present: true, value: normalizedValue });
    }

    await persistMeta(scope, expectations, (validate || expectedData || legacyCharacterImport) ? validateTransaction : null);
}

function setAllChatData(chatId, dataBundle, expectedData = null, validate = null, options = {}) {
    // Validate and freeze the entire payload before the first metadata mutation.
    const snapshot = deepClone(dataBundle);
    let expected = expectedData == null ? null : deepClone(expectedData);
    if(Object.hasOwn(snapshot,"weatherProfiles")&&!Object.hasOwn(expected??{},"weatherProfiles"))expected={...expected,weatherProfiles:getChatData(chatId,"weatherProfiles")};
    let scope;
    try {
        scope = captureExpectedScope(chatId, 'import NWST data');
    } catch (error) {
        return Promise.reject(error);
    }
    if(Object.hasOwn(snapshot,'weatherProfiles'))bumpWeatherAssessmentEpoch(scope.metadataRef);
    return enqueueMetaMutation(chatScopeKey(scope), async () => {
        await setAllChatDataNow(chatId, snapshot, expected, scope, validate, false, options.legacyCharacterImport===true, options.riskRebase===true);
        if(Object.hasOwn(snapshot,'weatherProfiles'))bumpWeatherAssessmentEpoch(scope.metadataRef);
    });
}

/** Strict native reader: no implicit migration and no uncertain data. */
export function readStoredCharacterLibrary(chatId) {
    const scope=captureExpectedScope(chatId,'read Character Library');
    const meta=getChatMeta(chatId,'read Character Library',scope);
    if(!meta)throw new ChatScopeChangedError();
    return rawCharacterBundle(meta);
}

/** Native RMW of both slots, optionally the existing alias blacklist or world
 * state for an atomic identity suppression / timeline boundary. Mutator runs
 * synchronously at queue head. Source checks are repeated in the carrier. */
export function mutateStoredCharacterLibrary(chatId,mutator,validate=null){
    let scope;
    try{scope=captureExpectedScope(chatId,'mutate Character Library');}
    catch(error){return Promise.reject(error);}
    return enqueueMetaMutation(chatScopeKey(scope),async()=>{
        const meta=getChatMeta(chatId,'mutate Character Library',scope);
        if(!meta)throw new ChatScopeChangedError();
        const previous=rawCharacterBundle(meta);
        const keys=[...CHARACTER_KEYS,...IDENTITY_SOURCE_KEYS];
        const baseline=keys.map(k=>JSON.stringify(meta[metaKey(k)]));
        const sources=Object.fromEntries(IDENTITY_SOURCE_KEYS.map(k=>[k,getChatData(chatId,k)]));
        const check=()=>{
            if(!isChatScopeActive(scope)||validate&&validate()!==true||
                keys.some((k,i)=>JSON.stringify(meta[metaKey(k)])!==baseline[i]))
                throw new Error('Character Library transaction inputs changed.');
            characterUncertain(meta);
        };
        check();
        const proposal=mutator(previous,sources);
        if(proposal===undefined)return {library:previous.library,unchanged:true};
        if(!proposal||proposal.then||!proposal.library)invalid('Invalid synchronous Character Library mutation.');
        const values=encodeCharacterBundle(proposal.library);
        if(Object.prototype.hasOwnProperty.call(proposal,'aliasBlacklist')){
            if(!Array.isArray(proposal.aliasBlacklist))invalid('Invalid legacy alias blacklist.');
            values.aliasBlacklist=deepClone(proposal.aliasBlacklist);
        }
        if(Object.prototype.hasOwnProperty.call(proposal,'worldState'))values.worldState=deepClone(proposal.worldState);
        if(Object.hasOwn(proposal,'ambientRiskRestore')){
            const old=rawRiskBundle(meta);
            if(old)Object.assign(values,encodeRiskBundle(rewindRisk(old,proposal.ambientRiskRestore,elapsed(values.worldState??getChatData(chatId,'worldState')))));
        }
        if(Object.prototype.hasOwnProperty.call(proposal,'communities')){
            if(!Array.isArray(proposal.communities))invalid('Invalid communities candidate.');
            values.communities=deepClone(proposal.communities);
        }
        const expectations=Object.entries(values).map(([k,value])=>({key:metaKey(k),present:true,value}));
        await persistMeta(scope,expectations,check);
        return {library:decodeCharacterBundle(values).library,result:deepClone(proposal.result??null)};
    });
}

// The existing CL/Communities projection boundary owns legacy source
// filtering; the ART simulator only receives the narrow result.
export function readStoredRiskCommunities(chatId){
    const scope=captureExpectedScope(chatId,'read ART community projection');
    const sources=Object.fromEntries(IDENTITY_SOURCE_KEYS.map(k=>[k,getChatData(chatId,k)]));
    if(!isChatScopeActive(scope))throw new ChatScopeChangedError();
    return projectRiskCommunities(sources.communities,projectLegacyIdentitySources(sources));
}
export function readStoredAmbientRisk(chatId){
    const scope=captureExpectedScope(chatId,'read ART');
    const meta=getChatMeta(chatId,'read ART',scope);
    if(!meta)throw new ChatScopeChangedError();
    return rawRiskBundle(meta);
}
export function mutateStoredAmbientRisk(chatId,mutator,validate=null){
    let scope;try{scope=captureExpectedScope(chatId,'mutate ART');}catch(e){return Promise.reject(e);}
    return enqueueMetaMutation(chatScopeKey(scope),async()=>{
        const meta=getChatMeta(chatId,'mutate ART',scope);
        if(!meta)throw new ChatScopeChangedError();
        const previous=rawRiskBundle(meta);
        const keys=[...ART_KEYS,'snapshots','worldState',...CHARACTER_KEYS,'communities'];
        const baseline=keys.map(k=>JSON.stringify(meta[metaKey(k)]));
        const check=()=>{
            if(!isChatScopeActive(scope)||validate&&validate()!==true||keys.some((k,i)=>JSON.stringify(meta[metaKey(k)])!==baseline[i]))throw Error('ART transaction inputs changed.');
            riskUncertain(meta);
        };
        check();const proposal=mutator(previous,{worldState:getChatData(chatId,'worldState'),snapshots:getChatData(chatId,'snapshots')});
        if(proposal===undefined)return previous;
        if(!proposal||proposal.then||!Object.hasOwn(proposal,'bundle'))throw Error('Invalid synchronous ART mutation.');
        const values=encodeRiskBundle(proposal.bundle);
        const decoded=decodeRiskBundle(values);
        if(decoded&&decoded.state.cursor!==elapsed(getChatData(chatId,'worldState')))throw Error('ART cursor does not match current world.');
        if(Object.hasOwn(proposal,'snapshots'))values.snapshots=normalizeDataValue('snapshots',proposal.snapshots);
        await persistMeta(scope,Object.entries(values).map(([k,value])=>({key:metaKey(k),present:true,value})),check);
        return decoded;
    });
}

// Internal live backfill transaction, not an import. Commit the ledger,
// progress and recovery checkpoint as one native candidate.
export function commitBackfillBundle(chatId, bundle, expected, validate) {
    const keys = 'hiddenIntentionsBackfillCheckpoint,hiddenIntentionsState,notebook';
    if (typeof validate !== 'function' || !bundle || !expected || Object.keys(bundle).sort().join(',') !== keys || Object.keys(expected).sort().join(',') !== keys) {
        return Promise.reject(new Error('Invalid Hidden Intentions backfill transaction.'));
    }
    const snapshot = deepClone(bundle), baseline = deepClone(expected);
    let scope;
    try { scope = captureExpectedScope(chatId, 'commit Hidden Intentions backfill'); }
    catch (error) { return Promise.reject(error); }
    return enqueueMetaMutation(chatScopeKey(scope), () => setAllChatDataNow(chatId, snapshot, baseline, scope, validate, true));
}

/**
 * Delete ALL NWST data for the current chat.
 * Removes all nwst: prefixed keys from chatMetadata.
 *
 * @param {string} chatId - Accepted for API compatibility
 * @returns {Promise<void>}
 */
async function deleteAllChatDataNow(chatId, scope, guard) {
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

    const validate=()=>{if(!guard())throw new Error("Weather Profile state changed before reset. Refresh and retry.");};
    validate();
    await persistMeta(scope, expectations, validate);
}

function deleteAllChatData(chatId, guard = null) {
    let scope;
    try {
        scope = captureExpectedScope(chatId, 'clear NWST data');
    } catch (error) {
        return Promise.reject(error);
    }
    bumpWeatherAssessmentEpoch(scope.metadataRef);
    const weatherGuard=guard||captureWeatherWriteGuard(chatId);
    return enqueueMetaMutation(chatScopeKey(scope), () => deleteAllChatDataNow(chatId, scope, weatherGuard));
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
