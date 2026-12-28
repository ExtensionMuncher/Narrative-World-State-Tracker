// Read-only compatibility adapter and native CL2 readers. Existing CL1
// entry points remain available for callers with an explicit pure bundle.
import { getChatId, captureChatScope, isChatScopeActive } from '../utils.js?v=1.4.6';
import { getAllEvents } from './events.js?v=1.4.6';
import { getAllCommunities } from './communities.js?v=1.4.6';
import { getNotebook } from './notebook.js?v=1.4.6';
import { getManualAliases, getAutoAliasBlacklist } from './aliasRegistry.js?v=1.4.6';
import { getUserCharacterIdentity } from './secretsMeta.js?v=1.4.6';
import { buildPublicAliasProjection } from './characterLibraryAliases.js?v=1.4.6';
import { communityMembershipView, projectRiskCommunities as riskCommunities } from './communityMembership.js?v=1.4.6';
import { readStoredCharacterLibrary } from './storage.js?v=1.4.6';
import { listCharacterProfiles, resolveCharacterName, referenceCharacter, projectCommunityCharacters, projectRiskCharacters } from './characterLibrary.js?v=1.4.6';

export function readCharacterLibraryAliasProjection(chatId=getChatId()){
    if(!chatId || chatId!==getChatId())throw new Error('Character Library chat changed.');
    const scope=captureChatScope();
    if(!isChatScopeActive(scope))throw new Error('Character Library chat changed.');
    const projection=buildPublicAliasProjection({
        communities:getAllCommunities(chatId),events:getAllEvents(chatId),notebook:getNotebook(chatId),
        manualGroups:getManualAliases(chatId),autoBlacklist:getAutoAliasBlacklist(chatId),pc:getUserCharacterIdentity(chatId),
    });
    if(chatId!==getChatId()||!isChatScopeActive(scope))throw new Error('Character Library chat changed.');
    return projection;
}
export function readCharacterLibraryProfiles(library,chatId){
    return listCharacterProfiles(library,{aliasProjection:readCharacterLibraryAliasProjection(chatId)});
}
export function readCharacterLibraryReference(library,label,chatId){
    const options={aliasProjection:readCharacterLibraryAliasProjection(chatId)};
    const match=resolveCharacterName(library,label,options);
    return match.status==='resolved'?{...match,reference:referenceCharacter(library,match.characterId,options)}:match;
}
export function readCommunityCharacterReferences(library,communityId,chatId){
    return projectCommunityCharacters(library,communityId,{aliasProjection:readCharacterLibraryAliasProjection(chatId)});
}

export function readPersistedCharacterLibraryProfiles(chatId=getChatId(),day=null){
    const {library}=readStoredCharacterLibrary(chatId);
    return day===null?readCharacterLibraryProfiles(library,chatId):
        listCharacterProfiles(library,{day,legacyBlacklist:getAutoAliasBlacklist(chatId)});
}
export function readPersistedCharacterReference(chatId,label){
    return readCharacterLibraryReference(readStoredCharacterLibrary(chatId).library,label,chatId);
}
export function readPersistedCommunityCharacterReferences(chatId,communityId){
    return readCommunityCharacterReferences(readStoredCharacterLibrary(chatId).library,communityId,chatId);
}
export function readPersistedRiskCharacters(chatId,day){
    return projectRiskCharacters(readStoredCharacterLibrary(chatId).library,day);
}

export { projectRiskCommunities } from './communityMembership.js?v=1.4.6';

export function readPersistedCommunityMembership(chatId,communityId){
    const c=getAllCommunities(chatId).find(c=>c.id===communityId);
    return c?communityMembershipView(readStoredCharacterLibrary(chatId).library,c,readCharacterLibraryAliasProjection(chatId)):null;
}
export function readPersistedRiskCommunities(chatId=getChatId()){
    return riskCommunities(getAllCommunities(chatId),readCharacterLibraryAliasProjection(chatId));
}
