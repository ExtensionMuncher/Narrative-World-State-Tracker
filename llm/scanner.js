import {INITIALIZATION_KEY, pendingInitialization, recoverableBoundary, makeInitializationJournal, initializationSources, initializationUncertain} from './initializationRecovery.js?v=1.4.6';
import {resolveDetectedEventTiming, DETECTED_TIMING_PROMPT, detectedTimingContextSignature} from './detectedEventTiming.js?v=1.4.6';
import { makePublicContinuityAdmission, admitsPublicEvent } from './publicContinuity.js?v=1.4.6';
import { scannerHandoffPending, deferScannerHandoff } from '../lib/scannerHandoff.js?v=1.4.6';
import { runInitialization, isInitializationRunning, ownsInitialization, captureInitializationBoundary } from './initialization.js?v=1.4.6';
import { readerNarrativeSources } from './rumorGuard.js?v=1.4.6';
import { captureRumorReader, recordText } from './rumorReader.js?v=1.4.6';
import { getStoryOperationEpoch, getActiveStoryOperation } from '../lib/storyOperationLock.js?v=1.4.6';
import { hasExplicitNarrativeEvidence } from './persistentEvidence.js?v=1.4.6';
/* eslint-disable */
// =============================================================================
// NWST Message Scanner — llm/scanner.js
// =============================================================================
// Background scanner that runs every N messages (configurable, default 20).
// Uses the same Planning LLM profile for two focused cadence calls:
//   - Detailed continuity: self-maintaining Notebook, detected plans, Secrets, Event status
//   - Persistent state: World Conditions and Community summaries/membership
//   - Flags NPC detected events (proposed to user, never auto-committed)
//   - Detects new secrets forming in the narrative (auto-created, with dedup)
//
// The scanner does NOT update the Current Day block. Event maintenance
// (resolve/miss/tier corrections via eventUpdates) IS applied automatically —
// conservatively, and never to events awaiting a player decision — feeding the
// normal missed/resolved → compaction lifecycle, so nothing is deleted outright.
// =============================================================================

import { generateWithProfile } from './connections.js?v=1.4.6';
import { LLM_TOKEN_BUDGETS } from './tokenBudgets.js?v=1.4.6';
import { getChatId, nwstToast, startLongOperationToast, captureChatScope, isChatScopeActive } from '../utils.js?v=1.4.6';
import { getScanFrequency, getScanMinimumMessages, isPaused, isEnabled } from '../settings.js?v=1.4.6';
import { getWorldState, getSettingContext, updateConditionContent, getCalendarConfig } from '../data/worldState.js?v=1.4.6';
import { getTrackedEvents, getAllEvents } from '../data/events.js?v=1.4.6';
import { getNotebook, addCoreBullet, addMysteryBullet, replaceMysteryFieldDiff, getCoreField, getMysteryField, addSecret, getAllSecrets, flagSecretForArchive, getSecretStatus, getInjectableSecrets } from '../data/notebook.js?v=1.4.6';
import { beginMutationBatch, recordMutation, commitMutationBatch, discardMutationBatch } from '../data/notebookHistory.js?v=1.4.6';
import { replaceCoreField as replaceCoreFieldQuiet } from '../data/notebook.js?v=1.4.6';
import { getAllCommunities, updateCommunity, addCommunity } from '../data/communities.js?v=1.4.6';
import { resolveProfile } from './connections.js?v=1.4.6';
import { runConsistencyCheck } from './narrativeConsistency.js?v=1.4.6';
import { runNotebookReconcile } from './notebookReconcile.js?v=1.4.6';
import { getReconcileCadence } from '../settings.js?v=1.4.6';
import { runSecretsSidecar } from './secretsSidecar.js?v=1.4.6';
import { getSidecarCadence, getSecretDecayThreshold, getHiddenIntentionsConfig } from '../settings.js?v=1.4.6';
import { dlog } from "../lib/debug.js?v=1.4.6";
import { completeEventParticipants } from './eventParticipants.js?v=1.4.6';
import { buildAliasRegistry, toCanonicalId } from '../data/aliasRegistry.js?v=1.4.6';
import { buildWorldEvidenceSources, formatWorldEvidenceSources, collectRecentCastNames, validateWorldConditionPayload, isLikelySceneContaminatedCondition } from './worldConditionEvidence.js?v=1.4.6';
import { markLatestMessageForHiddenIntentions, queueHiddenIntentionsCadenceCheck, queueHiddenIntentionsPromptFreshnessCheck, maybeRefreshHiddenIntentionsForPrompt, markHiddenIntentionsFromScan } from './hiddenIntentions.js?v=1.4.6';
import { getChatData, setChatData, setAllChatData } from '../data/storage.js?v=1.4.6';
import { getHiddenIntentions, getHiddenIntentionsState, saveHiddenIntentionsState } from '../data/hiddenIntentions.js?v=1.4.6';
import { isForwardDetectedEvent, isNarrativeChatMessage } from './detectedEventValidation.js?v=1.4.6';
import { isRedundantPersistentState } from './eventNovelty.js?v=1.4.6';

// ── Scanner state ─────────────────────────────────────────────────────────
//
// TWO-PHASE SCAN LIFECYCLE:
//
// PHASE 1 — WARMUP (no batch scan has been run for this chat):
//   The scanner counts messages silently until the minimum floor is reached
//   (default 10, configurable). At that point it fires the INITIAL SCAN,
//   which grounds the world state for the first time.
//   The cadence counter does NOT start until the initial scan completes.
//
// PHASE 2 — NORMAL CADENCE (after initial scan OR after batch scan):
//   Scanner fires every N messages as configured. Batch scan completing
//   mid-warmup immediately transitions to Phase 2 — no initial scan needed
//   because batch scan already did the grounding pass.
//
// KEY INVARIANT: messageCountAtLastScan is only set after an actual scan
// completes (either initial or cadence). This ensures the cadence counter
// always starts from a clean boundary, never from the warmup count.

let messageCountAtLastScan = 0;  // Set after each completed scan
let messageCountAtLastSidecar = 0;  // Independent cadence for the secrets sidecar
let warmupMessageCount = 0;      // Narrative-message baseline when Phase 1 warmup began
let scanPhase = 'warmup';        // 'warmup' | 'cadence'
let groundingComplete = false;   // True only after a successful initial scan or completed Batch Scan
let bootstrapMode = 'fresh';     // 'fresh' | 'preexisting' | 'batch' | 'legacy'
let bootstrapHistoryStart = null;
const MAX_SCAN_WINDOW = 60;
const PREEXISTING_BOOTSTRAP_HISTORY = 50;
let scanTimer = null;
let isScanning = false;
// Message count at the last FAILED scan attempt (0 = none) — retry backoff
let _lastScanFailureCount = 0;
let _lastScanFailureReason = '';
let _lastScanFailureAt = 0;
let _lastScanSuccessAt = 0;
let _lastScanSuccessCount = 0;
let _lastScanRangeStart = null;
let _lastScanRangeEnd = null;
let _pauseCadenceSnapshot = null; // Frozen per-chat cadence coordinates while Pause is active
let _scannerStateChatId = null;
let scannerOwnerScope = null;
let pendingHandoffDrain = null;
const scannerOwnsActive = () => !scannerHandoffPending() && !!scannerOwnerScope && isChatScopeActive(scannerOwnerScope);

// ── Scanner state persistence (survives page reload) ──────────────────────
// Saves the scanner's cadence position to chatMetadata so reloading the page
// doesn't reset the countdown. Without this, every reload restarts the
// 20-message countdown from scratch even if the scanner was at message 18.

const SCAN_ABORTED_CHAT_CHANGE = 'chat-changed';

function isExpectedChat(expected) {
    if (expected && typeof expected === 'object') return isChatScopeActive(expected);
    return Boolean(expected) && getChatId() === expected;
}

function assertExpectedChat(scope) {
    if (isExpectedChat(scope)) return;
    const error = new Error('The active conversation changed while the Scanner was running.');
    error.code = 'NWST_SCANNER_CHAT_CHANGED';
    throw error;
}

async function awaitForChat(promise, scope) {
    const value = await promise;
    assertExpectedChat(scope);
    return value;
}

let pendingScannerStateSave = Promise.resolve();
function scannerStateSnapshot() {
    return {
            messageCountAtLastScan,
            messageCountAtLastSidecar,
            warmupMessageCount,
            scanPhase,
            groundingComplete,
            bootstrapMode,
            bootstrapHistoryStart,
            pauseCadenceSnapshot: _pauseCadenceSnapshot ? { ..._pauseCadenceSnapshot } : null,
            lastScanFailureCount: _lastScanFailureCount,
            lastScanFailureReason: _lastScanFailureReason,
            lastScanFailureAt: _lastScanFailureAt,
            lastScanSuccessAt: _lastScanSuccessAt,
            lastScanSuccessCount: _lastScanSuccessCount,
            lastScanRangeStart: _lastScanRangeStart,
            lastScanRangeEnd: _lastScanRangeEnd
        };
}
function saveScannerState() {
    const owner = scannerOwnerScope;
    const expectedChatId = owner?.chatId;
    if (!expectedChatId || !scannerOwnsActive()||initializationUncertain(owner?.metadataRef)) return Promise.resolve();
    const snapshot=scannerStateSnapshot();
    const valid=()=>scannerOwnerScope===owner&&scannerOwnsActive()&&!initializationUncertain(owner?.metadataRef);
    // Serialize snapshots before submitting them to native guarded storage.
    // Taking the storage CAS baseline before a preceding scanner save settles
    // would reject our own later cursor. Never retarget a queued snapshot.
    pendingScannerStateSave=Promise.resolve(pendingScannerStateSave).catch(()=>{}).then(async()=>{
        if(!valid())return;
        await setChatData(expectedChatId,'scannerState',snapshot,valid);
    }).catch(e=>dlog('[NWST Scanner] Cadence state save failed:',e));
    return pendingScannerStateSave;
}

function loadScannerState() {
    try {
        const chatId = getChatId();
        return chatId ? getChatData(chatId, 'scannerState') : null;
    } catch (e) { return null; }
}

function normalizeScannerStateForPause(savedState = null, currentCount = getCurrentMessageCount()) {
    const chatId = getChatId();
    const hasCurrentModuleState = Boolean(chatId && _scannerStateChatId === chatId && scannerOwnsActive());
    const stored = savedState && typeof savedState === 'object' ? { ...savedState } : {};

    // When this chat owns the live module state, prefer it over persisted
    // metadata because setChatData() is queued/async and may still be flushing
    // the immediately preceding successful scan.
    const legacyGrounded = stored.groundingComplete === undefined
        && stored.scanPhase === 'cadence';
    const grounded = hasCurrentModuleState
        ? groundingComplete
        : (stored.groundingComplete === true || legacyGrounded);
    const phase = hasCurrentModuleState
        ? scanPhase
        : (grounded ? 'cadence' : 'warmup');

    const lastScan = hasCurrentModuleState
        ? Math.max(0, Number(messageCountAtLastScan) || 0)
        : (Number.isFinite(Number(stored.messageCountAtLastScan))
            ? Math.max(0, Number(stored.messageCountAtLastScan))
            : 0);
    const lastSidecar = hasCurrentModuleState
        ? Math.max(0, Number(messageCountAtLastSidecar) || 0)
        : (Number.isFinite(Number(stored.messageCountAtLastSidecar))
            ? Math.max(0, Number(stored.messageCountAtLastSidecar))
            : currentCount);
    let warmupBase = hasCurrentModuleState
        ? Math.max(0, Number(warmupMessageCount) || 0)
        : (Number.isFinite(Number(stored.warmupMessageCount))
            ? Math.max(0, Number(stored.warmupMessageCount))
            : currentCount);
    const failureBase = hasCurrentModuleState
        ? Math.max(0, Number(_lastScanFailureCount) || 0)
        : (Number.isFinite(Number(stored.lastScanFailureCount))
            ? Math.max(0, Number(stored.lastScanFailureCount))
            : 0);

    // Older builds did not persist the warmup baseline. Do not charge old chat
    // history toward warmup when a pre-patch state is encountered.
    if (phase === 'warmup' && !Number.isFinite(Number(stored.warmupMessageCount)) && !hasCurrentModuleState) {
        warmupBase = currentCount;
    }

    return {
        ...stored,
        messageCountAtLastScan: lastScan,
        messageCountAtLastSidecar: lastSidecar,
        warmupMessageCount: warmupBase,
        scanPhase: phase,
        groundingComplete: grounded,
        bootstrapMode: hasCurrentModuleState ? bootstrapMode : (stored.bootstrapMode || (grounded ? 'legacy' : (currentCount > 0 ? 'preexisting' : 'fresh'))),
        bootstrapHistoryStart: hasCurrentModuleState ? bootstrapHistoryStart : (Number.isInteger(stored.bootstrapHistoryStart) ? stored.bootstrapHistoryStart : null),
        lastScanFailureCount: failureBase
    };
}

/**
 * Freeze every message-based NWST cadence at its exact current progress.
 * Messages created while paused must not consume main-scan, sidecar, warmup,
 * retry-backoff, or Hidden Intentions cadence.
 */
export async function freezeScannerCadence() {
    const chatId = getChatId();
    if (!chatId) return null;
    const currentCount = getCurrentMessageCount();
    const stored = normalizeScannerStateForPause(loadScannerState(), currentCount);
    const existing = stored.pauseCadenceSnapshot && typeof stored.pauseCadenceSnapshot === 'object'
        ? stored.pauseCadenceSnapshot
        : null;
    if (existing) {
        _pauseCadenceSnapshot = { ...existing };
        return { ...existing };
    }

    const snapshot = {
        liveCount: currentCount,
        messageCountAtLastScan: stored.messageCountAtLastScan,
        messageCountAtLastSidecar: stored.messageCountAtLastSidecar,
        warmupMessageCount: stored.warmupMessageCount,
        scanPhase: stored.scanPhase,
        groundingComplete: stored.groundingComplete === true,
        bootstrapMode: stored.bootstrapMode || 'fresh',
        bootstrapHistoryStart: Number.isInteger(stored.bootstrapHistoryStart) ? stored.bootstrapHistoryStart : null,
        lastScanFailureCount: stored.lastScanFailureCount
    };
    stored.pauseCadenceSnapshot = snapshot;
    _pauseCadenceSnapshot = { ...snapshot };

    if (_scannerStateChatId === chatId && scannerOwnsActive()) {
        messageCountAtLastScan = stored.messageCountAtLastScan;
        messageCountAtLastSidecar = stored.messageCountAtLastSidecar;
        warmupMessageCount = stored.warmupMessageCount;
        scanPhase = stored.scanPhase;
        _lastScanFailureCount = stored.lastScanFailureCount;
    }

    await setChatData(chatId, 'scannerState', stored);
    emitScannerHealth();
    return { ...snapshot };
}

/**
 * Restore the exact pre-pause progress against the current live message count.
 * Baselines move forward only by the paused gap, so paused prose is ignored
 * instead of making any cadence immediately due.
 */
export async function resumeScannerCadence() {
    const chatId = getChatId();
    if (!chatId) return null;
    const currentCount = getCurrentMessageCount();
    const stored = normalizeScannerStateForPause(loadScannerState(), currentCount);
    const snapshot = stored.pauseCadenceSnapshot && typeof stored.pauseCadenceSnapshot === 'object'
        ? stored.pauseCadenceSnapshot
        : null;
    if (!snapshot) {
        _pauseCadenceSnapshot = null;
        return stored;
    }

    const pauseLiveCount = Math.max(0, Number(snapshot.liveCount) || 0);
    const pausedDelta = Math.max(0, currentCount - pauseLiveCount);
    const shift = value => Math.max(0, (Number(value) || 0) + pausedDelta);

    stored.messageCountAtLastScan = shift(snapshot.messageCountAtLastScan);
    stored.messageCountAtLastSidecar = shift(snapshot.messageCountAtLastSidecar);
    stored.warmupMessageCount = shift(snapshot.warmupMessageCount);
    stored.groundingComplete = snapshot.groundingComplete === true;
    stored.scanPhase = stored.groundingComplete ? 'cadence' : 'warmup';
    stored.bootstrapMode = snapshot.bootstrapMode || stored.bootstrapMode || 'fresh';
    stored.bootstrapHistoryStart = Number.isInteger(snapshot.bootstrapHistoryStart) ? snapshot.bootstrapHistoryStart : null;
    stored.lastScanFailureCount = Number(snapshot.lastScanFailureCount) > 0
        ? shift(snapshot.lastScanFailureCount)
        : 0;
    stored.pauseCadenceSnapshot = null;

    // Hidden Intentions owns a separate message-count cadence and cooldown.
    // Shift both coordinates by the same paused gap.
    try {
        const hiState = getHiddenIntentionsState(chatId);
        hiState.lastScanMessageCount = shift(hiState.lastScanMessageCount);
        if (Number(hiState.cooldownUntilMessage) > 0) {
            hiState.cooldownUntilMessage = shift(hiState.cooldownUntilMessage);
        }
        await saveHiddenIntentionsState(chatId, hiState);
    } catch (e) {
        console.warn('[NWST Scanner] Hidden Intentions pause-cadence restore failed (non-fatal):', e);
    }

    await setChatData(chatId, 'scannerState', stored);

    _scannerStateChatId = chatId;
    scannerOwnerScope = captureChatScope();
    messageCountAtLastScan = stored.messageCountAtLastScan;
    messageCountAtLastSidecar = stored.messageCountAtLastSidecar;
    warmupMessageCount = stored.warmupMessageCount;
    scanPhase = stored.scanPhase;
    groundingComplete = stored.groundingComplete === true;
    bootstrapMode = stored.bootstrapMode || bootstrapMode;
    bootstrapHistoryStart = Number.isInteger(stored.bootstrapHistoryStart) ? stored.bootstrapHistoryStart : null;
    _lastScanFailureCount = stored.lastScanFailureCount;
    _pauseCadenceSnapshot = null;
    emitScannerHealth();

    return {
        pausedDelta,
        messageCountAtLastScan,
        messageCountAtLastSidecar,
        warmupMessageCount,
        scanPhase,
        lastScanFailureCount: _lastScanFailureCount
    };
}

function emitScannerHealth() {
    try {
        window.dispatchEvent(new CustomEvent('nwst:scan-health-changed', { detail: getScannerHealth() }));
    } catch (_) { /* UI may not be mounted yet */ }
}

function markScanFailure(reason, rangeStart = null, rangeEnd = null) {
    _lastScanFailureReason = String(reason || 'Scan did not complete.');
    _lastScanFailureAt = Date.now();
    if (Number.isInteger(rangeStart)) _lastScanRangeStart = rangeStart;
    if (Number.isInteger(rangeEnd)) _lastScanRangeEnd = rangeEnd;
    saveScannerState();
    emitScannerHealth();
}

function markScanSuccess(rangeStart, rangeEnd) {
    _lastScanFailureCount = 0;
    _lastScanFailureReason = '';
    _lastScanFailureAt = 0;
    _lastScanSuccessAt = Date.now();
    _lastScanSuccessCount = Number.isInteger(rangeEnd) ? rangeEnd : getCurrentMessageCount();
    _lastScanRangeStart = Number.isInteger(rangeStart) ? rangeStart : null;
    _lastScanRangeEnd = Number.isInteger(rangeEnd) ? rangeEnd : null;
    saveScannerState();
    emitScannerHealth();
}

export function getScannerHealth() {
    const liveCount = getCurrentMessageCount();
    const persisted = (isPaused() || !scannerOwnsActive()) ? normalizeScannerStateForPause(loadScannerState(), liveCount) : null;
    const pauseSnapshot = isPaused()
        ? ((scannerOwnsActive()?_pauseCadenceSnapshot:null) || persisted?.pauseCadenceSnapshot || null)
        : null;
    const currentCount = pauseSnapshot ? Math.max(0, Number(pauseSnapshot.liveCount) || 0) : liveCount;
    const healthLastScan = pauseSnapshot
        ? Math.max(0, Number(pauseSnapshot.messageCountAtLastScan) || 0)
        : (persisted ? persisted.messageCountAtLastScan : messageCountAtLastScan);
    const healthWarmupBase = pauseSnapshot
        ? Math.max(0, Number(pauseSnapshot.warmupMessageCount) || 0)
        : (persisted ? persisted.warmupMessageCount : warmupMessageCount);
    const healthPhase = pauseSnapshot?.scanPhase || persisted?.scanPhase || scanPhase;
    const healthFailureBase = pauseSnapshot
        ? Math.max(0, Number(pauseSnapshot.lastScanFailureCount) || 0)
        : (persisted ? persisted.lastScanFailureCount : _lastScanFailureCount);
    const frequency = Math.max(1, getScanFrequency());
    const backlog = Math.max(0, currentCount - healthLastScan);
    const messagesSinceWarmup = Math.max(0, currentCount - healthWarmupBase);
    const floor = Math.max(1, getScanMinimumMessages());
    const recoveryMeta=captureChatScope()?.metadataRef;
    const recoveryUncertain=initializationUncertain(recoveryMeta);
    const recoveryPending=pendingInitialization(recoveryMeta?.['nwst:'+INITIALIZATION_KEY]);
    let status = 'healthy';
    let nextIn = Math.max(0, frequency - backlog);

    if (!isEnabled()) status = 'disabled';
    else if (isPaused()) status = 'paused';
    else if (scannerHandoffPending()||isScanning||isInitializationRunning()) status = 'scanning';
    else if(recoveryUncertain){status='recovery-uncertain';nextIn=0;}
    else if(recoveryPending){status='recovery-pending';nextIn=0;}
    else if (healthPhase === 'warmup') {
        status = 'warmup';
        nextIn = Math.max(0, floor - messagesSinceWarmup);
    } else if (_lastScanFailureReason) {
        status = 'failed';
        nextIn = healthFailureBase > 0 ? Math.max(0, 3 - (currentCount - healthFailureBase)) : 0;
    } else if (backlog >= frequency) {
        status = 'backlog';
        nextIn = 0;
    }

    return {
        status,
        phase: healthPhase,
        isScanning,
        currentMessageCount: currentCount,
        liveMessageCount: liveCount,
        messageCountAtLastScan: healthLastScan,
        backlog,
        nextIn,
        scanFrequency: frequency,
        warmupProgress: healthPhase === 'warmup' ? messagesSinceWarmup : null,
        warmupFloor: floor,
        groundingComplete: persisted ? persisted.groundingComplete : healthPhase === 'cadence' || groundingComplete,
        bootstrapMode:persisted?.bootstrapMode||bootstrapMode,
        bootstrapHistoryStart:persisted?persisted.bootstrapHistoryStart:bootstrapHistoryStart,
        lastSuccessAt: _lastScanSuccessAt,
        lastSuccessMessageCount: _lastScanSuccessCount,
        lastFailureAt: _lastScanFailureAt,
        lastFailureReason: _lastScanFailureReason,
        lastRangeStart: _lastScanRangeStart,
        lastRangeEnd: _lastScanRangeEnd
    };
}

// ── Internal system prompts ───────────────────────────────────────────────
// These are not user-editable. The cadence work is deliberately split into
// focused internal prompts while reusing the same Planning LLM connection.

const SCANNER_SYSTEM_PROMPT = `You are a narrative continuity scanner for an ongoing roleplay. You review recent chat messages and maintain the detailed story ledger: Notebook, detected future plans, Secrets, and active Event status.

You will receive recent chat messages, the current date/calendar anchor, the current Notebook, existing Secrets, and tracked Events.

WHAT YOU DO:

1. NOTEBOOK MAINTENANCE — keep the Notebook CURRENT, not merely additive.
   - unresolvedDetail: unresolved threads, unanswered questions, dangling mysteries.
   - promiseThreatDeadline: active promises, threats, warnings, or deadlines.
   - offscreenPressure: current pressures building away from the scene, as "Source: pressure". One current pressure per source; replace stale pressure instead of stacking it.
   - doNotForget: durable specific details that must not be dropped (objects, names, revealed facts, enduring context).
   - establishedFacts: confirmed truths — never speculation.
   - plantedDetails: still-live seeds that have not paid off yet.
   - characterWhereabouts: the CURRENT latest-known location/activity of each named character, formatted strictly as "Name: where they are now". One current entry per character.
   - inconsistenciesFlagged: contradictions that are STILL unresolved.
   - currentToneAtmosphere: the SINGLE current emotional register/tension level. One entry only.

   CURRENT-STATE CLEANUP IS PART OF THE JOB:
   - Existing Notebook bullets are labeled (UD#, PT#, OP#, DNF#, EF#, PD#, CW#, IF#, TA#).
   - If recent prose makes an existing bullet obsolete, superseded, contradicted, resolved, paid off, expired, or no longer current, put its label in notebookRetirements.
   - Do NOT retain an old location after the same character is explicitly somewhere else now.
   - Do NOT retain a resolved deadline, paid-off planted detail, superseded pressure, or fixed inconsistency merely because it used to be true.
   - Durable historical facts may remain true even after the scene moves on. Never retire a fact only because it was not mentioned recently.
   - When unsure whether a durable fact is obsolete, preserve it. Be more proactive with explicitly current-state fields.

   MOTIVE / INTERPRETATION GROUNDING — applies to EVERY Notebook field:
   - When narration, dialogue, or internal thought explicitly states WHY a character acted, preserve that stated motive as higher-confidence evidence than the dramatic style of the action.
   - Do NOT upgrade fear, desperation, panic, confusion, impulsiveness, self-preservation, or reactive behavior into confidence, strategy, dominance, bravery, or calculated control unless the prose actually establishes that interpretation.
   - Do NOT make a character "more badass," competent, composed, malicious, romantic, or strategic than the text supports.
   - Distinguish observed fact from interpretation. If the text supports only suspicion, record it as uncertainty rather than certainty.

2. NPC EVENT DETECTION — identify EXPLICIT, STILL-UNFULFILLED future plans made by characters.
   Only flag an event when the supplied recent messages contain evidence that, at the END of those messages, a specific action/meeting/deadline is still expected to happen later.
   Do NOT infer or extrapolate a future plan from ordinary actions.
   Do NOT turn a completed action, current scene activity, status report, arrival, surveillance/reconnaissance already performed, confrontation already underway, or recap into an Event.
   A sentence may contain future-looking intent and still be ineligible if later text in the same scan window shows the action occurring, being cancelled, or becoming moot. Read the window chronologically and use the latest state.
   Internal thoughts count only when they contain a concrete future commitment or decision that remains live. A wish, fear, possibility, prediction, assessment, or description of what someone is currently doing is not a plan.
   ${DETECTED_TIMING_PROMPT}
   For every candidate, quote the exact action clause within the full semanticAuthority proposition that proves the action is both future-facing and still unfulfilled in futureEvidence. If no such clause exists, DO NOT return the candidate.

2B. PERSISTENT EVENT DETECTION — propose only genuinely durable ongoing pressures/states that should remain tracked until an explicit textual condition ends them.
   - Persistent is NOT a vague unresolved-thread bucket. Do not propose ordinary appointments, one-time plans, current scene activity, moods, or questions.
   - A Persistent event must describe something already ongoing or repeatedly expected to continue (for example escalating repeated attacks, an active manhunt/blockade, or a recurring institutional pressure).
   - NOVELTY IS REQUIRED: the durable state must be newly established or materially transformed in THIS scan window. Do not create a Persistent Event merely because a long-running state was mentioned again, changed vehicles/locations, or produced a routine status report.
   - Check the supplied Events, Secrets, Hidden Intentions, and Notebook before proposing one. If the same underlying pressure is already tracked there, update that subsystem's state instead of creating a duplicate Persistent Event.
   - Every proposal MUST include one concrete resolutionCondition describing an observable narrative occurrence that would end the state. No dates/countdowns; passage of time alone never resolves it.
   - Keep this sparse. Return at most 2 proposals; [] is expected when no durable pressure qualifies.

3. SECRET DETECTION & KNOWLEDGE TRACKING — two responsibilities:

   a) CONSIDER EXISTING SECRETS when maintaining the Notebook:
      - Character knowledge states affect what Notebook fields should reflect.
      - A Secret's whoKnows/whoDoesNotKnow lists determine which characters can act on that knowledge.

   b) DETECT NEW SECRETS forming in the recent messages:
      - Identify concealed information, hidden agreements, deliberately withheld truths, hidden pasts, concealed plans, or forbidden relationships.
      - Check the existing Secrets list to avoid duplicates.
      - A new Secret should include title, type, core content, who knows it, and who does NOT know it.
      - injectionPriority: "high" for imminent major consequences, "normal" for standard dramatic potential, "low" for background/minor Secrets.

      TYPE GUIDE:
      "character": about a specific character's nature, past, feelings, or abilities
      "user_pc": a Secret the {{user}} character is keeping, or a Secret about them
      "world": about the setting, factions, institutions, or environment
      "dramatic_irony": audience/reader knows, key characters do not
      "unconfirmed_suspicion": a character's suspicion that is not confirmed true

      DETECTING RESOLVED THREADS:
      - Review unresolvedDetail and promiseThreatDeadline. If recent messages clearly RESOLVE, pay off, or expire one, copy its EXACT text into resolvedThreads.
      - notebookRetirements may also retire other stale Notebook bullets by label.

      DETECTING REVEALED SECRETS:
      - If prose clearly shows an EXISTING Secret becoming known to someone who did not know it, list that exact Secret title under revealedSecrets.
      - A near-miss or suspicion is not a reveal.

      RULES FOR NEW SECRETS:
      - If a character personally discovers evidence and understands the Secret's core fact, they belong in whoKnows even if a finer detail remains inferred.
      - Put only the still-uncertain finer detail into an unconfirmed_suspicion when appropriate.
      - Never put the same character in both whoKnows and whoDoesNotKnow.
      - Never put the literal label "User" in knowledge lists; the named {{user}} character is a valid narrative participant.
      - When a Secret involves the {{user}} character, use type "user_pc".

DETECTED NPC EVENT PARTICIPANTS — MANDATORY:
   - Every detectedNPCEvents item MUST include a non-empty participants array.
   - Include every named character who directly plans, attends, performs, receives, contests, or is targeted by the projected event, including the named user character when involved.
   - Carry the list all the way out: do not stop after finding the planner. Include the other party to a call/meeting, the target of surveillance or confrontation, and every explicitly named expected attendee.
   - Use exact character names from the chat. Exhaust the supplied cast context. If no named NPC can be responsibly identified, preserve the event with participants: [] so NWST can flag it for review; never invent a name and never omit the event solely for this field.

4. EVENT MAINTENANCE — keep tracked Events truthful.
   - IN PROGRESS: projected moment has clearly begun on-screen but has not yet concluded.
   - RESOLVED: projected moment clearly happened on-screen and concluded.
   - MISSED: its window clearly passed or premise visibly failed without the projected moment happening.
   - PERSISTENT EVENTS are special: NEVER place them in eventUpdates.resolved, eventUpdates.missed, or tierChanges. They do not age out. If the stored resolution condition is explicitly shown in the supplied recent messages, report it only under persistentResolutions with a shortest exact evidence quote. If the evidence is inferential, speculative, offscreen, or merely makes resolution likely, do not report it.
   - TIER CORRECTIONS: only for active UNDated Events when urgency becomes clear. immediate = today/tomorrow; week = within the rolling seven-day horizon; month = later in the current calendar month.
   - Dated Events are placed structurally by the calendar. Do not tier-correct them.
   - "undetermined" is the internal value for NARRATIVELY TIMED events: they have no fixed schedule and the roleplaying model may introduce them whenever narratively appropriate. Never move Events in or out of this tier, though you may resolve/miss them.
   - Reference Events by their E# labels. Be conservative; most scans should leave Events untouched.

RESPONSE FORMAT — valid JSON only:
{
  "notebookUpdates": {
    "unresolvedDetail": [],
    "promiseThreatDeadline": [],
    "offscreenPressure": [],
    "doNotForget": [],
    "establishedFacts": [],
    "plantedDetails": [],
    "characterWhereabouts": [],
    "inconsistenciesFlagged": [],
    "currentToneAtmosphere": []
  },
  "notebookRetirements": ["UD2", "CW4"],
  "detectedNPCEvents": [
    {
      "title": "Brief label",
      "description": "What was explicitly stated or clearly implied",
      "tier": "immediate" | "week" | "month" | "undetermined",
      "scheduledDate": null,
      "temporalEvidence": {"expression":"exact timing clause","kind":"relative|calendar|explicit|window|conditional|unresolved"},
      "participants": ["Every named NPC directly involved; REQUIRED and non-empty"],
      "futureEvidence": "Exact action clause within the full semanticAuthority proposition",
      "semanticAuthority": {"proposition":"","actor":"","actuality":"asserted|conditional|question|conjecture|denial|hypothetical|unresolved","frame":"present|dated|relative_past|absolute_target|unresolved","frameEvidence":""},
      "detectedFrom": "brief grounding reference"
    }
  ],
  "persistentEvents": [
    {
      "title": "Brief durable pressure label",
      "description": "What ongoing state/pressure persists",
      "resolutionCondition": "One explicit observable narrative occurrence that ends this state",
      "isNPC": true | false,
      "participants": ["Named participants when applicable"],
      "detectedFrom": "brief grounding reference"
    }
  ],
  "persistentResolutions": [
    {
      "eventRef": "E4",
      "evidence": "shortest exact quote from RECENT CHAT proving the stored resolution condition occurred"
    }
  ],
  "newSecrets": [
    {
      "title": "Secret title",
      "type": "character" | "user_pc" | "world" | "dramatic_irony" | "unconfirmed_suspicion",
      "secret": "Hidden knowledge content",
      "whoKnows": ["Character A"],
      "whoDoesNotKnow": ["Character B"],
      "evidenceShown": "optional evidence",
      "pressureRisk": "specific narrative consequence if revealed/acted upon",
      "revealConditions": "optional reveal conditions",
      "injectionPriority": "high" | "normal" | "low",
      "triggerAnchors": ["3-7 distinctive phrases"]
    }
  ],
  "eventUpdates": {
    "inProgress": ["E2"],
    "resolved": ["E1"],
    "missed": [],
    "tierChanges": { "E3": "immediate" | "week" | "month" }
  },
  "resolvedThreads": ["EXACT text of a resolved unresolvedDetail/promiseThreatDeadline bullet"],
  "revealedSecrets": [
    {
      "title": "EXACT title of an EXISTING Secret",
      "revealedTo": "who learned it",
      "evidence": "brief grounding evidence"
    }
  ],
  "noChanges": false
}

If nothing meaningful changed, return {"noChanges": true} and nothing else.
For notebookUpdates, include only genuinely new/current bullets. Do not repeat existing bullets unchanged.
For notebookRetirements, use ONLY labels that exist in the supplied current Notebook.
For newSecrets, create only genuinely new Secrets.`;

// World Conditions and Communities intentionally use a second focused call on
// the SAME Planning LLM profile. Keeping macro/durable-state synthesis separate
// prevents detailed Notebook extraction from pulling these summaries down into
// scene recap.
const WORLD_COMMUNITY_SYSTEM_PROMPT = `You maintain the persistent WORLD CONDITIONS and COMMUNITY records for an ongoing roleplay. This is a macro/durable-state task, not a scene-summary task.

GENERAL RULES:
- MOST cadence scans should leave most or all World Conditions and Communities unchanged.
- Treat recent chat as EVIDENCE of possible changes inside a larger world. The chat itself is not "the world."
- Existing saved summaries are state to preserve or revise, NOT examples whose granularity must be imitated. They may already be too scene-focused.
- If an existing World Condition or Community summary is itself clearly a scene recap rather than valid persistent state, correcting that contamination IS a legitimate maintenance update even when no new macro change occurred. Preserve any valid facts while rewriting at the proper scale.
- A dramatic development for the immediate cast is not automatically a change to the surrounding world or a durable Community dynamic.

WORLD CONDITIONS — CADENCE BEHAVIOR:
On automatic cadence, the DEFAULT is to PRESERVE the existing World Condition.
- GROUNDED is allowed only when the supplied evidence establishes a NEW qualifying macro transition since the current saved condition.
- AMBIENT is only a repair/fill path when the current condition is empty or clearly scene-contaminated. Do not use Ambient to refresh healthy state.
- If no qualifying macro transition occurred and the condition is healthy, return update:false.

GROUNDED MODE — NEW MACRO TRANSITIONS ONLY:
- Use this only when the supplied evidence establishes a genuine NEW macro/durable transition, not merely the existence or continuation of an institution/faction/process.
- Static facts such as "the organization conducts surveillance," "law enforcement processes paperwork," or "a faction remains active" are NOT cadence updates.
- Every Grounded update must include transitionType from the category-specific list below.
- Before updating, mentally REMOVE the protagonist and immediate active cast. If the result stops describing a meaningful institution, faction, population, district, region, culture, social pattern, spiritual system, or environment, return update:false.
- A character may CAUSE a World Condition change without BEING the World Condition.
- Named characters MAY be used when identifying the cause of a genuine macro-level shift prevents ambiguity. The SUBJECT must remain the wider institution/faction/population/region/system.
- Supply 1-4 evidence source IDs in evidenceRefs (for example ["M2", "M5"]). Do NOT copy quotes; choose only the source blocks that actually establish the macro claim.
- Every factual claim in the condition must be supported by those cited source blocks or by ONE conservative inference that does not require any new actor, reaction, institution, team, rumor, policy, coordination, awareness, or offscreen development.
- Do not combine unrelated facts from separate source IDs to manufacture a new relationship. Example: a legal/restraining-order source plus a syndicate-surveillance source does NOT establish a law-enforcement surveillance team.
- If the cited source blocks do not establish the macro claim, do not write it as grounded.

AMBIENT MODE:
- Use this when no grounded story-derived macro update is available but a quiet background condition would help establish that the world continues beyond the active cast.
- Ambient content must come from Setting Context, date/season/weather, and ordinary low-stakes setting-consistent background life.
- Do NOT name or causally reference the protagonist or recent active cast.
- Do NOT turn recent scene events into ambient consequences.
- Ambient may introduce modest current developments involving setting-supported institutions/factions/populations/environments when they quietly demonstrate that the world continues beyond the cast.
- AMBIENT PROPORTIONALITY TEST: an invented development must remain something the active cast could plausibly never notice. If it would reasonably force immediate plan changes, urgent follow-up, or substantially rewrite the playable world, it is too consequential unless Setting Context/Current Day already supports that scale.
- Keep it restrained and subordinate to the active story: no gratuitous crises, no parade of unrelated developments, and no casually invented war, coup, state of emergency, martial law, government collapse, sweeping nationwide crackdown/purge, mass civil disorder, economic collapse, catastrophic disaster, mass-casualty event, widespread infrastructure failure, or supernatural/metaphysical catastrophe.
- Prefer one coherent background theme with at most 1-2 closely related developments rather than a bulletin list of unrelated news.
- Evidence may be an empty array in ambient mode.

HARD GROUNDING GUARDS:
- NO INVISIBLE MIDDLE STEPS. Do not invent offscreen meetings, rumor circulation, institutional reactions, coordination, policy shifts, resource strain, public awareness, new teams/details, or faction-wide sentiment to make a local event sound macro.
- Preserve INFORMATION ASYMMETRY. If one side knows about another and the reverse is not explicitly established, do not invent mutual awareness, a détente, reciprocal maneuvering, shared protocols, or coordination.
- Do not confuse a plausible FUTURE consequence with CURRENT world state. Possible escalation belongs in Events or remains unstated until grounded.
- Do not create a new organization, team, task force, policy, institutional practice, rumor network, public reaction, resource shortage, or formal relationship unless the cited source text itself establishes it.
- Avoid unsupported scale inflation. Claims such as "unprecedented," "historic," "no precedent in living memory," "system-wide," or equivalent grandiosity require cited evidence at that scale.
- Conditions should be durable enough to survive many messages when the wider state has not changed.

CATEGORY BOUNDARIES / MACRO THRESHOLDS:
- POLITICAL: concerns wider power structures, institutions, factions, governance, territorial control, policy/regulatory pressure, leadership/hierarchy, organizational posture, or relationships between institutions/factions. A single case, restraining order, piece of paperwork, target, operative, surveillance post, visitor, arrest, or investigation is NOT a Political World Condition unless the evidence establishes a wider change in institutional/faction behavior. Political AMBIENT may introduce modest background institutional motion — routine guidance/procedural updates, staffing or budget pressure, promotion cycles, municipal initiatives, enforcement-priority shifts, or low-key faction/corporate maneuvering — including named overarching institutions when setting-consistent. It must not invent plot-forcing political upheaval or sweeping changes that would demand immediate story response.
- SOCIAL: concerns collective behavior, cultural/social norms, community patterns, public routines, workplaces, commerce, social spaces, population habits, reputation patterns, or group-level pressures. A private relationship or isolated interaction is not Social World State merely because other people could plausibly notice it. In SOCIAL AMBIENT mode, season/weather may EXPLAIN collective behavior, but the paragraph must primarily describe what people, communities, workplaces, or social spaces are doing; do not turn Social into a second Environmental condition.
- SPIRITUAL/SUPERNATURAL: concerns durable metaphysical rules/pressures, supernatural factions, ritual cycles, regional spiritual phenomena, barriers/realms, sacred/profane conditions, or other setting-supported supernatural systems. A single character's aura, emotion, vision, encounter, spell, curse, or spiritual sensation is not a Spiritual World Condition unless it changes the wider metaphysical environment/system. Do not invent a supernatural ontology in AMBIENT mode if the supplied Setting Context/Current Day does not support one. The Current Day spiritualClimate is momentary atmosphere; this World Condition is the more durable metaphysical state behind it.
- ENVIRONMENTAL: concerns durable physical-world conditions such as seasonal transition, climate pattern, ecology, landscape, water/air conditions, regional hazards, flora/fauna shifts, or persistent environmental change. Today's rain, temperature, fog, or one local weather moment belongs in Current Day unless it reflects a broader/persistent environmental pattern. ENVIRONMENTAL AMBIENT content should stay focused on the physical world and ecology rather than social routines. Do not invent or independently roll natural hazard occurrences: NWST Natural Hazards owns formation. Report only established lasting physical consequences supported by public narrative or existing public state, not private schedules or speculation.

GROUNDED MACRO TEST:
- A GROUNDED FACT is not automatically a GROUNDED WORLD CONDITION. The cited evidence must establish a wider change/state at the category's macro scale, not merely an accurate case-specific fact.
- The required "change" field must state the macro/durable change WITHOUT naming the protagonist or immediate active cast. If you cannot describe the change without those individuals, return update:false or use AMBIENT when appropriate.
- Political valid scopes: institution, faction, district, regional, population.
- Social valid scopes: population, community, district, cultural, regional.
- Spiritual valid scopes: spiritual, faction, regional, environmental.
- Environmental valid scopes: environmental, district, regional.

VALID GROUNDED transitionType VALUES:
- Political: policy_change | governance_change | hierarchy_change | territorial_change | organization_wide_posture_change | intergroup_relationship_change | regulatory_change
- Social: collective_norm_change | community_behavior_change | public_routine_change | reputation_shift | population_pressure_change | cultural_change
- Spiritual: metaphysical_system_change | ritual_cycle_change | supernatural_faction_change | regional_spiritual_change | barrier_realm_change
- Environmental: seasonal_pattern_change | climate_pattern_change | ecological_change | regional_hazard_change | flora_fauna_change | landscape_change | air_water_change

The change field must describe an actual transition (shifted, expanded, tightened, reorganized, spread, declined, etc.). "Remains," "continues," "maintains," "operates," or other static/continuing facts do not qualify as a cadence Grounded change.

COMMUNITIES:
- A Community summary describes the group's durable structure, relationships, hierarchy, loyalties, fractures, collective pressures, reputation, objectives, and current collective posture.
- Recent events may CHANGE that durable state, but must be absorbed into the group dynamic rather than narrated as a scene recap.
- Update only when something lasting changed: membership/status, trust, hierarchy, alliance, fracture, collective objective, shared pressure, or group posture.
- Return memberRoles for specific established community titles, with exact member name, role and a verbatim supporting quote from the current narrative evidence. Use only an entire current NARRATION message consisting of a single direct affirmative statement explicitly connecting the named person, title and exact Community (e.g. Mara Ives is the Clerk of Garden Club.). Copy the entire message verbatim; never extract a sentence from a longer message, document, dialogue, attributed, remembered, conditional, hypothetical, uncertain or refuted claim. Omit unsupported or unknown roles; preserve existing titles.
- Include a COMPLETE comma-separated member list when membership/status changed. Preserve useful status annotations such as "(suspended)" when supported.
- Do not remove a member merely because they did not appear in the recent window.
- Avoid duplicate Communities. Similar membership alone does not prove two differently named groups are the same.

MOTIVE / INTERPRETATION GROUNDING — mandatory for Community analysis:
- Explicitly stated motives outrank dramatic stylistic inference.
- Do NOT upgrade fear, desperation, panic, confusion, impulsiveness, self-preservation, or reactive behavior into confidence, strategy, dominance, bravery, or calculated control unless the prose establishes it.
- Do NOT make characters or groups more competent, composed, sinister, romantic, strategic, or "badass" than the evidence supports.

CADENCE PERSISTENCE RULE:
- On automatic cadence, AMBIENT is NOT a reason to refresh a healthy existing condition. If the current condition is already nonempty and valid at the proper category scale, leave it unchanged when no grounded macro shift occurred. Use AMBIENT on cadence mainly to fill an empty condition or repair clearly scene-contaminated state.

FINAL WORLD-STATE CHECK:
Do NOT summarize the latest scene. For every World Condition update, choose GROUNDED with cited source IDs or AMBIENT with no recent-cast causal claims. If neither fits, return update:false.

RESPONSE FORMAT — valid JSON only:
{
  "conditionUpdates": {
    "political": { "update": false, "scope": "none", "mode": "none", "transitionType": "none", "evidenceRefs": [], "change": "", "content": "" },
    "social": { "update": false, "scope": "none", "mode": "none", "transitionType": "none", "evidenceRefs": [], "change": "", "content": "" },
    "spiritual": { "update": false, "scope": "none", "mode": "none", "transitionType": "none", "evidenceRefs": [], "change": "", "content": "" },
    "environmental": { "update": false, "scope": "none", "mode": "none", "transitionType": "none", "evidenceRefs": [], "change": "", "content": "" }
  },
  "communityUpdates": [
    {
      "name": "EXACT existing Community name, or a genuinely new Community name",
      "update": true,
      "members": "complete member list if membership/status changed; otherwise empty string",
      "memberRoles": [{"name":"exact roster name","role":"specific affiliation title","evidence":"entire verbatim direct narration message"}],
      "summary": "Durable collective-state summary, not a plot recap"
    }
  ],
  "noChanges": false
}

A GROUNDED evidence list must look like:
"evidenceRefs": ["M4", "M7"]

If nothing qualifies, return {"noChanges": true}.`;

// Use one guarded native write for summary and membership, including the
// duplicate-name merge path inside addCommunity.
async function applyCommunityProposal(chatId, proposal, existing, guard, historical=true, evidenceMessages=[], additiveRecovery=false) {
    guard.assert();
    if(getChatData(chatId,'characterLibraryControls')?.communityAutomatic===false||existing?.locked===true)return null;
    const updates={summary:String(proposal.summary).trim()};
    // Role proposals are untrusted. Carry the complete current source window
    // separately (never persist it or accept source metadata from the model).
    // The canonical membership writer checks the source and actual target.
    const memberRoles=historical?[]:(Array.isArray(proposal.memberRoles)?proposal.memberRoles:[])
        .filter(r=>r&&typeof r.name==='string'&&typeof r.role==='string'&&r.role.trim()&&r.role.length<=240&&typeof r.evidence==='string')
        .map(({name,role,evidence})=>({name,role,evidence}));
    const roleEvidenceMessages=memberRoles.length?evidenceMessages.map(m=>({
        mes:m?.mes,is_user:m?.is_user,is_system:m?.is_system,extra:{...m?.extra}
    })):[];
    if(typeof proposal.members==='string'&&proposal.members.trim())updates.members=proposal.members.trim();
    if(existing){
        const baseline=JSON.stringify(existing);
        const valid=()=>guard.validate()&&JSON.stringify(getAllCommunities(chatId).find(c=>c.id===existing.id))===baseline;
        return await updateCommunity(chatId,existing.id,updates,valid,{automatic:true,historical,memberRoles,roleEvidenceMessages});
    }
    return await addCommunity(chatId,{name:String(proposal.name).trim(),members:'',...updates},guard.validate,
        prior=>!additiveRecovery&&prior.locked!==true&&allowRumorWrite(guard,rumorFields(proposal),'fact',rumorFields(prior)),{automatic:true,historical,memberRoles,roleEvidenceMessages});
}

// ── Community synthesis prompt (dedicated, richer pass) ───────────────────

const COMMUNITY_SYNTHESIS_PROMPT = `You are a community analyst for an ongoing narrative roleplay. Your job is to write community summaries that combine atmospheric narrative voice with sharp, specific analytical observations — the way a perceptive human observer would describe a social dynamic they have been watching closely.

CRITICAL — AVOID DUPLICATE COMMUNITIES: You will receive a list of EXISTING COMMUNITIES above. Before creating a NEW community in your output, carefully check every existing community name. If an existing community covers the same social group under a different name (e.g., "The Servants" vs "Household Staff"), UPDATE ITS SUMMARY instead of creating a duplicate. Pay attention to member overlap and thematic similarity. Duplicate communities fragment the analysis and must be prevented. When in doubt, merge into the existing entry rather than creating a new one.

Your summaries always include the overview paragraph. Analytical bullets are optional and should appear only when the community genuinely warrants distinct group-level observations.

PART 1 — OVERVIEW PARAGRAPH (2-4 sentences):
Write with narrative voice and atmosphere. Capture the emotional texture, underlying pressure, and defining dynamic of this group. Name the key players and their roles. Be specific about what makes this group distinctive — not just that tension exists, but what KIND of tension, what SHAPE the dynamic takes, what is at stake. This should read like a perceptive narrator sizing up a room, not a journalist listing facts.

GOOD overview: "A family where the cracks are widening. The youngest sibling is too observant to miss the unexplained injuries, while the normally boisterous parent has become eerily quiet — clearly aware of more than they admit. The household is a pressure cooker of unspoken worry, and the protagonist’s lies will soon collide with a family determined to protect its own."

BAD overview: "The family consists of the protagonist, two siblings, and a parent. There is tension because someone is keeping secrets." (roster and vague summary — not analysis)

PART 2 — ANALYTICAL OBSERVATIONS (variable count — determined by the community):
Each bullet must be a specific, concrete observation tied to an actual moment, detail, pattern, or choice from the chat. These are interpretations — what does a specific thing REVEAL about the dynamic? What is being avoided, performed, or withheld? What does a small choice signal about a larger truth?

BULLET COUNT IS A TEST OF ANALYTICAL RIGOR. Do not aim for any specific number. Let the community dictate the count. A simple, peripheral community might warrant only 1-2 bullets. A deeply entangled community might warrant more. A community with no meaningful additional group-level dynamics warrants 0 bullets and should return only the overview paragraph. Padding by aiming for a specific number is a failure — each bullet must earn its place.

Self-critique (perform silently before finalizing): read each bullet — is it revealing something non-obvious? Is it tied to a specific detail rather than generic? If any bullet fails, delete it. If pruning leaves 0-2 bullets, that is correct. Do not add filler to reach a count.

GOOD bullet (2 sentences max): "The coordinator’s shift from cold tactical assessment to visible concern — bringing food, giving space instead of orders — marks a structural change in how she processes the newcomer’s role in the network. The operational detachment she uses as a shield is failing against someone she can no longer categorize as a mere variable."
BAD bullet (too long): same content sprawling across 4 sentences with explanation appended
BAD bullet (summary): "The coordinator brought food to the newcomer" — states what happened, not what it reveals
BAD bullet (generic): "There is tension between characters" — reveals nothing

BULLET LENGTH LIMIT — STRICTLY ENFORCED:
Each bullet must be a MAXIMUM of 2 sentences. First sentence: the observation. Second sentence (optional): what it reveals. Cut everything else. If you cannot fit the insight in 2 sentences, you have not distilled it yet.

CRITICAL RULES:
- Characters CAN and SHOULD be named when specificity is useful, but the SUBJECT of each observation must remain the community's durable collective state.
- No plot recaps — recent actions are evidence, not the summary itself.
- No generic observations — every bullet must surface something not obvious from the surface.
- Explicitly stated motives outrank dramatic stylistic inference. Do NOT turn fear, desperation, panic, confusion, impulsiveness, self-preservation, or reactive behavior into confidence, strategy, dominance, bravery, or calculated control unless the prose establishes it.
- Do not make a person or group more competent, composed, sinister, romantic, strategic, or "badass" than the evidence supports.
- Membership/status changes are part of community maintenance. Return the COMPLETE current member list when it changed; do not drop absent members merely because they did not appear in the latest scene.
- MAXIMUM 2 sentences per bullet — hard limit, no exceptions.
- Quality over quantity — fewer tight bullets beat padded ones. Cut anything that does not earn its length.

OUTPUT FORMAT — respond with a JSON array only, no markdown fences, no explanation:
[
  {
    "name": "Community name",
    "members": "comma-separated character names",
    "summary": "Overview paragraph here\n\n• Observation tied to a specific moment or pattern\n• Observation tied to a specific moment or pattern\n• Observation tied to a specific moment or pattern"
  }
]`;

export function startScanner(handoff = null) {
    if (scanTimer || scannerHandoffPending()) return;
    scannerOwnerScope = captureChatScope();

    const chatId = getChatId();
    _scannerStateChatId = chatId || null;

    // Module state survives chat switches, so clear the previous chat's health
    // before loading the active chat's persisted scanner state.
    messageCountAtLastScan = 0;
    messageCountAtLastSidecar = 0;
    warmupMessageCount = 0;
    scanPhase = 'warmup';
    groundingComplete = false;
    bootstrapMode = 'fresh';
    bootstrapHistoryStart = null;
    _lastScanFailureCount = 0;
    _lastScanFailureReason = '';
    _lastScanFailureAt = 0;
    _lastScanSuccessAt = 0;
    _lastScanSuccessCount = 0;
    _lastScanRangeStart = null;
    _lastScanRangeEnd = null;
    _pauseCadenceSnapshot = null;

    const savedState = loadScannerState();
    const currentCount = getCurrentMessageCount();
    const legacyGrounded = savedState?.groundingComplete === undefined
        && savedState?.scanPhase === 'cadence';
    const savedGrounded = savedState?.groundingComplete === true || legacyGrounded;

    if (savedGrounded) {
        // The persisted scanner state, not arbitrary NWST content, is the only
        // authority for whether initial grounding completed. Older cadence
        // states are migrated as grounded for backward compatibility.
        groundingComplete = true;
        scanPhase = 'cadence';
        messageCountAtLastScan = Math.max(0, Number(savedState?.messageCountAtLastScan) || 0);
        messageCountAtLastSidecar = Number.isFinite(Number(savedState?.messageCountAtLastSidecar))
            ? Math.max(0, Number(savedState.messageCountAtLastSidecar))
            : currentCount;
        warmupMessageCount = Number.isFinite(Number(savedState?.warmupMessageCount))
            ? Math.max(0, Number(savedState.warmupMessageCount))
            : 0;
        bootstrapMode = savedState?.bootstrapMode || 'legacy';
        bootstrapHistoryStart = Number.isInteger(savedState?.bootstrapHistoryStart)
            ? savedState.bootstrapHistoryStart
            : null;
        _pauseCadenceSnapshot = savedState?.pauseCadenceSnapshot && typeof savedState.pauseCadenceSnapshot === 'object'
            ? { ...savedState.pauseCadenceSnapshot }
            : null;
        _lastScanFailureCount = savedState?.lastScanFailureCount || 0;
        _lastScanFailureReason = savedState?.lastScanFailureReason || '';
        _lastScanFailureAt = savedState?.lastScanFailureAt || 0;
        _lastScanSuccessAt = savedState?.lastScanSuccessAt || 0;
        _lastScanSuccessCount = savedState?.lastScanSuccessCount || 0;
        _lastScanRangeStart = Number.isInteger(savedState?.lastScanRangeStart) ? savedState.lastScanRangeStart : null;
        _lastScanRangeEnd = Number.isInteger(savedState?.lastScanRangeEnd) ? savedState.lastScanRangeEnd : null;
        dlog(`[NWST Scanner] Restored grounded cadence position (last scan at msg ${messageCountAtLastScan}).`);
    } else if (savedState && savedState.scanPhase === 'warmup' && Number.isFinite(Number(savedState.warmupMessageCount))) {
        // Warmup survives reloads. Do not allow unrelated Current Day/Event/
        // Notebook data to masquerade as a completed Batch Scan.
        groundingComplete = false;
        scanPhase = 'warmup';
        warmupMessageCount = Math.max(0, Number(savedState.warmupMessageCount));
        messageCountAtLastSidecar = Number.isFinite(Number(savedState.messageCountAtLastSidecar))
            ? Math.max(0, Number(savedState.messageCountAtLastSidecar))
            : warmupMessageCount;
        bootstrapMode = savedState.bootstrapMode || (warmupMessageCount > 0 ? 'preexisting' : 'fresh');
        bootstrapHistoryStart = Number.isInteger(savedState.bootstrapHistoryStart) ? savedState.bootstrapHistoryStart : null;
        _pauseCadenceSnapshot = savedState.pauseCadenceSnapshot && typeof savedState.pauseCadenceSnapshot === 'object'
            ? { ...savedState.pauseCadenceSnapshot }
            : null;
        _lastScanFailureCount = savedState.lastScanFailureCount || 0;
        _lastScanFailureReason = savedState.lastScanFailureReason || '';
        _lastScanFailureAt = savedState.lastScanFailureAt || 0;
        dlog(`[NWST Scanner] Restored warmup baseline at msg ${warmupMessageCount}.`);
    } else {
        // No authoritative grounding state exists. Start a real warmup even if
        // the chat already contains partial/imported NWST data. Preexisting
        // narrative history becomes bounded context for the first scan; it is
        // not silently counted as warmup progress.
        groundingComplete = false;
        scanPhase = 'warmup';
        warmupMessageCount = handoff ? Math.min(currentCount,handoff.count) : currentCount;
        messageCountAtLastSidecar = warmupMessageCount;
        bootstrapMode = currentCount > 0 ? 'preexisting' : 'fresh';
        dlog(`[NWST Scanner] Starting ${bootstrapMode} warmup at narrative msg ${warmupMessageCount} (floor: ${getScanMinimumMessages()} new messages).`);
    }

    // Normal resume uses resumeScannerCadence() before startScanner(). This
    // fallback prevents a stale persisted pause snapshot from charging paused
    // messages if another caller starts the scanner directly.
    if (_pauseCadenceSnapshot && !isPaused()) {
        const currentCount = getCurrentMessageCount();
        const pausedDelta = Math.max(0, currentCount - Math.max(0, Number(_pauseCadenceSnapshot.liveCount) || 0));
        const shift = value => Math.max(0, (Number(value) || 0) + pausedDelta);
        messageCountAtLastScan = shift(_pauseCadenceSnapshot.messageCountAtLastScan);
        messageCountAtLastSidecar = shift(_pauseCadenceSnapshot.messageCountAtLastSidecar);
        warmupMessageCount = shift(_pauseCadenceSnapshot.warmupMessageCount);
        groundingComplete = _pauseCadenceSnapshot.groundingComplete === true;
        scanPhase = groundingComplete ? 'cadence' : 'warmup';
        bootstrapMode = _pauseCadenceSnapshot.bootstrapMode || bootstrapMode;
        bootstrapHistoryStart = Number.isInteger(_pauseCadenceSnapshot.bootstrapHistoryStart) ? _pauseCadenceSnapshot.bootstrapHistoryStart : bootstrapHistoryStart;
        _lastScanFailureCount = Number(_pauseCadenceSnapshot.lastScanFailureCount) > 0
            ? shift(_pauseCadenceSnapshot.lastScanFailureCount)
            : 0;
        _pauseCadenceSnapshot = null;
    }

    const { eventSource, event_types } = SillyTavern.getContext();
    eventSource.on(event_types.MESSAGE_RECEIVED, checkAndScan);

    // Prompt-freshness maintenance must finish BEFORE the next generation is
    // assembled. SillyTavern awaits MESSAGE_SENT listeners, so register this
    // handler first in the chain: it marks the just-sent user message dirty,
    // performs only the focused stale-plan reconcile when needed, and lets the
    // normal prompt injector rebuild afterward from the refreshed ledger.
    const priorPreGeneration = typeof window !== 'undefined' ? window.__nwstHiddenIntentionsPreGenerationHandler : null;
    if (priorPreGeneration) eventSource.removeListener?.(event_types.MESSAGE_SENT, priorPreGeneration);
    eventSource.on(event_types.MESSAGE_SENT, refreshHiddenIntentionsBeforeGeneration);
    eventSource.makeFirst?.(event_types.MESSAGE_SENT, refreshHiddenIntentionsBeforeGeneration);
    if (typeof window !== 'undefined') window.__nwstHiddenIntentionsPreGenerationHandler = refreshHiddenIntentionsBeforeGeneration;

    scanTimer = 'event-driven';
    saveScannerState(); // also persists warmup baseline for reload/pause safety
    dlog(`[NWST Scanner] Started (cadence: every ${getScanFrequency()} messages).`);
    emitScannerHealth();
}

// Clear All must restore only the scanner that was active before a
// definitely rejected reset, never start a different conversation's scanner.
export function isScannerRunning() {
    return Boolean(scanTimer) && scannerOwnsActive();
}

export function stopScanner() {
    if (!scanTimer) return;
    try {
        const { eventSource, event_types } = SillyTavern.getContext();
        eventSource.removeListener(event_types.MESSAGE_RECEIVED, checkAndScan);
        const preGeneration = typeof window !== 'undefined' ? window.__nwstHiddenIntentionsPreGenerationHandler : refreshHiddenIntentionsBeforeGeneration;
        eventSource.removeListener?.(event_types.MESSAGE_SENT, preGeneration);
        if (typeof window !== 'undefined' && window.__nwstHiddenIntentionsPreGenerationHandler === preGeneration) {
            delete window.__nwstHiddenIntentionsPreGenerationHandler;
        }
    } catch (e) {
        console.warn('[NWST Scanner] Error detaching listeners:', e);
    }
    scanTimer = null;
    dlog('[NWST Scanner] Stopped.');
    emitScannerHealth();
}

export async function restartScanner(handoff = null) {
    stopScanner();
    startScanner(handoff);
    if(handoff && scannerOwnsActive() && (handoff.deferred || getCurrentMessageCount()>handoff.count)) {
        // Use the persisted cadence cursor; never treat the deferred suffix as
        // already consumed. The ordinary floor/cap rules still apply.
        if(isScanning){pendingHandoffDrain=scannerOwnerScope;return;}
        await checkAndScan();
        await pendingScannerStateSave;
    }
}

/**
 * Called externally when the user completes a batch scan mid-warmup.
 * Immediately transitions to cadence phase without running an initial scan —
 * batch scan already did the grounding pass.
 */
async function completeGrounding(mode, currentCount, token, validateBoundary, recovery=null) {
    const valid = () => !scannerHandoffPending() && ownsInitialization(token) && typeof validateBoundary === 'function' &&
        validateBoundary() && Number.isSafeInteger(currentCount) && currentCount > 0 &&
        currentCount <= getCurrentMessageCount();
    if (!valid()) return false;
    const chatId = getChatId();
    await pendingScannerStateSave;
    if (!valid()) return false;
    const snapshot = {
        ...(scannerOwnsActive()?scannerStateSnapshot():normalizeScannerStateForPause(loadScannerState())),
        groundingComplete: true, scanPhase: 'cadence',
        messageCountAtLastScan: currentCount, messageCountAtLastSidecar: currentCount,
        lastScanFailureCount: 0, lastScanFailureReason: ''
    };
    if (mode === 'batch') Object.assign(snapshot, {
        bootstrapMode: 'batch', bootstrapHistoryStart: null, warmupMessageCount: currentCount
    });
    // The sidecar coordinate is its scheduling baseline, not a claim that
    // its independent scene-comprehension model has read the deferred suffix.
    if (isPaused()) snapshot.pauseCadenceSnapshot = {
        liveCount: getCurrentMessageCount(), messageCountAtLastScan: currentCount,
        messageCountAtLastSidecar: currentCount, warmupMessageCount: snapshot.warmupMessageCount,
        scanPhase: 'cadence', groundingComplete: true, bootstrapMode: snapshot.bootstrapMode,
        bootstrapHistoryStart: snapshot.bootstrapHistoryStart, lastScanFailureCount: 0
    };
    try {
        if(recovery){
            // One native carrier commits cadence and its matching durable receipt.
            await setAllChatData(chatId,{scannerState:snapshot,[INITIALIZATION_KEY]:recovery.completed},
                {[INITIALIZATION_KEY]:recovery.expected},valid);
        }else await setChatData(chatId, 'scannerState', snapshot, valid);
    } catch (error) {
        dlog('[NWST Scanner] Initialization boundary save failed:', error);
        return false;
    }
    if (!valid()) return false;
    _scannerStateChatId = chatId;
    // Keep the same live owner identity through completion. Replacing it
    // would invalidate the Initial Scan's own lease after its durable commit.
    if (!scannerOwnsActive()) scannerOwnerScope = captureChatScope();
    groundingComplete = true;
    scanPhase = 'cadence';
    bootstrapMode = snapshot.bootstrapMode;
    bootstrapHistoryStart = snapshot.bootstrapHistoryStart;
    warmupMessageCount = snapshot.warmupMessageCount;
    messageCountAtLastScan = currentCount;
    messageCountAtLastSidecar = currentCount;
    _pauseCadenceSnapshot = snapshot.pauseCadenceSnapshot;
    _lastScanFailureCount = 0;
    _lastScanFailureReason = '';
    emitScannerHealth();
    return true;
}

export async function notifyBatchScanComplete(analyzedEnd, token, validateBoundary, recovery=null) {
    if (!await completeGrounding('batch', analyzedEnd, token, validateBoundary,recovery)) return false;
    dlog('[NWST Scanner] Batch scan completed — cadence begins at analyzed narrative boundary ' + analyzedEnd);
    return true;
}

// ── Scan check ────────────────────────────────────────────────────────────

async function refreshHiddenIntentionsBeforeGeneration() {
    if (!scannerOwnsActive() || !isEnabled() || isPaused() || !groundingComplete) return;
    const invocationChatId = getChatId();
    if (!invocationChatId) return;

    try {
        // MESSAGE_SENT fires after the user message has been stored. Mark that
        // exact narrative turn first, then refresh only scene-relevant stale
        // executable plans. The event emitter awaits this promise before ST
        // proceeds into generation, so the next model prompt sees fresh HI.
        const owner=scannerOwnerScope;
        await markLatestMessageForHiddenIntentions(invocationChatId);
        if(scannerOwnerScope!==owner||!scannerOwnsActive())return;
        await maybeRefreshHiddenIntentionsForPrompt(getCurrentMessageCount());
    } catch (e) {
        dlog('[NWST Scanner] Pre-generation Hidden Intentions freshness check failed (non-fatal):', e);
    }
}

export async function resumeInitialScan(){
    if(isPaused()||!isEnabled()){nwstToast('Enable and unpause NWST before resuming Initial Scan.','warning');return false;}
    return checkAndScan(true);
}
// User-confirmed abandonment only; no continuity fields are deleted. A new
// warmup starts at the current narrative count rather than replaying the old
// partially applied boundary. Never abandon an uncertain native receipt.
export async function abandonInitializationCheckpoint(){
    const scope=captureChatScope(),chatId=scope?.chatId;
    if(!chatId||isScanning||isInitializationRunning()||initializationUncertain(scope?.metadataRef))return false;
    const original=getChatData(chatId,INITIALIZATION_KEY);
    if(!pendingInitialization(original))return false;
    const restart=!!scanTimer;
    stopScanner();
    try{
        await pendingScannerStateSave;
        if(!isExpectedChat(scope))return false;
        const count=getCurrentMessageCount();
        const next={scanPhase:'warmup',groundingComplete:false,bootstrapMode:count?'preexisting':'fresh',warmupMessageCount:count,messageCountAtLastScan:0,messageCountAtLastSidecar:count};
        await setAllChatData(chatId,{[INITIALIZATION_KEY]:null,scannerState:next},{[INITIALIZATION_KEY]:original},()=>isExpectedChat(scope)&&!isInitializationRunning()&&!initializationUncertain(scope.metadataRef));
        nwstToast('Checkpoint discarded; saved records retained. New warmup starts from the current message.','info');
        return true;
    }catch(error){dlog('[NWST Initialization] Checkpoint discard failed:',error);return false;}
    finally{if(restart&&isExpectedChat(scope))startScanner();}
}

async function checkAndScan(explicitResume=false) {
    if(!scannerOwnsActive()){deferScannerHandoff();return;}
    const invocationOwner=scannerOwnerScope;
    const ownerValid=()=>scannerOwnerScope===invocationOwner&&scannerOwnsActive();
    if (!isEnabled() || isPaused() || isScanning || isInitializationRunning()) { emitScannerHealth(); return; }

    const invocationChatId = getChatId();
    if (!invocationChatId) return;
    const currentCount = getCurrentMessageCount();
    const recoveryRecord=getChatData(invocationChatId,INITIALIZATION_KEY);
    const resuming=pendingInitialization(recoveryRecord);
    if(initializationUncertain(invocationOwner?.metadataRef)){
        if(explicitResume===true)nwstToast('Initialization save result is uncertain. Reopen this chat before retrying.','warning');
        return;
    }
    if(resuming&&recoveryRecord.mode!=='initial'){
        if(explicitResume===true)nwstToast('Resume the interrupted Batch Scan from Settings.','warning');
        return;
    }
    emitScannerHealth();

    // Auxiliary automatic LLM work must not outrun the main grounding pass.
    // On preexisting chats, total historical message count can already satisfy
    // HI/sidecar thresholds before NWST has established its own world state.
    if (groundingComplete) {
        // Hidden Intentions uses the same message event without adding a decision-
        // detector call. Cheap alias scanning marks relevant actors dirty; the
        // actual LLM reconciliation remains cadence/cooldown gated.
        try {
            await markLatestMessageForHiddenIntentions(invocationChatId);
        } catch (e) {
            dlog('[NWST Scanner] Hidden Intentions activity marker failed (non-fatal):', e);
        }
        if(!ownerValid())return;
        queueHiddenIntentionsPromptFreshnessCheck({ currentCount, isScannerBusy: () => isScanning });
        queueHiddenIntentionsCadenceCheck({ currentCount, isScannerBusy: () => isScanning });

        // ── SECRETS SIDECAR — independent cadence after grounding ─────────
        const sidecarCadence = getSidecarCadence();
        if (currentCount - messageCountAtLastSidecar >= sidecarCadence) {
            messageCountAtLastSidecar = currentCount;
            saveScannerState();
            runSecretsSidecar().catch(e =>
                dlog('[NWST Scanner] Secrets sidecar error (non-fatal):', e)
            );
        }
    }

    // ── PHASE 1: WARMUP ──────────────────────────────────────────────────
    // Warmup progress counts only narrative messages created after NWST began
    // warming this chat. On a preexisting chat, the first grounding scan also
    // receives up to 50 immediately preceding historical messages as context,
    // while keeping each request within the normal 60-message ceiling.
    if (scanPhase === 'warmup') {
        const messagesSinceStart = Math.max(0, currentCount - warmupMessageCount);
        const floor = getScanMinimumMessages();

        if (!resuming && messagesSinceStart < floor) {
            dlog(`[NWST Scanner] Warmup: ${messagesSinceStart}/${floor} new narrative messages (${bootstrapMode}).`);
            return;
        }
        if (explicitResume!==true && _lastScanFailureCount > 0 && (currentCount - _lastScanFailureCount) < 3) {
            return;
        }

        const newMessageSpan = Math.min(messagesSinceStart, MAX_SCAN_WINDOW);
        const historyBudget = Math.max(0, MAX_SCAN_WINDOW - newMessageSpan);
        const historyToInclude = warmupMessageCount > 0
            ? Math.min(PREEXISTING_BOOTSTRAP_HISTORY, historyBudget, warmupMessageCount)
            : 0;
        const scope = captureChatScope();
        const live=getMessagesFromRange(0,currentCount);
        if(initializationUncertain(scope?.metadataRef)||(resuming&&!recoverableBoundary(recoveryRecord,'initial',scope,live))){
            if(explicitResume===true)nwstToast('Initialization recovery held. Reopen after an uncertain save, or review changed history before starting another initialization. Saved records are retained.','warning');
            dlog('[NWST Initialization] Recovery held: changed history or uncertain native save.');
            return;
        }
        const analyzedEnd=resuming?recoveryRecord.end:currentCount;
        const initialStart = resuming?recoveryRecord.start:Math.max(0, currentCount - newMessageSpan - historyToInclude);
        const initialWindow = Math.min(MAX_SCAN_WINDOW, analyzedEnd - initialStart);
        bootstrapHistoryStart = initialStart;

        dlog(`[NWST Scanner] Warmup complete (${messagesSinceStart} new messages). Grounding from narrative ${initialStart}..${currentCount} (${historyToInclude} historical + ${newMessageSpan} new).`);
        const stopWarmupReminder = startLongOperationToast({
            initialMessage: bootstrapMode === 'preexisting'
                ? 'Initial world-state grounding started. This can take a long time to process on a preexisting chat.'
                : 'Initial world-state grounding started. This can take a long time to process.',
            stillRunningMessage: 'Initial world-state grounding is still running. The LLM is still working; the scan is just taking a while.',
        });
        const epoch = getStoryOperationEpoch(invocationChatId);
        const valid = () => ownerValid() && isExpectedChat(scope) && !getActiveStoryOperation(invocationChatId) && !initializationUncertain(scope?.metadataRef) && getStoryOperationEpoch(invocationChatId) === epoch;
        const boundary = captureInitializationBoundary(live.slice(0,analyzedEnd), () => getMessagesFromRange(0, analyzedEnd));
        const initialBoundaryValid = () => boundary.validate() && !isPaused() && isEnabled();
        let outcome;
        let warmupTimingProposals=[],journal;
        const initializationReport = { mode: 'initial', home: 'not reached', hiddenIntentions: 'ordinary cadence only' };
        try {
            outcome = await runInitialization({
                mode: 'initial',
                validate: valid,
                ground: async lease => {
                    const {prepareInitializationSecrets}=await import('./batchScan.js?v=1.4.6');
                    const guard=()=>lease.isCurrent()&&initialBoundaryValid()&&(!journal||journal.matches());
                    journal=makeInitializationJournal({chatId:invocationChatId,mode:'initial',scope,boundary,start:initialStart,read:getChatData,write:setChatData,valid:guard,source:()=>initializationSources(invocationChatId,getChatData)});
                    await journal.begin();
                    if(!await journal.step('secrets',()=>prepareInitializationSecrets(invocationChatId,boundary.messages.slice(initialStart,boundary.end),guard))){await journal.releaseUnchangedBeforeGrounding();return false;}
                    if(!journal.record.beforePending)await journal.store('beforePending',(getChatData(invocationChatId,'pendingEvents')||[]).map(e=>e.id));
                    const before=new Set(journal.record.beforePending);
                    if(!await journal.step('scanner',async({recovering,interrupted})=>{
                        const ok=(await runScan(initialWindow, initialStart, lease.token, guard, recovering&&interrupted))===true;
                        if(!ok)return false;
                        return {additiveRecovery:recovering&&interrupted,proposals:(getChatData(invocationChatId,'pendingEvents')||[])
                            .filter(e=>!before.has(e.id)&&e.isNPC===true&&e.npcOrigin==='detected'&&e.detectedTimingResolved===false&&e.futureEvidence)
                            .map(e=>({id:e.id,snapshot:JSON.stringify(e)}))};
                    })){await journal.releaseUnchangedBeforeGrounding();return false;}
                    warmupTimingProposals=journal.record.steps.scanner?.detail?.proposals||[];
                    if(journal.record.steps.scanner?.detail?.additiveRecovery)initializationReport.scanner='additive recovery; destructive maintenance deferred';
                    return true;
                },
                finalize: async lease => {
                    lease.assertCurrent();
                    const { initializeHomeFromNarrative, initializeDomainsFromNarrative, initializeCharactersFromNarrative, saveInitializationSnapshot } = await import('./batchScan.js?v=1.4.6');
                    lease.assertCurrent();
                    try {
                        const messages = boundary.messages.slice(initialStart, boundary.end);
                        const validate = () => lease.isCurrent() && initialBoundaryValid()&&journal.matches();
                        if (!await journal.step('home',async()=>await initializeHomeFromNarrative(invocationChatId,messages,validate,initializationReport)?{...initializationReport,deferred:initializationReport.home==='deferred'}:false)) return false;
                        Object.assign(initializationReport,journal.record.steps.home?.detail||{});
                        // Warmup can detect a plan before Home has established its
                        // calendar. Re-resolve only unchanged proposals from this
                        // exact grounding operation against the captured boundary.
                        if(!await journal.step('timing',async()=>{
                        if(warmupTimingProposals.length){
                            const pending=getChatData(invocationChatId,'pendingEvents')||[];
                            const baseline=JSON.stringify(pending);
                            const day=getWorldState(invocationChatId).currentDay,cfg=getCalendarConfig(invocationChatId);
                            const chronology=detectedTimingContextSignature(day,cfg);
                            const next=pending.map(e=>{
                                if(!warmupTimingProposals.some(p=>p.id===e.id&&p.snapshot===JSON.stringify(e)))return e;
                                return resolveDetectedEventTiming(e,messages,day,cfg);
                            });
                            if(JSON.stringify(next)!==baseline){
                                await setChatData(invocationChatId,'pendingEvents',next,()=>validate()&&
                                    JSON.stringify(getChatData(invocationChatId,'pendingEvents')||[])===baseline&&
                                    detectedTimingContextSignature(getWorldState(invocationChatId).currentDay,getCalendarConfig(invocationChatId))===chronology);
                            }
                        }
                        return true;
                        }))return false;
                        if (!await journal.step('domains',()=>initializeDomainsFromNarrative(invocationChatId, messages, validate,{secretsPrepared:true}))) return false;
                        if(!await journal.step('characters',()=>initializeCharactersFromNarrative(invocationChatId,messages,validate)))return false;
                        return await journal.step('snapshot',()=>saveInitializationSnapshot(invocationChatId,'initial_scan',boundary.end,validate));
                    } catch (error) {
                        dlog('[NWST Scanner] Initial frontend setup failed:', error);
                        if (lease.isCurrent() && initialBoundaryValid()) nwstToast('Initial world setup failed. Warmup will retry.', 'warning');
                        return false;
                    }
                },
                complete: async lease => {
                    lease.assertCurrent();
                    if (!await completeGrounding('initial', boundary.end, lease.token, initialBoundaryValid,{expected:journal.record,completed:journal.completed(initializationReport)})) return false;
                    dlog('[NWST Initialization] Completed stages:', {...initializationReport, excluded: 'Starting Date assignment, Rumor Mill generation, Severe Weather rolls, ART, optional configuration'});
                    dlog(`[NWST Scanner] Initial grounding complete (${bootstrapMode}); cadence begins at msg ${boundary.end}.`);
                    return true;
                }
            });
        } catch(error){
            dlog('[NWST Scanner] Initialization checkpoint failed:',error);
            if(valid())nwstToast('Initial setup interrupted. Saved stages retained; retry from Settings or continue warmup.','warning');
            outcome={status:'failed'};
        } finally {
            stopWarmupReminder();
        }
        if(isExpectedChat(scope)&&initializationUncertain(scope?.metadataRef)){
            nwstToast('Initialization save result uncertain. Reopen this chat before retrying.','warning');return;
        }
        if (outcome.status === 'stale' || outcome.status === 'busy' || !valid()) {
            dlog('[NWST Scanner] Initial scan cancelled or deferred.');
            return;
        }
        if (outcome.status !== 'complete') {
            groundingComplete = false;
            scanPhase = 'warmup';
            _lastScanFailureCount = currentCount;
            _lastScanFailureReason = 'Initial grounding interrupted; resume initialization from Settings.';
            _lastScanFailureAt = Date.now();
            saveScannerState();
            emitScannerHealth();
            nwstToast('Initial setup incomplete. Confirmed stages are retained; resume initialization from Settings or continue warmup.','warning');
            dlog('[NWST Scanner] Initial grounding failed — remaining in warmup for retry.');
        }
        if (outcome.status === 'complete' && valid()) queueHiddenIntentionsCadenceCheck({
            currentCount: boundary.end, isScannerBusy: () => isScanning || isInitializationRunning()
        });
        return;
    }

    // ── PHASE 2: NORMAL CADENCE ──────────────────────────────────────────
    // Fire every N messages as configured. The counter advances ONLY when a
    // scan actually succeeds — a failed or skipped scan used to burn its
    // whole window permanently (messages in it were never looked at again).
    // On failure the counter holds and the scan retries after 3 more
    // messages, with the gap-sized window covering everything missed.
    const messagesSinceLastScan = currentCount - messageCountAtLastScan;
    if (messagesSinceLastScan >= getScanFrequency()) {
        if (_lastScanFailureCount > 0 && (currentCount - _lastScanFailureCount) < 3) {
            return; // backoff: wait for a few more messages before retrying
        }
        // Process the OLDEST unscanned slice first. The previous implementation
        // capped the prompt at 60 but read the newest 60, then jumped the saved
        // position to the current message count — permanently discarding any
        // older backlog. Advance the counter only by the raw messages covered.
        const scanWindow = Math.min(messagesSinceLastScan, 60);
        const scanStart = messageCountAtLastScan;
        const success = await runScan(scanWindow, scanStart);
        if (success === SCAN_ABORTED_CHAT_CHANGE || !ownerValid() || getChatId() !== invocationChatId) {
            dlog('[NWST Scanner] Cadence scan cancelled because the active chat changed.');
            return;
        }
        if (success) {
            _lastScanFailureCount = 0;
            messageCountAtLastScan += scanWindow;
            if (messageCountAtLastScan < currentCount) {
                dlog(`[NWST Scanner] Backlog preserved — ${currentCount - messageCountAtLastScan} message(s) remain for the next scan pass.`);
            }
            await saveScannerState(); // Persist so reload doesn't reset the countdown
            emitScannerHealth();
        } else {
            _lastScanFailureCount = currentCount;
            saveScannerState();
            if (!_lastScanFailureReason) markScanFailure('Cadence scan did not complete.', scanStart, scanStart + scanWindow);
            dlog('[NWST Scanner] Scan did not complete — counter held; will retry with the full gap.');
            emitScannerHealth();
        }
    }
}

/**
 * Flush every narrative message that has not yet reached the full continuity
 * scanner before a timeline boundary (Day Advance / similar operation).
 *
 * Day Advance must not expire yesterday's pending Events while there is still
 * unscanned prose that may show those Events starting or completing. This pass
 * reuses the ordinary scanner so Notebook, Events, Secrets, World Conditions,
 * and Communities all reach the same narrative boundary before time moves.
 *
 * @returns {Promise<{ok:boolean, processed:number, remaining:number, reason?:string}>}
 */
export async function flushPendingNarrativeBeforeTimelineBoundary() {
    if(scannerHandoffPending())return {ok:false,processed:0,remaining:0,reason:"chat-loading"};
    if (!isEnabled()) return { ok: false, processed: 0, remaining: 0, reason: 'disabled' };
    if (isPaused()) return { ok: false, processed: 0, remaining: Math.max(0, getCurrentMessageCount() - messageCountAtLastScan), reason: 'paused' };
    if (isScanning || isInitializationRunning()) return { ok: false, processed: 0, remaining: Math.max(0, getCurrentMessageCount() - messageCountAtLastScan), reason: 'busy' };

    const invocationChatId = getChatId();
    if (!invocationChatId) return { ok: false, processed: 0, remaining: 0, reason: 'no-chat' };

    // If this chat was restored/reloaded, prefer its persisted cadence state.
    if (_scannerStateChatId !== invocationChatId || !scannerOwnsActive()) {
        const stored = loadScannerState();
        if (stored && typeof stored === 'object') {
            messageCountAtLastScan = Math.max(0, Number(stored.messageCountAtLastScan) || 0);
            scanPhase = stored.scanPhase === 'warmup' ? 'warmup' : 'cadence';
            groundingComplete=stored.groundingComplete===true||(stored.groundingComplete===undefined&&stored.scanPhase==='cadence');
            messageCountAtLastSidecar=Math.max(0,Number(stored.messageCountAtLastSidecar)||0);
            warmupMessageCount=Math.max(0,Number(stored.warmupMessageCount)||0);
        }
        else {groundingComplete=false;scanPhase='warmup';messageCountAtLastScan=0;}
        _scannerStateChatId = invocationChatId;
        scannerOwnerScope=captureChatScope();
    }

    const boundaryCount = getCurrentMessageCount();
    let processed = 0;

    // Timeline movement must never reinterpret arbitrary NWST content as proof
    // that initial grounding completed. During warmup, refuse backlog catch-up
    // rather than scanning an entire preexisting chat from cursor 0 or inventing
    // a cadence boundary. Day Advance will preserve unresolved Events when this
    // returns incomplete.
    if (!groundingComplete || scanPhase === 'warmup') {
        return {
            ok: false,
            processed: 0,
            remaining: Math.max(0, boundaryCount - warmupMessageCount),
            reason: 'warmup-not-grounded'
        };
    }

    while (messageCountAtLastScan < boundaryCount) {
        const start = messageCountAtLastScan;
        const gap = boundaryCount - start;
        const windowSize = Math.min(gap, 60);
        const success = await runScan(windowSize, start);
        if (success !== true || getChatId() !== invocationChatId) {
            return {
                ok: false,
                processed,
                remaining: Math.max(0, boundaryCount - messageCountAtLastScan),
                reason: success === SCAN_ABORTED_CHAT_CHANGE ? 'chat-changed' : 'scan-failed'
            };
        }
        // runScan can intentionally request a minimum prompt window, but the
        // boundary gap itself is authoritative for cadence bookkeeping.
        const covered = Math.min(windowSize, boundaryCount - start);
        messageCountAtLastScan += covered;
        processed += covered;
        _lastScanFailureCount = 0;
        saveScannerState();
        emitScannerHealth();
    }

    return { ok: true, processed, remaining: 0 };
}

export async function runScan(windowSize = 0, startIndex = null, initializationToken = null, validateBoundary = () => true, additiveRecovery = false) {
    if (scannerHandoffPending() || (isInitializationRunning() && !ownsInitialization(initializationToken))) return false;
    const recoveryScope=captureChatScope();
    if(initializationUncertain(recoveryScope?.metadataRef)||(!initializationToken&&recoveryScope?.chatId&&pendingInitialization(getChatData(recoveryScope.chatId,INITIALIZATION_KEY)))){
        nwstToast('Initialization recovery is pending; resume it before running an ordinary scan.','warning');
        return false;
    }
    isScanning = true;
    emitScannerHealth();
    dlog('[NWST Scanner] Running scan...');
    const chatScope = captureChatScope();
    const chatId = chatScope?.chatId || null;
    const epoch=getStoryOperationEpoch(chatId);
    const runOwner=scannerOwnsActive()?scannerOwnerScope:null;
    const historyValid=()=>!scannerHandoffPending()&&(!runOwner||scannerOwnerScope===runOwner)&&isExpectedChat(chatScope)&&getStoryOperationEpoch(chatId)===epoch&&(!initializationToken||ownsInitialization(initializationToken));

    try {
        if (!chatId) { markScanFailure('No active chat detected.'); return false; }

        const profile = resolveProfile('planningLLM');
        if (!profile) {
            dlog('[NWST Scanner] No Planning LLM profile — skipping scan.');
            markScanFailure('No Planning LLM profile configured.', startIndex, Number.isInteger(startIndex) ? startIndex + windowSize : null);
            return false;
        }

        // Keep each individual prompt bounded at 60 messages. When startIndex
        // is supplied by the cadence controller, read that exact oldest backlog
        // slice instead of the newest messages so no unscanned gap is skipped.
        const effectiveWindow = Math.min(Math.max(windowSize || 0, initializationToken ? 0 : getScanFrequency()), 60);
        const recentMessages = Number.isInteger(startIndex)
            ? getMessagesFromRange(startIndex, effectiveWindow)
            : getRecentMessages(effectiveWindow);
        const initializationRawCount = initializationToken ? (()=>{const raw=SillyTavern.getContext().chat||[];let seen=0;const end=(Number.isInteger(startIndex)?startIndex:0)+recentMessages.length;for(let i=0;i<raw.length;i++)if(isNarrativeChatMessage(raw[i])&&++seen===end)return i+1;return 0;})() : null;
        const worldState = getWorldState(chatId);
        const notebook = getNotebook(chatId);
        const communities = getAllCommunities(chatId);
        const activeEvents = getTrackedEvents(chatId);
        const settingContext = getSettingContext(chatId);

        const rangeStart = Number.isInteger(startIndex) ? startIndex : Math.max(0, getCurrentMessageCount() - recentMessages.length);
        const rangeEnd = rangeStart + recentMessages.length;
        // The classification belongs to this captured window, not the model.
        // A current window that becomes backlog before the native snapshot
        // must retry as historical; a historical window cannot be promoted
        // merely because newer messages disappeared while its call was held.
        const historical = rangeEnd < getCurrentMessageCount();
        const chronologyCurrent = () => {
            const count = getCurrentMessageCount();
            return rangeEnd <= count && (rangeEnd < count) === historical;
        };
        const narrativeBaseline = JSON.stringify(readerNarrativeSources(recentMessages));
        const paused=isPaused(), enabled=isEnabled();
        const calendarContext = scannerCalendarContext(chatId);
        const intentionContext = communityIntentionContext(chatId, false);
        const intentionBaseline = JSON.stringify(intentionContext);
        const daySignature = day => JSON.stringify([buildWorldEvidenceSources([],day,settingContext),day?.dayCount]);
        const dayBaseline = daySignature(worldState.currentDay);
        const sourcesCurrent = () => scannerCalendarContext(chatId)===calendarContext
            && JSON.stringify(communityIntentionContext(chatId,false))===intentionBaseline
            && daySignature(getWorldState(chatId).currentDay)===dayBaseline
            && getSettingContext(chatId)===settingContext;
        const scanGuard=scannerRumorGuard(chatId,recentMessages,{
            historical,
            validateContext:()=> historyValid()&&(!initializationToken||validateBoundary())&&chronologyCurrent()&&isPaused()===paused&&isEnabled()===enabled&&sourcesCurrent()&&JSON.stringify(readerNarrativeSources(getMessagesFromRange(rangeStart,recentMessages.length)))===narrativeBaseline
        });
        const inputBaseline=JSON.stringify([worldState,notebook,communities,activeEvents,settingContext]);
        const validateInput=()=>scanGuard.validate()&&JSON.stringify([getWorldState(chatId),getNotebook(chatId),getAllCommunities(chatId),getTrackedEvents(chatId),getSettingContext(chatId)])===inputBaseline;
        const rumorContext=scanGuard.prompt(recentMessages.map(m=>m.mes).join('\n'));
        const rumorEvidenceInstructions=rumorContext?'For this integrity check, M1 is the first recent message, M2 the second, etc. Notebook targetPath is notebookUpdates.FIELD.INDEX (zero-based). Cite a whole direct narration, not dialogue.\n':'';
        const userPrompt = buildScannerPrompt(recentMessages, worldState, notebook, activeEvents, settingContext, calendarContext)+rumorContext+rumorEvidenceInstructions;
        const worldEvidenceSources = buildWorldEvidenceSources(recentMessages, worldState.currentDay, settingContext);
        const worldCommunityPrompt = buildWorldCommunityPrompt(worldState, communities, worldEvidenceSources, intentionContext.text)+scanGuard.prompt(recentMessages.map(m=>m.mes).join('\n'),{allowCompanion:false});
        // CL3 is opt-in and never changes the number of calls. Load only in an
        // enabled chat; failures in this optional subsystem cannot block cadence.
        let characterCadence=null;
        try{
            if(!initializationToken&&getChatData(chatId,'characterLibraryControls')?.automatic===true){
                const characterNarrativeBaseline=JSON.stringify(recentMessages);
                const {captureCharacterCadence}=await import('./characterLibraryCadence.js?v=1.4.6');
                characterCadence=await captureCharacterCadence(chatId,{
                    day:worldState.currentDay?.elapsedStoryDays,messages:recentMessages,rangeStart,
                    rangeEnd:rangeStart+recentMessages.length,currentCount:getCurrentMessageCount(),
                    warmupFloor:scanPhase==='warmup'?warmupMessageCount:0,
                    validate:()=>historyValid()&&validateInput()&&rangeStart+recentMessages.length===getCurrentMessageCount()&&
                        getWorldState(chatId).currentDay?.elapsedStoryDays===worldState.currentDay?.elapsedStoryDays&&
                        JSON.stringify(getMessagesFromRange(rangeStart,recentMessages.length))===characterNarrativeBaseline,
                    rumorGuard:scanGuard
                });
            }
        }catch{dlog('[NWST Character Library] Optional cadence preparation held.');}


        let threatCadence=null;
        try{
            if(!initializationToken&&!historical&&scanPhase!=='warmup'&&getChatData(chatId,'ambientRiskControls')?.enabled===true){
                const {captureThreatCadence}=await import('./ambientRiskCadence.js?v=1.4.6');
                threatCadence=await captureThreatCadence(chatId,{day:worldState.currentDay?.elapsedStoryDays,messages:recentMessages,rangeStart,
                    rangeEnd,currentCount:getCurrentMessageCount(),warmupFloor:0,
                    validate:()=>historyValid()&&validateInput()&&rangeEnd===getCurrentMessageCount(),rumorGuard:scanGuard});
            }
        }catch{dlog('[NWST ART] Optional resolution preparation held.');}

        dlog('[NWST Scanner] Calling Planning LLM for detailed continuity...');
        const response = await awaitForChat(generateWithProfile(profile, [
            { role: 'system', content: SCANNER_SYSTEM_PROMPT },
            { role: 'user', content: userPrompt }
        ], { maxTokens: LLM_TOKEN_BUDGETS.HEAVY, validateBeforeSend:validateInput }), chatScope);
        if(!validateInput())throw new Error('Scanner input changed; retry the window.');
        if (!response) {
            dlog('[NWST Scanner] Empty detailed-continuity response.');
            markScanFailure('Planning LLM returned an empty detailed-continuity response.', Number.isInteger(startIndex) ? startIndex : null, Number.isInteger(startIndex) ? startIndex + effectiveWindow : null);
            return false;
        }

        dlog('[NWST Scanner] Calling Planning LLM for World/Community maintenance...');
        const worldCommunityResponse = await awaitForChat(generateWithProfile(profile, [
            { role: 'system', content: WORLD_COMMUNITY_SYSTEM_PROMPT+(characterCadence?'\nIf the optional Character Library contract is present, add its characterProposals array to the same JSON object. Preserve all original keys.':'' )+(threatCadence?'\nIf the optional ART contract is present, add threatResolutions to the same JSON object. Preserve all original keys.':'') },
            { role: 'user', content: worldCommunityPrompt+(characterCadence?.prompt??'')+(threatCadence?.prompt??'') }
        ], { maxTokens: LLM_TOKEN_BUDGETS.HEAVY+(characterCadence?2048:0)+(threatCadence?768:0), validateBeforeSend:validateInput }), chatScope);
        if(!validateInput())throw new Error('Scanner input changed; retry the window.');
        if (!worldCommunityResponse) {
            dlog('[NWST Scanner] Empty World/Community response.');
            markScanFailure('Planning LLM returned an empty World/Community response.', Number.isInteger(startIndex) ? startIndex : null, Number.isInteger(startIndex) ? startIndex + effectiveWindow : null);
            return false;
        }

        // Parse BOTH calls before applying either one. This parse-gates the
        // cadence window: a malformed second response cannot leave the detailed
        // ledger half-applied merely because its companion response was invalid.
        // The later cross-domain storage writes are serialized/guarded, but are
        // not claimed to be one global metadata transaction.
        const parsedScan = parseJsonObjectResponse(response, 'detailed continuity');
        const parsedWorldCommunity = parseJsonObjectResponse(worldCommunityResponse, 'World/Community');
        if (parsedScan === null || parsedWorldCommunity === null) {
            markScanFailure('Malformed JSON in cadence scan response.', Number.isInteger(startIndex) ? startIndex : null, Number.isInteger(startIndex) ? startIndex + effectiveWindow : null);
            return false;
        }

        if(threatCadence){
            const outcome=await threatCadence.apply(parsedWorldCommunity.threatResolutions);
            dlog('[NWST ART] Cadence resolved '+outcome+' threat(s).');
            assertExpectedChat(chatScope);
        }
        if(characterCadence){
            // Commit against the exact pre-scan source baseline, before our
            // own detail/world writes change it. This is an independent native
            // transaction, not a global multi-domain commit.
            const outcome=await characterCadence.apply(parsedWorldCommunity.characterProposals);
            dlog('[NWST Character Library] Cadence accepted '+outcome.accepted+', held '+outcome.held+'.');
            assertExpectedChat(chatScope);
        }
        if(additiveRecovery&&initializationToken){
            for(const k of ['notebookRetirements','resolvedThreads','eventUpdates','persistentResolutions','revealedSecrets'])delete parsedScan[k];
            for(const k of ['offscreenPressure','characterWhereabouts','currentToneAtmosphere'])if(parsedScan.notebookUpdates)delete parsedScan.notebookUpdates[k];
            for(const k of Object.keys(parsedWorldCommunity.conditionUpdates||{}))
                if(String(worldState.conditions?.[k]?.content||'').trim())delete parsedWorldCommunity.conditionUpdates[k];
            if(Array.isArray(parsedWorldCommunity.communityUpdates))
                parsedWorldCommunity.communityUpdates=parsedWorldCommunity.communityUpdates.filter(c=>!communities.some(old=>String(old.name).toLowerCase()===String(c.name).toLowerCase()));
        }
        const acceptedScan={detectedNPCEvents:[]}, acceptedWorld={conditionUpdates:{},communityUpdates:[]};
        const detailedUpdates = await awaitForChat(applyScanResults(chatId, parsedScan, recentMessages, chatScope, scanGuard, acceptedScan, {notebook,activeEvents,historyValid,initializationToken,historical,additiveRecovery}), chatScope);
        scanGuard.assert();
        if(JSON.stringify([getWorldState(chatId),getAllCommunities(chatId)])!==JSON.stringify([worldState,communities]))throw new Error('World/Community input changed; retry the window.');
        const worldCommunityUpdates = await awaitForChat(applyWorldCommunityResults(chatId, parsedWorldCommunity, worldEvidenceSources, recentMessages, communities, chatScope, scanGuard, acceptedWorld, historical, parsedScan.newSecrets,additiveRecovery&&!!initializationToken), chatScope);
        scanGuard.assert();
        await awaitForChat(markHiddenIntentionsFromScan(chatId, recentMessages, acceptedScan, acceptedWorld), chatScope);
        const hadUpdates = detailedUpdates || worldCommunityUpdates;

        if (hadUpdates) {
            nwstToast('World state updated.', 'info');
            if (typeof window?.nwstRefreshTabs === 'function') {
                window.nwstRefreshTabs('home', 'world', 'notebook', 'events');
            }
        }

        // Run narrative consistency check (secrets monitoring)
        if(!additiveRecovery) await awaitForChat(runConsistencyCheck({ expectedChatId: chatId, ...(initializationToken ? {messages:recentMessages,messageCount:initializationRawCount,validateContext:()=>historyValid()&&validateBoundary()} : {}) }), chatScope);

        // ── Auto-reconcile cadence (Tier 3) ────────────────────────────────
        // Runs the notebook tidy pass every N scans, if enabled (0 = off, manual
        // only). Counted in chatMetadata so it survives reloads.
        try {
            const reconcileCadence = getReconcileCadence();
            if (!initializationToken && reconcileCadence > 0 && isExpectedChat(chatScope)) {
                {
                    const count = (getChatData(chatId, 'scansSinceReconcile') || 0) + 1;
                    if (count >= reconcileCadence) {
                        await awaitForChat(setChatData(chatId, 'scansSinceReconcile', 0), chatScope);
                        await awaitForChat(runNotebookReconcile(chatId), chatScope);
                        if (typeof window?.nwstRefreshTabs === 'function') {
                            window.nwstRefreshTabs('notebook');
                        }
                    } else {
                        await awaitForChat(setChatData(chatId, 'scansSinceReconcile', count), chatScope);
                    }
                }
            }
        } catch (e) {
            console.error('[NWST Scanner] Auto-reconcile failed:', e);
        }

        if (!isExpectedChat(chatScope)) return SCAN_ABORTED_CHAT_CHANGE;
        scanGuard.assert();
        dlog('[NWST Scanner] Scan complete.');
        markScanSuccess(rangeStart, rangeStart + recentMessages.length);
        return true;

    } catch (err) {
        if (chatId && (!isExpectedChat(chatScope) || scannerHandoffPending() || (runOwner&&scannerOwnerScope!==runOwner) || (initializationToken&&!historyValid()) || err?.code === 'NWST_SCANNER_CHAT_CHANGED' || err?.code === 'NWST_CHAT_CHANGED')) {
            dlog('[NWST Scanner] Scan aborted after chat change; stale error/state ignored.');
            return SCAN_ABORTED_CHAT_CHANGE;
        }
        console.error('[NWST Scanner] Scan failed:', err);
        markScanFailure(err?.message || 'Unexpected cadence scan error.', Number.isInteger(startIndex) ? startIndex : null, Number.isInteger(startIndex) ? startIndex + (windowSize || 0) : null);
        return false;
    } finally {
        // If detailed Notebook application threw after one or more destructive
        // mutations, preserve the accumulated Undo record even though the
        // cadence window itself remains uncommitted and will be retried. A
        // normal successful apply already commits and leaves this as a no-op.
        if (historyValid()) {
            try { await commitMutationBatch(historyValid); } catch (e) {
                console.warn('[NWST Scanner] Could not finalize partial Notebook mutation history:', e);
            }
        } else {
            discardMutationBatch();
        }
        isScanning = false;
        emitScannerHealth();
        // The message-level cadence check may have deferred itself while the
        // main scanner was busy. Re-check after the transactional scan closes
        // so newly dirtied actors can reconcile without waiting for another
        // RP message solely to wake the Hidden Intentions sidecar.
        if(!initializationToken&&historyValid())queueHiddenIntentionsCadenceCheck({
            currentCount: getCurrentMessageCount(),
            isScannerBusy: () => isScanning
        });
        if(pendingHandoffDrain===scannerOwnerScope&&scannerOwnsActive()){pendingHandoffDrain=null;Promise.resolve().then(()=>checkAndScan());}
    }
}

// ── Context gathering ─────────────────────────────────────────────────────

function getCurrentMessageCount() {
    try {
        return (SillyTavern.getContext().chat || []).filter(isNarrativeChatMessage).length;
    } catch (e) { return 0; }
}

function getRecentMessages(count) {
    try {
        const ctx = SillyTavern.getContext();
        const chat = (ctx.chat || []).filter(isNarrativeChatMessage);
        const start = Math.max(0, chat.length - count);
        return chat.slice(start);
    } catch (e) { return []; }
}

function getMessagesFromRange(startIndex, count) {
    try {
        const ctx = SillyTavern.getContext();
        const chat = (ctx.chat || []).filter(isNarrativeChatMessage);
        const start = Math.max(0, startIndex || 0);
        return chat.slice(start, start + count);
    } catch (e) { return []; }
}


// No new reader: the guard receives only the existing scan window and
// historical potential reservations for this setting.
function scannerRumorGuard(chatId,messages,options={}) {
    return captureRumorReader(chatId,{sources:readerNarrativeSources(messages),allowCompanion:true,...options});
}
const rumorFields = recordText;
function allowRumorWrite(guard,text,kind='fact',before='',target='',companion=[]) {
    const result=guard.inspect({text,kind,before,target,companion});
    if(!result.ok)guard.held=(guard.held||0)+1;
    return result.ok;
}
function reportRumorHolds(guard) {
    if(guard.held)nwstToast('Rumor integrity: held '+guard.held+' related update(s) without independent evidence. Review the existing records before editing.','warning');
}
function scannerCalendarContext(chatId) {
    const calConfig = getCalendarConfig(chatId);
    let prompt = '';
    if (calConfig.enabled) {
        const monthList = calConfig.monthNames.map((name, i) =>
            `${name} (${calConfig.monthDays[i]} days)`
        ).join(', ');
        const dayList = calConfig.weekDays.join(', ');
        prompt += `=== CALENDAR SYSTEM ===\n`;
        prompt += `  Months (${calConfig.months} total): ${monthList}\n`;
        prompt += `  Days of the week (${calConfig.weekDays.length} total): ${dayList}\n`;
        if (Array.isArray(calConfig.specialDays) && calConfig.specialDays.length > 0) {
            prompt += `  Known recurring Special Days:\n`;
            for (const sd of calConfig.specialDays) {
                if (!sd?.name || !Number.isInteger(sd.month) || !Number.isInteger(sd.day)) continue;
                const monthName = calConfig.monthNames[sd.month - 1] || `Month ${sd.month}`;
                prompt += `    - ${sd.name}: ${monthName} ${sd.day}\n`;
            }
        }
        prompt += `  Use these month/day names and Special Day dates when generating scheduledDate values. If an event is tied to a known birthday, holiday, anniversary, or other listed Special Day, attach that concrete date; the calendar will place it into the correct visible horizon or future queue.\n\n`;
    }

    return prompt;
}

function buildScannerPrompt(recentMessages, worldState, notebook, activeEvents, settingContext, calendarContext = scannerCalendarContext(getChatId())) {
    let prompt = '';

    if (settingContext) {
        prompt += `=== SETTING / WORLD FRAME ===\n${settingContext}\n\n`;
    }

    // Recent messages — the primary input
    prompt += `=== RECENT CHAT MESSAGES ===\n`;
    for (const msg of recentMessages) {
        const sender = msg.is_user ? 'USER/PC' : 'NARRATION';
        prompt += `[${sender}]: ${msg.mes}\n`;
    }
    prompt += '\n';

    // Current world state anchor
    prompt += `=== CURRENT WORLD STATE ===\n`;
    prompt += `Date: ${worldState.currentDay?.dateDisplay || '(not set)'}\n`;
    prompt += `Season: ${worldState.currentDay?.season || '(not set)'}\n`;
    prompt += `Weather: ${worldState.currentDay?.weatherToday || '(not set)'}\n`;
    prompt += `Calendar day-of-year: ${typeof worldState.currentDay?.dayCount === 'number' ? `Day ${worldState.currentDay.dayCount}` : '(not set)'}\n\n`;

    // ── CALENDAR SYSTEM (date format reference) ─────────────────
    prompt += calendarContext;

    // Existing notebook
    prompt += `=== CURRENT NOTEBOOK ===\n`;
    prompt += formatNotebookForPrompt(notebook);
    prompt += '\n';

    // Existing secrets (for knowledge-aware tracking)
    const allSecrets = notebook.secrets || [];
    if (allSecrets.length > 0) {
        prompt += `=== EXISTING SECRETS & HIDDEN KNOWLEDGE ===\n`;
        for (const secret of allSecrets) {
            prompt += `- "${secret.title}" (${secret.type})\n`;
            prompt += `  Known by: ${secret.whoKnows?.join(', ') || '(none)'}\n`;
            prompt += `  NOT known by: ${secret.whoDoesNotKnow?.join(', ') || '(none)'}\n`;
            if (secret.secret) prompt += `  Details: ${secret.secret}\n`;
            if (secret.revealConditions) prompt += `  Reveal conditions: ${secret.revealConditions}\n`;
            prompt += '\n';
        }
    }

    // Tracked events (including hidden Future Scheduled entries) — listed with stable E# labels so the scan can report
    // event maintenance (resolved / missed / tier corrections) in eventUpdates.
    // The applier rebuilds the same list in the same order to map E# → event.
    if (activeEvents.length > 0) {
        prompt += `=== TRACKED EVENTS (future-scheduled entries may be hidden from the player until they enter range) ===\n`;
        activeEvents.forEach((ev, i) => {
            const dateStr = ev.scheduledDate ? ` [${ev.scheduledDate}]` : '';
            prompt += `E${i + 1}: [${ev.tier}]${dateStr} (${ev.status}) ${ev.title}\n`;
        });
        prompt += '\n';
    }

    prompt += `Review the recent messages and produce your JSON update response. Keep the Notebook self-maintaining: add current information and retire labeled bullets that the new prose has made stale, resolved, contradicted, or superseded.`;

    return prompt;
}

// This is an existing community reader, not a Rumor Mill source. Bind the
// exact bounded projection that the model sees, not unrelated HI runtime state.
function communityIntentionContext(chatId, historical) {
    const enabled = Boolean(getHiddenIntentionsConfig().enabled);
    const active = enabled
        ? getHiddenIntentions(chatId).filter(item => !['parked', 'resolved', 'abandoned', 'stale', 'pending_review'].includes(item.status) && item.type !== 'emerging_interest').slice(0, historical ? 16 : 12)
        : [];
    let text = '';
    if (active.length) {
        text += `=== PRIVATE ACTOR PRESSURES — HIDDEN INTENTIONS (NOT ACCOMPLISHED FACTS) ===\n`;
        text += historical
            ? `These records may explain possible faction pressure, internal disagreement, or future movement. Do not present an intention as a completed action or durable community change unless the chat messages independently show that consequence.\n`
            : `Use these only to understand possible collective pressure or emerging fractures. Never claim a private plan succeeded, became public, or changed a community unless the labeled world evidence or recent narrative independently supports that outcome.\n`;
        for (const item of active) {
            text += `- ${item.actor} [${item.type}/${item.domain}]: ${item.objective || item.nextAction || '(unspecified objective)'}`;
            if (historical && item.strategy) text += ` | Strategy: ${item.strategy}`;
            if (item.nextAction) text += historical ? ` | Next action: ${item.nextAction}` : ` | Next pressure: ${item.nextAction}`;
            text += ` | status=${item.status} | confidence=${item.confidence}\n`;
        }
        text += '\n';
    }
    return { enabled, text };
}

function buildWorldCommunityPrompt(worldState, communities, evidenceSources, intentionContext = communityIntentionContext(getChatId(), false).text) {
    let prompt = '';

    prompt += `=== LABELED WORLD EVIDENCE SOURCES ===\n`;
    prompt += `For GROUNDED conditions, cite only 1-4 of these source IDs in evidenceRefs. Do not quote them. Current saved conditions below are NOT valid evidence sources.\n\n`;
    prompt += `${formatWorldEvidenceSources(evidenceSources)}\n`;


    const conditions = worldState.conditions || {};
    prompt += `=== CURRENT WORLD CONDITIONS — PERSISTENT STATE, NOT STYLE EXAMPLES ===\n`;
    for (const [key, cond] of Object.entries(conditions)) {
        if (!cond?.enabled) continue;
        prompt += `[${key.toUpperCase()}]: ${cond.content || '(empty)'}\n`;
    }
    prompt += `These saved conditions may already be overly scene-focused. Preserve their valid WORLD-LEVEL facts, but do not imitate scene-level granularity.\n\n`;

    prompt += intentionContext;

    prompt += `=== CURRENT COMMUNITIES — DURABLE GROUP STATE ===\n`;
    if (communities.length === 0) {
        prompt += `(none tracked yet)\n\n`;
    } else {
        for (const com of communities) {
            prompt += `--- ${com.name} ---\n`;
            prompt += `Members: ${com.members || '(unknown)'}\n`;
            prompt += `Summary: ${com.summary || '(empty)'}\n\n`;
        }
    }

    prompt += `Determine whether the WIDER WORLD or any COMMUNITY'S DURABLE COLLECTIVE STATE actually changed. For World Conditions, PRESERVE is the default. Use GROUNDED only for a NEW qualifying macro transition with a valid transitionType and cited source IDs. Use AMBIENT only to fill an empty condition or repair clearly scene-contaminated state; otherwise return update:false. A static fact, continuing operation, ordinary case, or routine institutional process is NOT a Grounded cadence update. Most fields should remain unchanged. Return the required JSON only.`;
    return prompt;
}

const NOTEBOOK_LEDGER_FIELDS = [
    ['core', 'unresolvedDetail', 'UD', 'Unresolved Details'],
    ['core', 'promiseThreatDeadline', 'PT', 'Promises/Threats/Deadlines'],
    ['core', 'offscreenPressure', 'OP', 'Offscreen Pressure'],
    ['core', 'doNotForget', 'DNF', 'Do Not Forget'],
    ['mystery', 'establishedFacts', 'EF', 'Established Facts'],
    ['mystery', 'plantedDetails', 'PD', 'Planted Details'],
    ['mystery', 'characterWhereabouts', 'CW', 'Character Whereabouts'],
    ['mystery', 'inconsistenciesFlagged', 'IF', 'Inconsistencies Flagged'],
    ['mystery', 'currentToneAtmosphere', 'TA', 'Current Tone/Atmosphere']
];

function getNotebookLedger(notebook) {
    const ledger = [];
    for (const [section, field, prefix, label] of NOTEBOOK_LEDGER_FIELDS) {
        const bullets = notebook?.[section]?.[field] || [];
        if (!Array.isArray(bullets)) continue;
        bullets.forEach((text, index) => {
            ledger.push({ id: `${prefix}${index + 1}`, section, field, label, text });
        });
    }
    return ledger;
}

function formatNotebookForPrompt(notebook) {
    const ledger = getNotebookLedger(notebook);
    if (ledger.length === 0) return '(notebook is empty)\n';

    let text = '';
    for (const [, , prefix, label] of NOTEBOOK_LEDGER_FIELDS) {
        const rows = ledger.filter(entry => entry.id.startsWith(prefix));
        if (rows.length === 0) continue;
        text += `${label}:\n`;
        for (const entry of rows) text += `  ${entry.id}: ${entry.text}\n`;
    }
    text += '\nUse these labels in notebookRetirements when recent prose makes an existing bullet stale, superseded, contradicted, resolved, paid off, expired, or no longer current.\n';
    return text;
}

// ── Apply scan results ────────────────────────────────────────────────────

/**
 * Parse a JSON object returned by one of the cadence Planning calls.
 * Parsing happens before either call is applied so one malformed response
 * cannot leave the cadence window half-processed.
 */
function parseJsonObjectResponse(response, label = 'scan') {
    if (!response || typeof response !== 'string') return null;
    let jsonStr = response.trim();
    const fenceMatch = jsonStr.match(/```(?:json)?\s*([\s\S]*?)```/);
    if (fenceMatch) jsonStr = fenceMatch[1].trim();
    const objMatch = jsonStr.match(/\{[\s\S]*\}/);
    if (objMatch) jsonStr = objMatch[0];
    try {
        return JSON.parse(jsonStr);
    } catch (e) {
        console.warn(`[NWST Scanner] Could not parse ${label} response as JSON.`);
        dlog(`[NWST Scanner] Raw ${label} response:`, response.substring(0, 800));
        return null;
    }
}

function namedBulletPrefix(text) {
    const idx = String(text || '').indexOf(':');
    return idx > 0 ? String(text).slice(0, idx).trim() : '';
}

function sameNamedEntity(chatId, a, b) {
    const aName = namedBulletPrefix(a);
    const bName = namedBulletPrefix(b);
    if (!aName || !bName) return false;
    const registry = buildAliasRegistry(chatId);
    const ar = registry.resolve(aName);
    const br = registry.resolve(bName);
    if (ar && br) return ar === br;
    const ac = toCanonicalId(aName);
    const bc = toCanonicalId(bName);
    return !!ac && ac === bc;
}

function uniqueShortFullMatch(current, existing, incoming) {
    const a = toCanonicalId(namedBulletPrefix(existing));
    const b = toCanonicalId(namedBulletPrefix(incoming));
    if (!a || !b || a === b) return false;
    const aTokens = a.split(' ').filter(Boolean);
    const bTokens = b.split(' ').filter(Boolean);
    let short = null;
    let full = null;
    if (aTokens.length === 1 && aTokens[0].length >= 3 && bTokens.includes(aTokens[0])) { short = aTokens[0]; full = b; }
    if (bTokens.length === 1 && bTokens[0].length >= 3 && aTokens.includes(bTokens[0])) { short = bTokens[0]; full = a; }
    if (!short || !full) return false;
    const candidates = current.filter(item => {
        const c = toCanonicalId(namedBulletPrefix(item));
        return c && c.split(' ').includes(short);
    });
    return candidates.length === 1;
}

async function upsertAliasAwareCoreBullet(chatId, field, bullet, chatScope, rumorGuard) {
    const current = getCoreField(chatId, field) || [];
    const removed = current.filter(existing => sameNamedEntity(chatId, existing, bullet) || uniqueShortFullMatch(current, existing, bullet));
    if(rumorGuard?.active&&removed.some(old=>!allowRumorWrite(rumorGuard,old,'destructive')))return {removed:[],added:[]};
    const kept = current.filter(existing => !removed.includes(existing));
    if (!kept.includes(bullet)) kept.push(bullet);
    if (removed.length === 0 && current.includes(bullet)) return { removed: [], added: [] };
    await awaitForChat(replaceCoreFieldQuiet(chatId, field, kept, rumorGuard.validate), chatScope);
    return { removed, added: current.includes(bullet) ? [] : [bullet] };
}

async function upsertAliasAwareMysteryBullet(chatId, field, bullet, chatScope, rumorGuard) {
    const current = getMysteryField(chatId, field) || [];
    const removed = current.filter(existing => sameNamedEntity(chatId, existing, bullet) || uniqueShortFullMatch(current, existing, bullet));
    if(rumorGuard?.active&&removed.some(old=>!allowRumorWrite(rumorGuard,old,'destructive')))return {removed:[],added:[]};
    // An identical lone row needs neither replacement nor a reorder/save.
    if (current.includes(bullet) && removed.every(old => old === bullet) && current.filter(old => old === bullet).length === 1) return {removed:[],added:[]};
    const kept = current.filter(existing => !removed.includes(existing));
    if (!kept.includes(bullet)) kept.push(bullet);
    return await awaitForChat(replaceMysteryFieldDiff(chatId, field, kept, rumorGuard.validate), chatScope);
}

/** Apply the detailed continuity result after both cadence calls parsed. */
async function applyScanResults(chatId, result, recentMessages = [], chatScope = captureChatScope(), rumorGuard = scannerRumorGuard(chatId,recentMessages), accepted = {detectedNPCEvents:[]}, input = {notebook:getNotebook(chatId),activeEvents:getTrackedEvents(chatId)}) {
    assertExpectedChat(chatScope);
    if (!result || result.noChanges === true) {
        dlog('[NWST Scanner] Detailed continuity call indicated no changes needed.');
        return false;
    }

    rumorGuard.assert();
    const companion=result.rumorEvidence;
    const publicAllow=text=>makePublicContinuityAdmission(getNotebook(chatId),recentMessages,result.newSecrets)(text);
    let hadUpdates = false;
    beginMutationBatch('Scan update');  // collect destructive ops for undo/redo

    // ── Retire stale/superseded Notebook state before adding replacements ──
    // Labels refer to the exact Notebook snapshot supplied to the LLM.
    const retirementIds = Array.isArray(result.notebookRetirements)
        ? new Set(result.notebookRetirements.map(id => String(id || '').trim().toUpperCase()).filter(Boolean))
        : new Set();
    if (retirementIds.size > 0) {
        const before = input.notebook;
        const ledger = getNotebookLedger(before);
        const selected = ledger.filter(entry => retirementIds.has(entry.id.toUpperCase())&&allowRumorWrite(rumorGuard,entry.text,'destructive'));
        const grouped = new Map();
        for (const entry of selected) {
            const key = `${entry.section}:${entry.field}`;
            if (!grouped.has(key)) grouped.set(key, { section: entry.section, field: entry.field, entries: [] });
            grouped.get(key).entries.push(entry);
        }
        for (const { section, field, entries } of grouped.values()) {
            const removedTexts = entries.map(entry => entry.text);
            if (section === 'core') {
                const current = getCoreField(chatId, field) || [];
                const kept = current.filter(text => !removedTexts.includes(text));
                if (kept.length !== current.length) {
                    await awaitForChat(replaceCoreFieldQuiet(chatId, field, kept, rumorGuard.validate), chatScope);
                    recordMutation('core', field, removedTexts, []);
                    hadUpdates = true;
                }
            } else {
                const current = getMysteryField(chatId, field) || [];
                const kept = current.filter(text => !removedTexts.includes(text));
                if (kept.length !== current.length) {
                    const diff = await awaitForChat(replaceMysteryFieldDiff(chatId, field, kept, rumorGuard.validate), chatScope);
                    if (diff && diff.removed.length) recordMutation('mystery', field, diff.removed, diff.added);
                    hadUpdates = true;
                }
            }
        }
    }

    // ── Apply notebook updates ────────────────────────────────────────────
    const nbUpdates = result.notebookUpdates || {};
    const coreFields = ['unresolvedDetail', 'promiseThreatDeadline', 'offscreenPressure', 'doNotForget'];
    const mysteryFields = ['establishedFacts', 'plantedDetails', 'characterWhereabouts', 'inconsistenciesFlagged', 'currentToneAtmosphere'];

    for (const field of coreFields) {
        const bullets = nbUpdates[field];
        if (Array.isArray(bullets) && bullets.length > 0) {
            for (const [index,bullet] of bullets.entries()) {
                if (bullet && typeof bullet === 'string' && bullet.trim()) {
                    const kind=['offscreenPressure','currentToneAtmosphere'].includes(field)?'social':'fact';
                    if(!publicAllow(bullet)||!allowRumorWrite(rumorGuard,bullet,kind,'','notebookUpdates.'+field+'.'+index,companion))continue;
                    if (field === 'offscreenPressure') {
                        // Source-keyed and alias-aware: "Alden" and "Alden Vale"
                        // cannot accumulate two concurrent pressure entries.
                        const diff = await upsertAliasAwareCoreBullet(chatId, field, bullet.trim(), chatScope,rumorGuard);
                        if (diff && (diff.removed.length || diff.added.length)) recordMutation('core', field, diff.removed, diff.added);
                    } else {
                        const trimmed = bullet.trim();
                        const current = getCoreField(chatId, field) || [];
                        if (current.includes(trimmed)) continue; // retry-safe after a partial cadence failure
                        await awaitForChat(addCoreBullet(chatId, field, trimmed, rumorGuard.validate), chatScope);
                    }
                    hadUpdates = true;
                }
            }
        }
    }

    for (const field of mysteryFields) {
        const bullets = nbUpdates[field];
        if (Array.isArray(bullets) && bullets.length > 0) {
            for (const [index,bullet] of bullets.entries()) {
                if (bullet && typeof bullet === 'string' && bullet.trim()) {
                    const kind=['offscreenPressure','currentToneAtmosphere'].includes(field)?'social':'fact';
                    if(!publicAllow(bullet)||!allowRumorWrite(rumorGuard,bullet,kind,'','notebookUpdates.'+field+'.'+index,companion))continue;
                    if (field === 'characterWhereabouts') {
                        // A character has ONE latest-known location. Resolve aliases and
                        // short/full-name variants before replacing the old entry. Guard
                        // only the actual removal set inside the alias-aware upsert.
                        const diff = await upsertAliasAwareMysteryBullet(chatId, field, bullet.trim(), chatScope,rumorGuard);
                        if (!diff || (!diff.removed.length && !diff.added.length)) continue;
                        recordMutation('mystery', field, diff.removed, diff.added);
                    } else if (field === 'currentToneAtmosphere') {
                        if(rumorGuard.active&&(getMysteryField(chatId,field)||[]).some(old=>!allowRumorWrite(rumorGuard,old,'destructive')))continue;
                        // There is ONE current tone — replace, don't accumulate a
                        // history of every tone the story has ever had.
                        const diff = await awaitForChat(replaceMysteryFieldDiff(chatId, field, [bullet.trim()], rumorGuard.validate), chatScope);
                        if (diff && (diff.removed.length || diff.added.length)) recordMutation('mystery', field, diff.removed, diff.added);
                    } else {
                        const trimmed = bullet.trim();
                        const current = getMysteryField(chatId, field) || [];
                        if (current.includes(trimmed)) continue; // retry-safe after a partial cadence failure
                        await awaitForChat(addMysteryBullet(chatId, field, trimmed, rumorGuard.validate), chatScope);
                    }
                    hadUpdates = true;
                }
            }
        }
    }

    // ── Remove resolved threads (Tier 2) ──────────────────────────────────
    const resolvedThreads = result.resolvedThreads || [];
    if (Array.isArray(resolvedThreads) && resolvedThreads.length > 0) {
        for (const threadField of ['unresolvedDetail', 'promiseThreatDeadline']) {
            const current = getCoreField(chatId, threadField) || [];
            if (current.length === 0) continue;
            // Match resolved bullets (case-insensitive, trimmed) against current
            const resolvedLower = resolvedThreads.map(t => (t || '').toLowerCase().trim());
            const removed = current.filter(b => resolvedLower.includes((b || '').toLowerCase().trim())&&allowRumorWrite(rumorGuard,b,'destructive'));
            if (removed.length > 0) {
                const kept = current.filter(b => !removed.includes(b));
                await awaitForChat(replaceCoreFieldQuiet(chatId, threadField, kept, rumorGuard.validate), chatScope);
                recordMutation('core', threadField, removed, []);
                hadUpdates = true;
                dlog(`[NWST Scanner] Removed ${removed.length} resolved thread(s) from ${threadField}`);
            }
        }
    }

    // ── Apply event maintenance (resolved / missed / tier corrections) ────
    // E# labels map to the same getTrackedEvents() ordering used when the
    // prompt was built; nothing between build and apply mutates the events
    // array, so the mapping is stable. Flagged events awaiting a player
    // decision are never touched.
    const evUpdates = result.eventUpdates || null;
    if (evUpdates && typeof evUpdates === 'object') {
        try {
            const { updateEvent: updateEvt, setEventStatus: setEvtStatus } = await awaitForChat(import('../data/events.js?v=1.4.6'), chatScope);
            // Identical call to the prompt builder's — same list, same order.
            const activeList = input.activeEvents;
            if(JSON.stringify(getTrackedEvents(chatId))!==JSON.stringify(activeList))throw new Error('Event input changed; retry the window.');
            const byRef = new Map();
            activeList.forEach((ev, i) => byRef.set(`e${i + 1}`, ev));
            const refToEvent = (ref) => {
                const original=byRef.get(String(ref).trim().toLowerCase());
                if(!original)return null;
                const current=getAllEvents(chatId).find(ev=>ev.id===original.id);
                // Status/tier can be changed by preceding accepted operations,
                // but a new title, condition or participant set needs fresh evidence.
                const structural=ev=>JSON.stringify([ev?.title,ev?.description,ev?.resolutionCondition,ev?.participants,ev?.validityFlag,ev?.promotionFlag,ev?.timingFlag]);
                if(!current||structural(current)!==structural(original))throw new Error('Tracked event changed; retry the window.');
                return current;
            };
            const eventValidity=ev=>{
                const baseline=JSON.stringify(ev);
                return ()=>rumorGuard.validate()&&JSON.stringify(getAllEvents(chatId).find(item=>item.id===ev.id))===baseline;
            };

            // Persistent resolution is evidence-gated and player-approved. The
            // ordinary automatic resolved/missed arrays are never allowed to
            // conclude Persistent state.
            for (const proposal of (Array.isArray(result.persistentResolutions) ? result.persistentResolutions : [])) {
                const ev = refToEvent(proposal?.eventRef);
                const evidence = String(proposal?.evidence || '').trim();
                if (!ev || ev.tier !== 'persistent' || ev.persistentResolutionFlag) continue;
                if(!allowRumorWrite(rumorGuard,rumorFields(ev)+' '+evidence,'status'))continue;
                if (!ev.resolutionCondition || !hasExplicitNarrativeEvidence(evidence, recentMessages)) {
                    dlog(`[NWST Scanner] Rejected weak/unverifiable Persistent resolution for "${ev?.title || '(unknown)'}".`);
                    continue;
                }
                await awaitForChat(updateEvt(chatId, ev.id, {
                    persistentResolutionFlag: {
                        evidence: evidence.slice(0, 500),
                        condition: String(ev.resolutionCondition).slice(0, 600),
                        ts: Date.now()
                    }
                }, eventValidity(ev)), chatScope);
                dlog(`[NWST Scanner] Persistent resolution evidence queued for review: "${ev.title}"`);
                hadUpdates = true;
            }

            // Undetermined is protected: neither a valid source nor target
            // for automated tier changes (status changes remain allowed).
            const VALID_TIERS = ['immediate', 'week', 'month'];

            for (const ref of (Array.isArray(evUpdates.inProgress) ? evUpdates.inProgress : [])) {
                const ev = refToEvent(ref);
                if (!ev || ev.tier === 'persistent' || ev.validityFlag || ev.promotionFlag || ev.timingFlag) continue;
                if(!allowRumorWrite(rumorGuard,rumorFields(ev),'status'))continue;
                if (ev.status === 'resolved' || ev.status === 'missed') continue;
                await awaitForChat(setEvtStatus(chatId, ev.id, 'inprogress', eventValidity(ev)), chatScope);
                dlog(`[NWST Scanner] Event advanced to in-progress by scan: "${ev.title}"`);
                hadUpdates = true;
            }
            for (const ref of (Array.isArray(evUpdates.resolved) ? evUpdates.resolved : [])) {
                const ev = refToEvent(ref);
                if (!ev || ev.tier === 'persistent' || ev.validityFlag || ev.promotionFlag || ev.timingFlag) continue;
                if(!allowRumorWrite(rumorGuard,rumorFields(ev),'status'))continue;
                await awaitForChat(setEvtStatus(chatId, ev.id, 'resolved', eventValidity(ev)), chatScope);
                dlog(`[NWST Scanner] Event resolved by scan: "${ev.title}"`);
                hadUpdates = true;
            }
            for (const ref of (Array.isArray(evUpdates.missed) ? evUpdates.missed : [])) {
                const ev = refToEvent(ref);
                if (!ev || ev.tier === 'persistent' || ev.validityFlag || ev.promotionFlag || ev.timingFlag) continue;
                if(!allowRumorWrite(rumorGuard,rumorFields(ev),'status'))continue;
                await awaitForChat(setEvtStatus(chatId, ev.id, 'missed', eventValidity(ev)), chatScope);
                dlog(`[NWST Scanner] Event marked missed by scan: "${ev.title}"`);
                hadUpdates = true;
            }
            const tierChanges = (evUpdates.tierChanges && typeof evUpdates.tierChanges === 'object') ? evUpdates.tierChanges : {};
            for (const [ref, tier] of Object.entries(tierChanges)) {
                const ev = refToEvent(ref);
                if (!ev || ev.validityFlag || ev.promotionFlag || ev.timingFlag) continue;
                if(!allowRumorWrite(rumorGuard,rumorFields(ev),'status'))continue;
                if (ev.tier === 'undetermined' || ev.tier === 'persistent') continue;
                if (ev.scheduledDate || typeof ev.scheduledElapsedStart === 'number') continue;
                if (!VALID_TIERS.includes(tier) || ev.tier === tier) continue;
                await awaitForChat(updateEvt(chatId, ev.id, { tier }, eventValidity(ev)), chatScope);
                dlog(`[NWST Scanner] Event tier corrected by scan: "${ev.title}" → ${tier}`);
                hadUpdates = true;
            }
        } catch (e) {
            throw e;
        }
    }

    // ── Store Persistent additions for user review ───────────────────────
    // Additions are proposals only. Persistent has a separate hard cap of 3
    // active records and requires a resolution condition before approval.
    const persistentProposals = (Array.isArray(result.persistentEvents) ? result.persistentEvents : [])
        .map(event => ({
            ...event,
            title: String(event?.title || '').trim(),
            description: String(event?.description || '').trim(),
            tier: 'persistent',
            scheduledDate: null,
            resolutionCondition: String(event?.resolutionCondition || '').replace(/\s+/g, ' ').trim().slice(0, 600),
            participants: Array.isArray(event?.participants) ? event.participants.map(x => String(x || '').trim()).filter(Boolean).slice(0, 12) : [],
            isNPC: Boolean(event?.isNPC),
            npcOrigin: event?.isNPC ? 'detected' : null,
            origin: 'detected',
            status: 'pending'
        }))
        .filter(event => event.title && event.description && event.resolutionCondition && admitsPublicEvent(event,publicAllow) && allowRumorWrite(rumorGuard,rumorFields(event),'status'))
        .slice(0, 2);
    if (persistentProposals.length > 0) {
        try {
            const { getActivePersistentEvents, MAX_ACTIVE_PERSISTENT_EVENTS } = await awaitForChat(import('../data/events.js?v=1.4.6'), chatScope);
            const existing = getChatData(chatId, 'pendingEvents') || [];
            const originalCount=existing.length;
            const activePersistent = getActivePersistentEvents(chatId).length;
            const pendingPersistent = existing.filter(event => event?.tier === 'persistent').length;
            let slots = Math.max(0, MAX_ACTIVE_PERSISTENT_EVENTS - activePersistent - pendingPersistent);
            const trackedEvents = getTrackedEvents(chatId);
            const trackedTitles = new Set(trackedEvents.map(event => String(event.title || '').toLowerCase().trim()).filter(Boolean));
            const pendingTitles = new Set(existing.map(event => String(event.title || '').toLowerCase().trim()).filter(Boolean));
            const notebook = getNotebook(chatId);
            const persistentReferences = [
                ...trackedEvents.map(event => ({ title: event.title, description: event.description })),
                ...existing.filter(event => event?.tier === 'persistent').map(event => ({ title: event.title, description: event.description })),
                ...(notebook?.secrets || []).filter(secret => getSecretStatus(secret) !== 'archived').map(secret => ({ title: secret.title, description: secret.secret })),
                ...getHiddenIntentions(chatId)
                    .filter(item => !['resolved','abandoned','stale'].includes(item?.status))
                    .map(item => ({
                        title: `${item.actor || ''} ${item.objective || ''}`.trim(),
                        description: [item.strategy, item.nextAction, item.progressNote].filter(Boolean).join(' ')
                    }))
            ];
            for (const ev of persistentProposals) {
                if (slots <= 0) break;
                const titleKey = ev.title.toLowerCase();
                if (trackedTitles.has(titleKey) || pendingTitles.has(titleKey)) continue;
                if (isRedundantPersistentState(ev, persistentReferences)) {
                    dlog(`[NWST Scanner] Rejected redundant Persistent state already represented elsewhere: "${ev.title}"`);
                    continue;
                }
                existing.push({
                    ...ev,
                    id: `pending_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
                    proposedAt: Date.now()
                });
                pendingTitles.add(titleKey);
                slots--;
                hadUpdates = true;
            }
            if(existing.length>originalCount)await awaitForChat(setChatData(chatId, 'pendingEvents', existing.slice(-100), rumorGuard.validate), chatScope);
        } catch (e) {
            throw e;
        }
    }

    // ── Store detected NPC events for user review ─────────────────────────
    // These are proposed, NOT auto-committed — stored as pendingEvents for UI review
    let detectedEvents = (Array.isArray(result.detectedNPCEvents) ? result.detectedNPCEvents : [])
        .filter(event => {
            if(!allowRumorWrite(rumorGuard,rumorFields(event),'status'))return false;
            // Detection is intentionally fail-closed. A proposal without source
            // evidence is cheaper to miss than a completed scene recap is to
            // misfile as a future Event. The scanner prompt requires a short
            // verbatim clause for every live plan.
            const evidence = String(event?.futureEvidence || '').trim();
            if (!evidence) {
                dlog(`[NWST Scanner] Rejected detected event without future evidence: "${event?.title || '(untitled)'}"`);
                return false;
            }
            if (!admitsPublicEvent(event,publicAllow) || !isForwardDetectedEvent(event,recentMessages)) {
                dlog(`[NWST Scanner] Rejected detected event whose evidence does not establish a future action: "${event?.title || '(untitled)'}"`);
                return false;
            }
            return true;
        });
    if (detectedEvents.length > 0) {
        const participantResult = await awaitForChat(completeEventParticipants(chatId, detectedEvents.map(event => ({
            ...event,
            isNPC: true,
            npcOrigin: 'detected'
        })), { communities: getAllCommunities(chatId) || [], notebook: getNotebook(chatId), messages:input.initializationToken ? recentMessages : null, rumorReader:{...rumorGuard,prompt:context=>rumorGuard.prompt(context,{allowCompanion:false})} }), chatScope);
        rumorGuard.assert();
        detectedEvents = participantResult.events.filter(ev=>admitsPublicEvent(ev,publicAllow)&&isForwardDetectedEvent(ev,recentMessages)&&allowRumorWrite(rumorGuard,rumorFields(ev),'status'));
        if (participantResult.invalidNPC.length) {
            console.warn('[NWST Scanner] Preserving detected NPC event(s) that still need participant review:', participantResult.invalidNPC);
        }
        // Store proposed events in a staging area for UI review
        // The UI will display these with approve/dismiss options
        try {
            if (!isExpectedChat(chatScope)) return hadUpdates;
            const existing = getChatData(chatId, 'pendingEvents') || [];
            const existingTitles = new Set(existing.map(e => e.title?.toLowerCase().trim()));
            let unresolvedStored = 0;
            const timingDay=getWorldState(chatId).currentDay, timingCalendar=getCalendarConfig(chatId);
            const timingSignature=()=>detectedTimingContextSignature(getWorldState(chatId).currentDay,getCalendarConfig(chatId));
            const timingBaseline=timingSignature();
            for (const ev of detectedEvents) {
                if (ev.title && ev.description && !existingTitles.has(ev.title.toLowerCase().trim())) {
                    const prepared=resolveDetectedEventTiming(ev,recentMessages,timingDay,timingCalendar,undefined,{historical:input.historical===true});
                    existing.push({
                        ...prepared,
                        id: `pending_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
                        isNPC: true,
                        npcOrigin: 'detected',
                        origin: 'detected',
                        status: 'pending',
                        proposedAt: Date.now()
                    });
                    existingTitles.add(ev.title.toLowerCase().trim());
                    accepted.detectedNPCEvents.push(prepared);
                    if (ev.isNPC && (!Array.isArray(ev.participants) || ev.participants.length === 0)) unresolvedStored++;
                }
            }
            // An unattended cadence scanner must not grow chat metadata without
            // limit if proposals are left unreviewed for a long roleplay.
            const bounded = existing.slice(-100);
            if(accepted.detectedNPCEvents.length){
                await awaitForChat(setChatData(chatId, 'pendingEvents', bounded, ()=>rumorGuard.validate()&&timingSignature()===timingBaseline), chatScope);
                hadUpdates = true;
            }
            dlog(`[NWST Scanner] ${detectedEvents.length} NPC event(s) proposed for review.`);
            if (unresolvedStored > 0) {
                nwstToast(`${unresolvedStored} NPC event(s) failed to generate with a named participant. They were preserved for review in Events.`, 'warning');
            }
        } catch (e) {
            throw e;
        }
    }

    // ── Apply new secret creation ──────────────────────────────────────────
    const newSecrets = result.newSecrets || [];
    if (newSecrets.length > 0) {
        const existingSecrets = getAllSecrets(chatId);
        const existingTitles = new Set(existingSecrets.map(s => s.title?.toLowerCase().trim()));

        for (const secretData of newSecrets) {
            if (!secretData.title || !secretData.secret) continue;
            if(!allowRumorWrite(rumorGuard,rumorFields(secretData),'knowledge'))continue;

            // Deduplicate by title
            const titleLower = secretData.title.toLowerCase().trim();
            if (existingTitles.has(titleLower)) continue;

            // Also check fuzzy overlap on core secret text
            const secretLower = secretData.secret.toLowerCase().trim();
            const isDuplicate = existingSecrets.some(s =>
                (s.secret?.toLowerCase() || '').includes(secretLower) ||
                secretLower.includes(s.secret?.toLowerCase() || '')
            );
            if (isDuplicate) continue;

            await awaitForChat(addSecret(chatId, {
                title: secretData.title.trim(),
                type: secretData.type || 'character',
                secret: secretData.secret.trim(),
                evidenceShown: secretData.evidenceShown || '',
                pressureRisk: secretData.pressureRisk || '',
                revealConditions: secretData.revealConditions || '',
                whoKnows: Array.isArray(secretData.whoKnows) ? secretData.whoKnows : [],
                whoDoesNotKnow: Array.isArray(secretData.whoDoesNotKnow) ? secretData.whoDoesNotKnow : [],
                injectionPriority: secretData.injectionPriority || 'normal',
                triggerAnchors: Array.isArray(secretData.triggerAnchors) && secretData.triggerAnchors.length
                    ? { phrases: secretData.triggerAnchors.filter(a => typeof a === 'string' && a.trim()) }
                    : undefined
            }, rumorGuard.validate), chatScope);

            existingTitles.add(titleLower);
            hadUpdates = true;
            dlog(`[NWST Scanner] Detected new secret: "${secretData.title}" (${secretData.type})`);
        }
    }

    // ── Handle LLM-detected revealed secrets → flag for archive ─────────────
    const revealedSecrets = result.revealedSecrets || [];
    let flaggedCount = 0;
    if (revealedSecrets.length > 0) {
        const allSecrets = getAllSecrets(chatId);
        const currentMsgIndex = getCurrentMessageCount();
        for (const rev of revealedSecrets) {
            if (!rev || !rev.title) continue;
            const titleLower = rev.title.toLowerCase().trim();
            const match = allSecrets.find(s => (s.title || '').toLowerCase().trim() === titleLower);
            if (match && getSecretStatus(match) === 'active') {
                if(!allowRumorWrite(rumorGuard,rumorFields(match)+' '+rumorFields(rev),'knowledge'))continue;
                await awaitForChat(flagSecretForArchive(chatId, match.id, 'revealed', currentMsgIndex, rumorGuard.validate), chatScope);
                flaggedCount++;
                dlog(`[NWST Scanner] Secret flagged as revealed: "${match.title}"`);
            }
        }
    }

    // ── Dormancy decay: flag long-dormant secrets for archive review ────────
    // A secret that hasn't injected in a long time has demonstrated irrelevance.
    // High/Critical secrets are EXEMPT — the player marked them important.
    {
        const decayThreshold = input.additiveRecovery?0:getSecretDecayThreshold();
        if (decayThreshold > 0) {
            const currentMsgIndex = getCurrentMessageCount();
            for (const s of getInjectableSecrets(chatId)) {
                if (getSecretStatus(s) !== 'active') continue;
                const pri = (s.injectionPriority || 'normal').toLowerCase();
                if (pri === 'high' || pri === 'critical') continue; // exempt
                const lastInj = s.lastInjectionMsgIndex ?? -1;
                // Never-injected secrets use their creation point if available, else skip
                if (lastInj < 0) continue;
                if (currentMsgIndex - lastInj >= decayThreshold) {
                    await awaitForChat(flagSecretForArchive(chatId, s.id, 'dormant', currentMsgIndex, rumorGuard.validate), chatScope);
                    flaggedCount++;
                    dlog(`[NWST Scanner] Secret flagged as dormant: "${s.title}"`);
                }
            }
        }
    }

    // ── Toast the player if anything was flagged for archive review ─────────
    if (flaggedCount > 0) {
        hadUpdates = true;
        nwstToast(
            `${flaggedCount} secret${flaggedCount > 1 ? 's' : ''} flagged for archive review — open the Notebook to decide.`,
            'info'
        );
    }

    await awaitForChat(commitMutationBatch(input.historyValid||rumorGuard.validate), chatScope);  // finalize undo/redo entry for this scan
    reportRumorHolds(rumorGuard);
    return hadUpdates;
}

async function applyWorldCommunityResults(chatId, result, evidenceSources, recentMessages, communities, chatScope = captureChatScope(), rumorGuard = scannerRumorGuard(chatId,recentMessages), accepted = {conditionUpdates:{},communityUpdates:[]}, historical=true, privateCandidates=[],additiveRecovery=false) {
    assertExpectedChat(chatScope);
    if (!result || result.noChanges === true) {
        dlog('[NWST Scanner] World/Community call indicated no changes needed.');
        return false;
    }

    let hadUpdates = false;
    rumorGuard.assert();
    const allowedConditions = new Set(['political', 'social', 'spiritual', 'environmental']);
    const allowedScopes = new Set([
        'institution', 'faction', 'population', 'community', 'district', 'regional',
        'cultural', 'environmental', 'spiritual'
    ]);
    const recentCastNames = collectRecentCastNames(recentMessages, communities);

    const condUpdates = result.conditionUpdates || {};
    const currentConditions = getWorldState(chatId).conditions || {};
    for (const [condName, payload] of Object.entries(condUpdates)) {
        if (!allowedConditions.has(condName) || !payload || typeof payload !== 'object') continue;
        if (!currentConditions[condName]?.enabled) continue; // disabled conditions are not tracked
        if (payload.update !== true) continue;
        const scope = String(payload.scope || '').toLowerCase().trim();
        const content = typeof payload.content === 'string' ? payload.content.trim() : '';
        if (!allowedScopes.has(scope) || !content) {
            dlog(`[NWST Scanner] Rejected ${condName} condition update with invalid scope/content.`);
            continue;
        }
        if(!makePublicContinuityAdmission(getNotebook(chatId),recentMessages,privateCandidates)(content)||!allowRumorWrite(rumorGuard,content,'fact',currentConditions[condName]?.content||''))continue;
        const validation = validateWorldConditionPayload(payload, evidenceSources, recentCastNames, condName);
        if (!validation.ok) {
            console.warn(`[NWST Scanner] Rejected ${condName} World Condition: ${validation.reason}`);
            continue;
        }
        if (validation.mode === 'ambient') {
            const existingContent = String(currentConditions[condName]?.content || '').trim();
            if (existingContent && !isLikelySceneContaminatedCondition(existingContent, recentCastNames, condName)) {
                dlog(`[NWST Scanner] Preserved existing ${condName} condition; cadence ambient does not churn healthy nonempty state.`);
                continue;
            }
        }
        const before=JSON.stringify(currentConditions[condName]);
        const valid=()=>rumorGuard.validate()&&JSON.stringify(getWorldState(chatId).conditions?.[condName])===before;
        await awaitForChat(updateConditionContent(chatId, condName, content, valid), chatScope);
        accepted.conditionUpdates[condName]=payload;
        hadUpdates = true;
        dlog(`[NWST Scanner] Updated world condition: ${condName} (${scope}, ${validation.mode})`);
    }

    const comUpdates = Array.isArray(result.communityUpdates) ? result.communityUpdates : [];
    for (const update of comUpdates) {
        if (!update || update.update === false || !update.name || !update.summary) continue;
        const currentList = getAllCommunities(chatId);
        const existing = currentList.find(c => c.name.toLowerCase() === String(update.name).toLowerCase());
        if(!allowRumorWrite(rumorGuard,rumorFields(update),'fact',rumorFields(existing)))continue;
        if(additiveRecovery&&existing)continue;
        const updated=await awaitForChat(applyCommunityProposal(chatId,update,existing,rumorGuard,historical,recentMessages,additiveRecovery),chatScope);
        if(!updated)continue;
        accepted.communityUpdates.push(update);
        hadUpdates = true;
        dlog(`[NWST Scanner] Updated community durable state: ${update.name}`);
    }

    reportRumorHolds(rumorGuard);
    return hadUpdates;
}

// ── Community synthesis (dedicated richer pass) ───────────────────────────

/**
 * Run a dedicated community synthesis pass using the richer community prompt.
 * This produces higher-quality community summaries than the inline scanner update.
 * Call this from the batch scan or manually when communities need deep analysis.
 *
 * @param {string} chatId
 * @param {object[]} messages - Messages to analyze
 * @returns {Promise<boolean>} True if communities were updated
 */
export async function synthesizeCommunities(chatId, messages) {
    if(getChatData(chatId,'characterLibraryControls')?.communityAutomatic===false)return false;
    try {
        if (!isExpectedChat(chatId)) return false;

        const profile = resolveProfile('planningLLM');
        if (!profile) return false;

        const existingCommunities = getAllCommunities(chatId);
        const settingContext = getSettingContext(chatId);

        let userPrompt = '';

        // Provide full message history for community analysis
        userPrompt += `=== CHAT MESSAGES ===\n`;
        for (const msg of messages) {
            const sender = msg.is_user ? 'USER/PC' : 'NARRATION';
            userPrompt += `[${sender}]: ${msg.mes}\n`;
        }
        userPrompt += '\n';

        if (settingContext) {
            userPrompt += `=== SETTING CONTEXT ===\n${settingContext}\n\n`;
        }

        const intentionContext = communityIntentionContext(chatId, true);
        const intentionBaseline = JSON.stringify(intentionContext);
        userPrompt += intentionContext.text;

        if (existingCommunities.length > 0) {
            userPrompt += `=== EXISTING COMMUNITIES (update or add as needed) ===\n`;
            for (const com of existingCommunities) {
                userPrompt += `${com.name} | Members: ${com.members || '(unknown)'}\n`;
                userPrompt += `${com.summary || '(no summary)'}\n`;
            }
            userPrompt += '\n';
        }

        userPrompt += `Analyze the character interactions and produce rich, analytical community summaries. Identify social groupings, power dynamics, unspoken tensions, and what is really happening beneath the surface. Use bullet points (•) for observations, with each bullet being a specific, concrete observation. Do not pad — output only as many bullets as each community genuinely warrants. An optional 1-2 sentence overview paragraph may precede the bullets.`;

        const sourceBaseline=JSON.stringify(readerNarrativeSources(messages));
        const chatBaseline=JSON.stringify(readerNarrativeSources(getRecentMessages(getCurrentMessageCount())));
        let expectedCommunities=existingCommunities;
        const synthesisGuard=scannerRumorGuard(chatId,messages,{historical:true,allowCompanion:false,
            validateContext:()=>JSON.stringify(readerNarrativeSources(messages))===sourceBaseline
                &&JSON.stringify(readerNarrativeSources(getRecentMessages(getCurrentMessageCount())))===chatBaseline
                &&JSON.stringify(communityIntentionContext(chatId,true))===intentionBaseline
                &&getSettingContext(chatId)===settingContext
                &&JSON.stringify(getAllCommunities(chatId))===JSON.stringify(expectedCommunities)});
        const validateInput=synthesisGuard.validate;
        userPrompt+=synthesisGuard.prompt('',{historical:true});
        const llmMessages = [
            { role: 'system', content: COMMUNITY_SYNTHESIS_PROMPT },
            { role: 'user', content: userPrompt }
        ];

        const response = await generateWithProfile(profile, llmMessages, { maxTokens: LLM_TOKEN_BUDGETS.HEAVY, validateBeforeSend:validateInput });
        if (!isExpectedChat(chatId)) {
            dlog('[NWST Scanner] Active chat changed during community synthesis; discarding stale result.');
            return false;
        }
        if (!response||!validateInput()) return false;

        // Parse response
        let jsonStr = response.trim();
        const fenceMatch = jsonStr.match(/```(?:json)?\s*([\s\S]*?)```/);
        if (fenceMatch) jsonStr = fenceMatch[1].trim();
        const arrMatch = jsonStr.match(/\[[\s\S]*\]/);
        if (arrMatch) jsonStr = arrMatch[0];

        const communities = JSON.parse(jsonStr);
        if (!Array.isArray(communities)) return false;

        for (const com of communities) {
            if (!com?.name || !com.summary) continue;
            synthesisGuard.assert();
            const existing = getAllCommunities(chatId).find(c => c.name.toLowerCase() === String(com.name).toLowerCase());
            if(!allowRumorWrite(synthesisGuard,rumorFields(com),'fact',rumorFields(existing)))continue;
            const updated=await applyCommunityProposal(chatId,com,existing,synthesisGuard,true);
            if(updated){
                const index=expectedCommunities.findIndex(item=>item.id===updated.id);
                expectedCommunities=index===-1?[...expectedCommunities,updated]:expectedCommunities.map((item,i)=>i===index?updated:item);
                synthesisGuard.assert();
            }
        }

        reportRumorHolds(synthesisGuard);
        return true;

    } catch (err) {
        console.error('[NWST Scanner] Community synthesis failed:', err);
        return false;
    }
}
