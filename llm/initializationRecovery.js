// CP6: small, durable, per-chat stage ledger. No transcript copy, provider,
// timer, rollback or story-day mutation. All writes use the host's guarded
// metadata transaction supplied by the concrete caller.
export const INITIALIZATION_KEY = 'initializationRecovery';
const version = 1;
const clone = v => JSON.parse(JSON.stringify(v));
const equal = (a,b) => JSON.stringify(a)===JSON.stringify(b);
const signatures = rows => rows.map(m=>[m.mes,m.is_user,m.is_system,m.name,m.send_date,m.swipe_id,m.original_avatar,m.force_avatar]);
// Non-cryptographic change detection for local narrative identity, not an
// authorization primitive. Four independently mixed words and UTF-16 length.
export function fingerprint(value) {
    const s=JSON.stringify(value);
    let a=2166136261,b=0x9e3779b9,c=0x85ebca77,d=0xc2b2ae3d;
    for(let i=0;i<s.length;i++){
        const x=s.charCodeAt(i);
        a=Math.imul(a^x,16777619); b=Math.imul(b+x,0x85ebca6b);
        c=Math.imul(c^(x+i),0xc2b2ae35); d=Math.imul(d+x+i,0x27d4eb2d);
        b^=b>>>13;d^=d>>>15;
    }
    return [s.length,a>>>0,b>>>0,c>>>0,d>>>0].join(':');
}
export const narrativeFingerprint = rows => fingerprint(signatures(rows));
export const ownerKey = scope => JSON.stringify([scope?.chatId??null,scope?.ownerType??null,scope?.ownerId??null]);
export function pendingInitialization(record) {return record!=null && record.status!=='complete';}
export function recoverableBoundary(record,mode,scope,rows) {
    return record?.version===version && record.status==='pending' && record.mode===mode &&
        record.owner===ownerKey(scope) && Number.isSafeInteger(record.start)&&Number.isSafeInteger(record.end)&&
        record.start>=0&&record.end>record.start&&record.end<=rows.length&&
        (mode==='batch'?record.start===0:record.end-record.start<=60)&&
        record.boundary===narrativeFingerprint(rows.slice(0,record.end))&&
        !!record.steps&&typeof record.steps==='object'&&!Array.isArray(record.steps);
}
// Only an actually uncertain native result is fenced: a confirmed rejected
// save is retryable; a lost receipt requires the authoritative cold reopen.
const uncertain=new WeakSet();
export function markInitializationUncertain(meta){if(meta&&typeof meta==='object')uncertain.add(meta);}
export function initializationUncertain(meta){return !!meta&&uncertain.has(meta);}
export function makeInitializationJournal({chatId,mode,scope,boundary,start,read,write,valid,source}) {
    let state=read(chatId,INITIALIZATION_KEY);
    const original=state;
    if(state!==null&&state!==undefined&&!recoverableBoundary(state,mode,scope,boundary.messages))
        throw Error('Initialization recovery is held: the saved narrative boundary, mode, or owner changed. Saved data was not overwritten.');
    state=state?clone(state):{version,mode,owner:ownerKey(scope),start,end:boundary.end,
        boundary:narrativeFingerprint(boundary.messages),origin:source?fingerprint(source()):null,status:'pending',steps:{},report:{},createdAt:Date.now()};
    let expected=original??null;
    const matches=()=>!initializationUncertain(scope?.metadataRef)&&equal(read(chatId,INITIALIZATION_KEY)??null,expected);
    const current=()=>valid()&&matches();
    const assert=()=>{if(!current())throw Error('Initialization checkpoint is stale or its native save is uncertain. Reopen the chat before retrying.');};
    async function save(next){
        assert();
        await write(chatId,INITIALIZATION_KEY,next,current);
        expected=clone(next);state=clone(next);
        assert();
    }
    return {
        matches,
        get record(){return clone(state);},
        get resumed(){return original!=null;},
        async begin(){if(original==null)await save(state);else assert();},
        async step(name,perform,{dirty='retry',optional=false}={}){
            assert();
            const prior=state.steps[name];
            if(['done','skipped','deferred'].includes(prior?.status))return true;
            const signature=source?fingerprint(source()):null;
            const interrupted=prior?.status==='running'&&(prior.interrupted===true||prior.before!==signature);
            if(prior?.observed&&prior.observed!==signature)throw Error('Saved continuity changed after the interrupted '+name+' stage. Recovery held; review the saved data or discard the checkpoint.');
            if(interrupted&&dirty==='hold')throw Error('Interrupted '+name+' has saved changes. Review the saved records before retrying.');
            await save({...state,steps:{...state.steps,[name]:{status:'running',before:signature,interrupted}}});
            let result;
            try{result=await perform({recovering:prior?.status==='running',interrupted});}
            catch(error){
                if(current()&&source)await save({...state,steps:{...state.steps,[name]:{...state.steps[name],observed:fingerprint(source())}}});
                throw error;
            }
            assert();
            if(result===false&&!optional){
                if(source)await save({...state,steps:{...state.steps,[name]:{...state.steps[name],observed:fingerprint(source())}}});
                return false;
            }
            const status=result===false||result?.deferred===true?'deferred':result==='skipped'?'skipped':'done';
            await save({...state,steps:{...state.steps,[name]:{status, ...(result&&typeof result==='object'?{detail:clone(result)}:{})}}});
            return true;
        },
        async releaseUnchangedBeforeGrounding(){
            // Preserve CP1's fresh retry behavior when neither classification
            // nor the failed scanner produced any durable continuity changes.
            if(mode!=='initial'||state.steps.scanner?.status==='done'||!source||state.origin!==fingerprint(source()))return false;
            await save(null);
            return true;
        },
        async store(name,value){await save({...state,[name]:clone(value)});},
        async report(report){await save({...state,report:clone(report)});},
        // Core stage receipts remain authoritative until scannerState's native
        // durable commit. Complete record does not retain model output.
        completed(report){const {synthesis,beforePending,...rest}=state;return {...rest,steps:Object.fromEntries(Object.entries(state.steps).map(([name,step])=>[name,{status:step.status}])),status:'complete',report:clone(report),completedAt:Date.now()};},
        async finish(report){await save(this.completed(report));}
    };
}
// Recovery only fingerprints author-visible continuity, not scanner health,
// optional injection stamps, or the journal itself.
export function initializationSources(chatId,read){
    return ['worldState','events','pendingEvents','communities','notebook','characterLibraryState','characterLibraryControls','calendarConfig','startDate','seasonConfig','moonConfig','settingContextProfiles','weatherProfiles'].map(key=>read(chatId,key));
}
