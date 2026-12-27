// One active load lease; a stale completion cannot release a newer load.
let active=null;
export function beginScannerHandoff(scope,count=0){
    const token={scope,count,deferred:false};
    active=token;
    return token;
}
export function scannerHandoffPending(){return active!==null;}
export function deferScannerHandoff(){if(active)active.deferred=true;}
export function finishScannerHandoff(token){
    if(active!==token)return null;
    active=null;
    return token;
}
