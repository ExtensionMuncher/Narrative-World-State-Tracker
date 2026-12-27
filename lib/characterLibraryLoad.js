// Coordinate the normal chat-load legacy/chronology migration with the on-demand
// Character Library fallback. A view must never seed an empty library while
// the normal loader is still moving old identities into the native header.
import {chatScopeKey,isChatScopeActive} from '../utils.js?v=1.3.92';
const loading=new WeakMap();
export function beginCharacterLibraryLoad(scope){
    if(!scope?.metadataRef||!isChatScopeActive(scope))return ()=>{};
    const ref=scope.metadataRef,key=chatScopeKey(scope);
    let entry=loading.get(ref);
    if(!entry||entry.key!==key){
        let resolve;
        const promise=new Promise(r=>{resolve=r;});
        entry={key,promise,resolve,count:0};
        loading.set(ref,entry);
    }
    entry.count++;
    let done=false;
    return ()=>{
        if(done)return;done=true;
        if(--entry.count===0){
            if(loading.get(ref)===entry)loading.delete(ref);
            entry.resolve();
        }
    };
}
export async function waitForCharacterLibraryLoad(scope){
    while(isChatScopeActive(scope)){
        const entry=scope?.metadataRef&&loading.get(scope.metadataRef);
        if(!entry||entry.key!==chatScopeKey(scope))return;
        await entry.promise;
    }
}
