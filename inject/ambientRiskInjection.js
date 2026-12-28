// Read-only bridge to the existing native generation-time extension prompt.
// No raw chat, auxiliary model, rolling or downstream writes.
import {readAmbientRiskView} from '../data/ambientRiskStorage.js?v=1.4.6';
import {readStoredCharacterLibrary,readStoredRiskCommunities,isAmbientRiskPromptCurrent} from '../data/storage.js?v=1.4.6';
import {projectRiskCharacters,listCharacterProfiles} from '../data/characterLibrary.js?v=1.4.6';
import {selectAmbientRiskDelivery} from '../data/ambientRiskDelivery.js?v=1.4.6';
import {captureChatScope,isChatScopeActive} from '../utils.js?v=1.4.6';
import {getStoryOperationEpoch,getActiveStoryOperation} from '../lib/storyOperationLock.js?v=1.4.6';
import {isEnabled,isPaused} from '../settings.js?v=1.4.6';

const owners=new WeakMap();
export function captureAmbientRiskDelivery(chatId){
    try{
        const scope=captureChatScope();
        if(!scope?.metadataRef||scope.chatId!==String(chatId))return null;
        const owner=JSON.stringify([scope.ownerType,scope.ownerId,scope.chatId]);
        const previous=owners.get(scope.metadataRef);
        if(previous&&previous!==owner)return null;
        owners.set(scope.metadataRef,owner);
        const epoch=getStoryOperationEpoch(chatId);
        const ready=()=>isEnabled()&&!isPaused()&&isChatScopeActive(scope)&&getStoryOperationEpoch(chatId)===epoch&&
            !getActiveStoryOperation(chatId)&&isAmbientRiskPromptCurrent(chatId);
        const project=()=>{
            if(!ready())return null;
            const bundle=readAmbientRiskView(chatId);
            if(!bundle?.controls.enabled)return null;
            const day=bundle.state.cursor,library=readStoredCharacterLibrary(chatId).library;
            const characters=projectRiskCharacters(library,day);
            // Only canonical display labels and alias equality for local
            // disambiguation. No biography, evidence, ability or secret prose.
            const profiles=listCharacterProfiles(library,{day}).map(p=>({characterId:p.characterId,displayName:p.displayName,aliases:p.aliases.map(a=>a.name)}));
            const communities=readStoredRiskCommunities(chatId);
            const redirects=library.controls.redirects;
            const result=selectAmbientRiskDelivery(bundle,{day,characters,profiles,communities,redirects});
            return ready()?{result,stamp:JSON.stringify([bundle,characters,profiles,communities,redirects])}:null;
        };
        const src=project();if(!src?.result.text)return null;
        return {text:src.result.text,current:()=>{try{return project()?.stamp===src.stamp;}catch{return false;}}};
    }catch{return null;}
}
