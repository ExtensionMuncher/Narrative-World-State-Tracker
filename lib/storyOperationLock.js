import { projectWeatherSnapshotRows } from '../data/weatherSnapshotCodec.js?v=1.4.6';
import {isInitializationRunning} from '../llm/initialization.js?v=1.4.6';
import {pendingInitialization,INITIALIZATION_KEY,initializationUncertain} from '../llm/initializationRecovery.js?v=1.4.6';
/* eslint-disable */
// =============================================================================
// NWST Foreground Story Operation Lock
// =============================================================================
// Day Advancement, Time Skip and manual rewind mutate overlapping world-state
// domains. Keep exactly one foreground timeline mutation active per chat so UI,
// slash-command and extension entry points cannot race each other.
// =============================================================================

const activeByChat = new Map();
const epochByChat = new Map();
export function getStoryOperationEpoch(chatId) { return epochByChat.get(String(chatId || '')) || 0; }

export function acquireStoryOperation(chatId, kind) {
    const id = String(chatId || '');
    if (!id) return { ok: false, active: null };
    const ctx=globalThis.SillyTavern?.getContext?.();
    const meta=ctx&&String(ctx.chatId)===id?ctx.chatMetadata:null;
    const recoveringStory=kind==='Previous Day'&&Object.values(projectWeatherSnapshotRows(meta?.['nwst:snapshots']||{},['pendingDayAdvance','pendingTimeSkip'])).some(s=>s?.pendingDayAdvance||s?.pendingTimeSkip);
    if(meta&&!recoveringStory&&(isInitializationRunning()||pendingInitialization(meta['nwst:'+INITIALIZATION_KEY])||initializationUncertain(meta)))
        return {ok:false,active:{kind:'Initialization recovery'}};
    const active = activeByChat.get(id) || null;
    if (active) return { ok: false, active: { ...active } };
    const entry = { kind: String(kind || 'timeline operation'), startedAt: Date.now() };
    activeByChat.set(id, entry);
    epochByChat.set(id, getStoryOperationEpoch(id) + 1);
    try{globalThis.window?.__nwstInvalidateAmbientRiskInjection?.();}catch{}
    try{globalThis.window?.__nwstRefreshRumorInjection?.();}catch{}
    try{globalThis.window?.nwstRefreshRumorMill?.();}catch{}
    try{globalThis.window?.nwstRefreshAmbientRisk?.();}catch{}
    return { ok: true, active: { ...entry } };
}

export function releaseStoryOperation(chatId, kind = null) {
    const id = String(chatId || '');
    const active = activeByChat.get(id);
    if (!active) return false;
    if (kind && active.kind !== kind) return false;
    activeByChat.delete(id);
    try{globalThis.window?.__nwstInvalidateAmbientRiskInjection?.();}catch{}
    try{globalThis.window?.__nwstRefreshRumorInjection?.();}catch{}
    try{globalThis.window?.nwstRefreshRumorMill?.();}catch{}
    try{globalThis.window?.nwstRefreshAmbientRisk?.();}catch{}
    return true;
}

export function getActiveStoryOperation(chatId) {
    const active = activeByChat.get(String(chatId || '')) || null;
    return active ? { ...active } : null;
}
