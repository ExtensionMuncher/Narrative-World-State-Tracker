/* eslint-disable */
// =============================================================================
// NWST Context/Profile Snapshots — data/contextSnapshots.js
// =============================================================================
// Separate undo history for manual Setting Context / Weather Profile changes.
// These snapshots NEVER participate in Previous Day / story-date rewind logic.
// =============================================================================

import * as storage from './storage.js?v=1.4.7';
import {invalidateObservationContinuity} from './hazardObservations.js?v=1.4.7';
const {getChatData,mutateChatData}=storage;

const CONTEXT_SNAPSHOT_LIMIT = 30;

function clone(value) {
    return value == null ? value : JSON.parse(JSON.stringify(value));
}

function newSnapshotId() {
    return `ctxsnap_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

export function getContextSnapshots(chatId) {
    const raw = getChatData(chatId, 'contextSnapshots');
    const list = Array.isArray(raw) ? raw : [];
    return list
        .filter(s => s && typeof s === 'object')
        .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
}

export function getContextSnapshotList(chatId){
    const list=storage.getContextSnapshotHeaders(chatId);
    return list.filter(s=>s&&typeof s==='object').sort((a,b)=>(b.createdAt||0)-(a.createdAt||0));
}
export function captureContextUndoPayload(payload){
    const weather=payload?.weatherProfilesSnapshot;
    if(!Array.isArray(weather?.profiles))return clone(payload||{});
    return clone({...payload,weatherProfilesSnapshot:{...weather,profiles:weather.profiles.map(p=>{
        if(!p||typeof p!=='object'||Array.isArray(p))return p;
        const {naturalHazardRuntime,...rest}=p;return rest;
    })}});
}
export function restoreContextUndoWeather(saved,current){
    const next=clone(saved);
    for(const p of next.profiles||[]){
        const live=current?.profiles?.find(v=>v.id===p.id);
        delete p.naturalHazardRuntime;
        if(Object.hasOwn(live||{},'naturalHazardRuntime'))p.naturalHazardRuntime=clone(live.naturalHazardRuntime);
    }
    invalidateObservationContinuity(current,next);
    return next;
}
export async function saveContextSnapshot(chatId, snapshot = {}) {
    const entry = {
        id: snapshot.id || newSnapshotId(),
        type: snapshot.type || 'profile_change',
        label: String(snapshot.label || 'Context/Profile change'),
        createdAt: Number(snapshot.createdAt) || Date.now(),
        details: String(snapshot.details || ''),
        refreshOptions: snapshot.refreshOptions ? clone(snapshot.refreshOptions) : null,
        payload: captureContextUndoPayload(snapshot.payload)
    };

    // getContextSnapshots() is newest-first. Prepend and keep an independent,
    // bounded history so these never consume the normal day-snapshot budget.
    await mutateChatData(chatId,'contextSnapshots',list=>{
        if(!Array.isArray(list))throw Error('Invalid context snapshot history.');
        if(list.some(s=>s?.id===entry.id))throw Error('Context snapshot ID already exists.');
        return [entry,...list.slice().sort((a,b)=>(b?.createdAt||0)-(a?.createdAt||0))].slice(0,CONTEXT_SNAPSHOT_LIMIT);
    });
    return clone(entry);
}

// The UI supplies the exact rows it reviewed, not merely reusable IDs.
// Missing rows are harmless; changed or ambiguous rows cancel the entire
// operation. Compare at queue head, where concurrent additions are visible.
function removeReviewedRows(list,ids,reviewedRows){
    if(!Array.isArray(list))throw Error('Invalid context snapshot history.');
    if(reviewedRows!==null){
        for(const id of ids){
            const reviewed=reviewedRows.filter(r=>r?.id===id);
            const current=list.filter(r=>r?.id===id);
            if(reviewed.length!==1||current.length>1||current.length===1&&JSON.stringify(current[0])!==JSON.stringify(reviewed[0]))
                throw Error('Context snapshot changed or is ambiguous. Refresh and review again.');
        }
    }
    const next=list.filter(r=>!ids.has(r?.id));
    return next.length===list.length?undefined:next;
}

export async function deleteContextSnapshot(chatId, snapshotId, reviewedRow=null) {
    const reviewed=reviewedRow===null?null:[clone(reviewedRow)];
    return mutateChatData(chatId,'contextSnapshots',list=>removeReviewedRows(list,new Set([snapshotId]),reviewed));
}

export async function clearContextSnapshots(chatId, confirmedIds=null, reviewedRows=null) {
    // Clear only the entries the user confirmed, not a newly queued addition
    // or a replacement imported with a reused ID while confirmation was open.
    const ids=confirmedIds===null?null:new Set(confirmedIds);
    const reviewed=reviewedRows===null?null:clone(reviewedRows);
    return mutateChatData(chatId,'contextSnapshots',list=>ids===null?[]:removeReviewedRows(list,ids,reviewed));
}

export function getContextSnapshot(chatId, snapshotId) {
    return storage.getContextSnapshotRow(chatId,snapshotId);
}
