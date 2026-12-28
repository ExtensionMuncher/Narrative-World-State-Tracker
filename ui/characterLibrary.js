import { explicitProfileOwnership } from '../data/characterLibraryAliases.js?v=1.4.6';
// Native CL4 management UI. Reads only public profile projections; all writes
// go through the CL2 facade. No provider, chat transcript or localStorage access.
import { captureChatScope, isChatScopeActive, chatScopeKey } from '../utils.js?v=1.4.6';
import { readStoredCharacterLibrary } from '../data/storage.js?v=1.4.6';
import { readCharacterLibraryAliasProjection } from '../data/characterLibraryReader.js?v=1.4.6';
import { editStoredCharacterLibrary, migrateCharacterLibraryForScope } from '../data/characterLibraryStorage.js?v=1.4.6';
import { waitForCharacterLibraryLoad } from '../lib/characterLibraryLoad.js?v=1.4.6';
import { listCharacterProfiles, listSuppressedCharacters, createCharacter, editCharacter, setCharacterLock,
    setAutomaticProfileUpdates, deleteCharacter, restoreCharacter, previewCharacterMerge, mergeCharacters,
    projectRiskCharacters, characterAbilitiesMatch, editCharacterAbilities } from '../data/characterLibrary.js?v=1.4.6';
import { applyManualTargeted, editManualTargeted, endCharacterTargeted } from '../data/characterTargeted.js?v=1.4.6';
import { CHARACTER_LIMITS as L, SUSCEPTIBILITY, nameKey, normalizeFields, memberships } from '../data/characterLibrarySchema.js?v=1.4.6';
import { getAllCommunities } from '../data/communities.js?v=1.4.6';
import { getAutoAliasBlacklist } from '../data/aliasRegistry.js?v=1.4.6';
import { getCurrentDay } from '../data/worldState.js?v=1.4.6';
import { getStoryOperationEpoch, getActiveStoryOperation } from '../lib/storyOperationLock.js?v=1.4.6';

const pane=()=>document.getElementById('nwst-pane-characters');
const el=(tag,cls='',text='')=>{const n=document.createElement(tag);if(cls)n.className=cls;if(text)n.textContent=text;return n;};
const append=(parent,...children)=>{parent.append(...children);return parent;};
const btn=(text,fn)=>{const n=el('button','menu_button nwst-btn',text);n.type='button';n.addEventListener('click',fn);return n;};
const row=(...children)=>append(el('div','nwst-cl-actions'),...children);
const section=(title)=>{const n=el('section','nwst-cl-section');n.append(el('div','nwst-lbl',title));return n;};
const label=(text,control)=>{control.setAttribute('aria-label',text);return append(el('label','nwst-cl-field'),el('span','',text),control);};
const input=(value='',type='text',max)=>{const n=el('input','text_pole');n.type=type;n.value=value??'';if(max)n.maxLength=max;return n;};
const area=(value='',max)=>{const n=el('textarea','text_pole');n.value=value;n.rows=3;if(max)n.maxLength=max;return n;};
const select=(values,value)=>{const n=el('select','text_pole');for(const [key,title] of values){const o=el('option','',title);o.value=key;n.append(o);}n.value=value;return n;};
const lines=v=>v.split('\n').map(s=>s.trim()).filter(Boolean);
const title=s=>String(s).replaceAll('_',' ').replace(/^./,x=>x.toUpperCase());
const roles=[['unknown','Unknown'],['pc','Player character'],['npc','NPC']];
const ages=['unknown','adult','minor'].map(x=>[x,title(x)]);
const availability=['unknown','available','unavailable','deceased'].map(x=>[x,title(x)]);
const permissionOptions=[['','Default'],['true','Allow'],['false','Deny']];
const susceptibility=Object.entries(SUSCEPTIBILITY).map(([key,v])=>[key,title(key)+' · '+v+'×']);
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
let bulkMode=false, bulkIds=new Set();
let view=null, selected=null, filter='', roleFilter='', draft=null, busy=null, notice='', noticeError=false;
let displayedScopeKey='', recovery=null;
const recoveryBlocked=e=>['NWST_PERSISTENCE_UNCERTAIN','NWST_CHARACTER_LIBRARY_INVALID','NWST_CHARACTER_LIBRARY_CAPACITY','NWST_CHAT_CHANGED'].includes(e?.code);
function describeReadError(e){
    const detail=String(e?.message||'Unknown error');
    return 'Character Library unavailable: '+detail;
}
function startRecovery(scope){
    if(!isChatScopeActive(scope))return;
    if(recovery?.pending)return;
    const task={scope,pending:true,error:null};
    recovery=task;view=null;draft=null;selected=null;
    notice='Initializing Character Library from existing chat data…';noticeError=false;render();
    task.promise=waitForCharacterLibraryLoad(scope).then(()=>{
        if(!isChatScopeActive(scope))return;
        // Normal migration may have completed while the panel was waiting.
        if(!readStoredCharacterLibrary(scope.chatId).initialized)return migrateCharacterLibraryForScope(scope);
    }).then(()=>{
        if(!isChatScopeActive(scope))return;
        if(!readStoredCharacterLibrary(scope.chatId).initialized)throw Error('Character Library initialization did not persist.');
    }).catch(e=>{
        task.error=e;
        console.warn('[NWST] Character Library view initialization failed:',e);
    }).finally(()=>{
        task.pending=false;
        if(recovery===task&&isChatScopeActive(scope))refreshCharacterLibraryUI();
    });
}
function message(s,error=false){notice=s;noticeError=error;const n=pane()?.querySelector('.nwst-cl-notice');if(n){n.textContent=s;n.classList.toggle('nwst-cl-error',error);}}
function readView(){
    const scope=captureChatScope();if(!scope)throw new Error('Open a chat to manage its Character Library.');
    const id=scope.chatId;
    const {library,initialized}=readStoredCharacterLibrary(id);
    if(!initialized)throw new Error('Character Library is not initialized. Reopen this chat to finish migration.');
    const projection=readCharacterLibraryAliasProjection(id);
    const day=getCurrentDay(id)?.elapsedStoryDays??0;
    const communities=getAllCommunities(id).map(c=>({id:c.id,name:c.name}));
    const blacklist=getAutoAliasBlacklist(id);
    const profiles=listCharacterProfiles(library,{aliasProjection:projection}).sort((a,b)=>a.displayName.localeCompare(b.displayName,undefined,{sensitivity:"base",numeric:true})||a.characterId.localeCompare(b.characterId));
    const risk=new Map(projectRiskCharacters(library,day).map(p=>[p.characterId,p]));
    const epoch=getStoryOperationEpoch(id);
    const claims=new Map();for(const p of profiles)for(const n of new Set([p.displayName,...p.aliases.map(a=>a.name)].map(nameKey))){const set=claims.get(n)??new Set();set.add(p.characterId);claims.set(n,set);}
    const conflicts=new Set([...claims.values()].filter(s=>s.size>1).flatMap(s=>[...s]));
    const explicitOverlaps=new Map(),ownerConflicts=new Set(profiles.filter(p=>explicitProfileOwnership(projection,p).conflicted).map(p=>p.characterId));
    for(const id of ownerConflicts)conflicts.add(id);
    for(const candidate of projection.candidates.filter(c=>c.source==='manual_identity')){
        const anchors=new Set([candidate.displayName,...candidate.manualAliases].map(nameKey));
        const matched=profiles.filter(p=>anchors.has(nameKey(p.displayName)));
        if(matched.length>1)for(const p of matched){
            const peers=explicitOverlaps.get(p.characterId)??new Set();
            for(const other of matched)if(other.characterId!==p.characterId)peers.add(other.displayName);
            explicitOverlaps.set(p.characterId,peers);
            conflicts.add(p.characterId);
        }
    }
    return {scope,id,library,projection,day,communities,blacklist,profiles,risk,epoch,conflicts,explicitOverlaps,ownerConflicts,
        signature:JSON.stringify([library,projection,day,communities,blacklist,epoch])};
}
function valid(v){return isChatScopeActive(v.scope)&&getStoryOperationEpoch(v.id)===v.epoch&&!getActiveStoryOperation(v.id);}
function current(v){try{return valid(v)&&readView().signature===v.signature;}catch{return false;}}
function control(v,id){return v.library.controls.entries.find(c=>c.characterId===id);}
function affiliationText(v,p){return p.affiliations.map(a=>(v.communities.find(c=>c.id===a.communityId)?.name??'Unresolved community ('+a.communityId+')')+(a.role?' — '+a.role:'')).join(', ');}
function conflict(v,p){return v.conflicts.has(p.characterId);}
async function save(v,operation,{direct=false,next=null,fieldEdit=null,preserveDraft=false,requiredCommunityIds=[]}={}){
    if(busy)return;
    // Community-only changes can leave the Character Library bundle byte-identical.
    // Recheck selected current IDs at the native mutation/receipt boundary,
    // not merely while rendering or submitting the initial form.
    const communitiesPresent=()=>{
        if(!requiredCommunityIds.length)return true;
        try{
            const ids=new Set(getAllCommunities(v.id).map(c=>c.id));
            return requiredCommunityIds.every(id=>ids.has(id));
        }catch{return false;}
    };
    const scopeValid=()=>valid(v)&&communitiesPresent()&&(!fieldEdit||(getCurrentDay(v.id)?.elapsedStoryDays??0)===v.day);
    const fresh=()=>{try{return fieldEdit?scopeValid()&&fieldEdit(readView()):current(v);}catch{return false;}};
    if(!fresh()){
        if(!draft)view=null;
        refreshCharacterLibraryUI();
        message(fieldEdit?'Abilities, character identity or story context changed. Cancel and reopen this editor to review the latest values.':'The chat, story day or profile changed. Cancel and reopen this editor to review the latest data.',true);
        return;
    }
    const token={scope:v.scope},activeDraft=draft;busy=token;
    const container=pane();const form=container?.querySelector('.nwst-cl-content');if(form)form.inert=true;
    message('Saving…');
    let retainedError=null;
    try{
        const result=direct?await operation(()=>current(v)):await editStoredCharacterLibrary(v.id,operation,{expected:fieldEdit?null:v.library,validate:scopeValid});
        if(isChatScopeActive(v.scope)){draft=null;if(next!==null){selected=next==='created'?result?.result?.characterId:next;if(next==='created'){filter='';roleFilter='';}}notice='Saved.';noticeError=false;}
    }catch(e){
        if(isChatScopeActive(v.scope)){
            notice=!communitiesPresent()?'A selected community was removed or is unavailable. Cancel and reopen this editor to choose a current community.':
                e?.code==='NWST_CHARACTER_LIBRARY_INVALID'||e?.code==='NWST_CHARACTER_LIBRARY_CAPACITY'?e.message:'Save not confirmed. Reopen the chat if data is unavailable, then review before retrying.';
            noticeError=true;
            if(preserveDraft&&activeDraft&&draft===activeDraft)retainedError=notice;
            else draft=null;
        }
    }finally{
        if(busy===token){
            busy=null;
            if(retainedError!==null&&draft===activeDraft&&isChatScopeActive(v.scope)){
                // Do not rebuild the textarea: the user can correct the same draft.
                const currentForm=pane()?.querySelector('.nwst-cl-content');if(currentForm)currentForm.inert=false;
                message(retainedError,true);
            }else{view=null;refreshCharacterLibraryUI();}
        }
    }
}
function openDraft(v,make,{fieldEdit=null}={}){draft={v,make,fieldEdit};render();}
function closeDraft(){
    // A stale rejection can occur before any notification refresh. Cancel must
    // never render/reopen an editor from the snapshot that just failed.
    draft=null;notice='';noticeError=false;view=null;refreshCharacterLibraryUI();
}
function confirmAction(v,text,operation,opts){openDraft(v,body=>{body.append(el('p','',text),row(btn('Confirm',()=>save(v,operation,opts)),btn('Cancel',closeDraft)));});}
function displayValue(value){return Array.isArray(value)?value.map(x=>typeof x==='object'?JSON.stringify(x):x).join(', '):value===null||value===''||value===undefined?'Unknown':String(value);}
function detailLine(body,name,value){const n=el('div','nwst-cl-detail-row');n.append(el('strong','',name),el('div','',value));body.append(n);}
function profileEditor(v,original){
    openDraft(v,body=>{
        body.append(el('div','nwst-lbl',original?'Risk settings':'New character'));
        const form=el('form','nwst-cl-form');
        const creating=!original;
        const p=original??{ageClass:'unknown',availability:'unknown',permissions:{},resistance:[],fieldOrigins:{},affiliations:[],abilities:[]};
        let name,role,aliases,abilityInput,affiliations;
        if(creating){
            name=input('','text',L.name);role=select(roles,'unknown');aliases=input('');
            name.required=true;aliases.placeholder='Comma-separated aliases';
            form.append(label('Name',name),label('Role',role),label('Name aliases',aliases));
            const aff=section('Community affiliations');affiliations=affiliationFields(v,p,aff);form.append(aff);
            const abilities=section('Abilities');abilityInput=abilityFields(p,abilities);form.append(abilities);
        }
        const ageClass=select(ages,p.ageClass),available=select(availability,p.availability);
        form.append(label('Age class',ageClass),label('Availability',available));
        const perms={};for(const [key,labelText] of [['eligible','Risk eligibility'],['injury','Injury permission'],['death','Death permission']]){
            const x=select(permissionOptions,p.permissions[key]===true?'true':p.permissions[key]===false?'false':'');perms[key]=x;form.append(label(labelText,x));
        }
        const injuryOptions=el('div','nwst-cl-form');
        for(const [key,caption] of [['temporaryInjury','Temporary injury (recoverable)'],['permanentInjury','Permanent injury / disability']]){
            const x=select([['true','Allow'],['false','Deny']],String(key==='temporaryInjury'?p.permissions[key]!==false:p.permissions[key]===true));perms[key]=x;injuryOptions.append(label(caption,x));
        }
        const toggleInjury=()=>{injuryOptions.hidden=perms.injury.value!=='true';};perms.injury.addEventListener('change',toggleInjury);toggleInjury();form.append(injuryOptions);
        form.append(el('div','nwst-setting-sub','Availability controls participation; risk eligibility permits incident selection. Injury and death are independent permissions. Permanent injury requires explicit permission.'));
        const resistance=el('div','nwst-cl-form'),rs=[];
        function addResistance(r={domain:'',level:'normal'}){
            const domain=input(r.domain,'text',100),level=select(susceptibility,r.level),line=el('div','nwst-cl-form nwst-cl-resistance'),item={domain,level,line};
            rs.push(item);line.append(label('Domain',domain),label('Susceptibility',level),btn('Remove domain',()=>{rs.splice(rs.indexOf(item),1);line.remove();}));resistance.append(line);
        }
        for(const r of p.resistance)addResistance(r);
        const restoreResistance=input('','checkbox'),resistanceSection=section('Susceptibility');
        resistanceSection.append(el('div','nwst-setting-sub','Unspecified domains use Normal (1×).'),resistance,btn('Add domain',()=>{if(rs.length<L.domains)addResistance();}));
        if(p.fieldOrigins.resistance==='manual')resistanceSection.append(append(el('label','nwst-cl-check'),restoreResistance,el('span','','Use automatic/default susceptibility')));
        form.append(resistanceSection);
        const submit=btn(creating?'Create character':'Save',()=>{});submit.type='submit';form.append(row(submit,btn('Cancel',closeDraft)));
        function riskChanges(){
            const fields={},clearOverrides=[];
            if(ageClass.value!==p.ageClass)fields.ageClass=ageClass.value;
            if(available.value!==p.availability)fields.availability=available.value;
            const res=rs.map(r=>({domain:r.domain.value.trim(),level:r.level.value}));
            if(restoreResistance.checked)clearOverrides.push('resistance');else if(!same(res,p.resistance))fields.resistance=res;
            const permissions=Object.fromEntries(Object.entries(perms).map(([k,x])=>[k,x.value===''?null:x.value==='true']).filter(([k,val])=>val!==(p.permissions[k]??null)));
            if(perms.injury.value!=='true'){delete permissions.temporaryInjury;delete permissions.permanentInjury;if(perms.injury.value==='false'){permissions.temporaryInjury=false;permissions.permanentInjury=false;}}
            return {fields,clearOverrides,permissions};
        }
        const hasChanges=({fields,clearOverrides,permissions})=>Object.keys(fields).length||clearOverrides.length||Object.keys(permissions).length;
        form.addEventListener('submit',e=>{e.preventDefault();
            const changes=riskChanges();
            if(creating){
                try{
                    const fields=normalizeFields({displayName:name.value.trim(),role:role.value,...changes.fields,abilities:readAbilities(abilityInput)});
                    const options={manualAliases:commaAliases(aliases.value),permissions:changes.permissions,day:v.day};
                    const links=memberships(affiliations.read());if(links.length)options.affiliations=links;
                    save(v,l=>createCharacter(l,fields,options),{next:'created',preserveDraft:true,requiredCommunityIds:links.map(a=>a.communityId)});
                }catch(e){message(e.message,true);}
                return;
            }
            if(!hasChanges(changes)){closeDraft();return;}
            save(v,l=>editCharacter(l,p.characterId,changes,{day:v.day}));
        });body.append(form);
        const navigateTargeted=action=>{
            if(hasChanges(riskChanges())){message('Save or cancel your risk edits before changing Targeted.',true);return;}
            action();
        };
        if(original)body.append(targetedSection(v,p,navigateTargeted));
    });
}
function commaAliases(value){return [...new Map(value.split(',').map(s=>s.trim()).filter(Boolean).map(s=>[nameKey(s),s])).values()];}
function affiliationFields(v,p,form){
        const affiliationRows=[];
        const choices=[['','Select community'],...v.communities.map(c=>[c.id,c.name])];
        for(const a of p.affiliations)if(!choices.some(x=>x[0]===a.communityId))choices.push([a.communityId,'Unresolved community ('+a.communityId+')']);
        const rows=el('div','nwst-cl-form');
        function addAffiliation(a={communityId:'',role:''}){
            const line=el('div','nwst-cl-form nwst-cl-resistance'),id=select(choices,a.communityId),role=input(a.role,'text',L.shortText),item={id,role,line};
            affiliationRows.push(item);line.append(label('Community',id),label('Membership role',role),btn('Remove affiliation',()=>{affiliationRows.splice(affiliationRows.indexOf(item),1);line.remove();}));rows.append(line);
        }
        for(const a of p.affiliations)addAffiliation(a);
        const clear=input('','checkbox');form.append(rows,btn('Add affiliation',()=>{if(affiliationRows.length<L.memberships)addAffiliation();}));
        if(p.characterId&&control(v,p.characterId)?.membershipOverride!=null)form.append(append(el('label','nwst-cl-check'),clear,el('span','','Use automatic affiliations')));
        return {clear,read:()=>affiliationRows.map(r=>({communityId:r.id.value,role:r.role.value.trim()}))};
}
function affiliationEditor(v,p){
    openDraft(v,body=>{
        body.append(el('div','nwst-lbl','Edit affiliations'));
        const form=el('form','nwst-cl-form');
        const {clear,read}=affiliationFields(v,p,form);
        const submit=btn('Save',()=>{});submit.type='submit';form.append(row(submit,btn('Cancel',closeDraft)));
        form.addEventListener('submit',e=>{e.preventDefault();const affiliations=read();
            if(!clear.checked&&same(affiliations,p.affiliations)){closeDraft();return;}
            // Existing unresolved historical links may be retained, but no
            // currently selected community may disappear before this save.
            let links;
            try{links=clear.checked?null:memberships(affiliations);}catch(e){message(e.message,true);return;}
            const requiredCommunityIds=(links??[]).filter(a=>v.communities.some(c=>c.id===a.communityId)).map(a=>a.communityId);
            save(v,l=>editCharacter(l,p.characterId,{affiliations:links},{day:v.day}),{requiredCommunityIds,preserveDraft:true});
        });body.append(form);
    });
}
function targetedEditor(v,p,status=null){
    openDraft(v,body=>{
        const existing=status&&[...v.library.controls.targeted,...v.library.state.targeted].find(s=>s.statusId===status.statusId);
        const manual=status?.source==='manual';
        body.append(el('div','nwst-lbl',manual?'Edit / extend Targeted':status?'Replace with manual Targeted':'Apply Targeted'));
        const form=el('form','nwst-cl-form'),domains=area(status?status.domains.join('\n'):'',null),reason=area(existing?.reason??'',L.shortText),duration=input(manual?status.endDay-v.day:L.targetedDefaultDays,'number');
        duration.min='1';duration.max=String(manual?status.startDay+L.targetedMaxDays-v.day:L.targetedMaxDays);duration.step='1';duration.required=true;
        domains.required=true;domains.disabled=manual;
        form.append(label('Domains (one per line)',domains),label('Remaining story days',duration),label('Reason (optional)',reason),el('div','nwst-setting-sub','3× exposure in these domains only. Ends at the start of story day '+(v.day+Number(duration.value))+'.'));
        duration.addEventListener('input',()=>{form.querySelector('.nwst-setting-sub').textContent='3× exposure in these domains only. Ends at the start of story day '+(v.day+Number(duration.value))+'.';});
        const submit=btn('Save',()=>{});submit.type='submit';form.append(row(submit,btn('Cancel',closeDraft)));
        form.addEventListener('submit',e=>{e.preventDefault();save(v,l=>manual?editManualTargeted(l,p.characterId,status.statusId,{day:v.day,endDay:v.day+Number(duration.value),reason:reason.value}):applyManualTargeted(l,p.characterId,{domains:lines(domains.value),day:v.day,duration:Number(duration.value),reason:reason.value}));});
        body.append(form);
    });
}
function mergeEditor(v,p){
    openDraft(v,body=>{
        body.append(el('div','nwst-lbl','Merge character'),el('p','','Choose the identity to keep. Existing references follow the retained ID; the other profile is not silently deleted.'));
        const targets=v.profiles.filter(q=>q.characterId!==p.characterId);
        const dest=select([['','Select retained character'],...targets.map(q=>[q.characterId,q.displayName+' · '+title(q.role)+' · '+q.characterId.slice(-8)])],'');
        const previewNode=el('div','nwst-cl-form');body.append(label('Keep',dest),previewNode,btn('Cancel',closeDraft));
        dest.addEventListener('change',()=>{
            previewNode.replaceChildren();if(!dest.value)return;
            try{const preview=previewCharacterMerge(v.library,p.characterId,dest.value,{aliasProjection:v.projection});
                previewNode.append(el('strong','','Merge '+preview.sourceName+' into '+preview.targetName));
                for(const c of preview.conflicts.filter(c=>['displayName','role','ageClass','availability','resistance'].includes(c.field)))detailLine(previewNode,title(c.field),displayValue(c.source)+' / '+displayValue(c.target)+' → '+displayValue(c.result));
                detailLine(previewNode,'Resulting aliases',preview.proposedAliases.map(a=>a.name).join(', ')||'None');
                detailLine(previewNode,'Affiliations',affiliationText(v,{affiliations:preview.proposedAffiliations})||'None');
                detailLine(previewNode,'Permissions',Object.entries(preview.proposedPermissions).map(([k,b])=>k+': '+(b===null?'Default':b?'Allow':'Deny')).join(', ')||'Default');
                detailLine(previewNode,'Lock',preview.locked?'Locked':'Unlocked');
                previewNode.append(btn('Confirm merge',()=>save(v,(l,projection)=>mergeCharacters(l,preview,{aliasProjection:projection}),{next:preview.targetId})));
            }catch(e){previewNode.append(el('p','nwst-cl-error',e.message));}
        });
    });
}
function portrait(p){
    const n=el('span','nwst-community-av',p.displayName.trim().split(/\s+/).map(x=>Array.from(x)[0]).slice(0,2).join('').toUpperCase());
    if(p.portrait){const img=el('img','nwst-cl-portrait');img.alt='';img.addEventListener('load',()=>{n.replaceChildren(img);});img.src=p.portrait;}
    return n;
}
async function resizePortrait(file){
    if(!file||!['image/jpeg','image/png','image/webp','image/gif'].includes(file.type)||file.size>10*1024*1024)throw Error('Choose a JPEG, PNG, WebP or GIF under 10 MB.');
    const url=URL.createObjectURL(file);
    try{const img=new Image();img.src=url;await img.decode();if(!img.width||!img.height)throw Error('Invalid image.');
        const canvas=document.createElement('canvas');canvas.width=canvas.height=160;
        const side=Math.min(img.width,img.height),ctx=canvas.getContext('2d');ctx.fillStyle='#888';ctx.fillRect(0,0,160,160);ctx.drawImage(img,(img.width-side)/2,(img.height-side)/2,side,side,0,0,160,160);
        for(const quality of [0.85,0.65,0.45]){const result=canvas.toDataURL('image/jpeg',quality);if(result.length<=65536)return result;}
        throw Error('Image could not be compressed.');
    }finally{URL.revokeObjectURL(url);}
}
function portraitEditor(v,p){
    openDraft(v,body=>{const picker=input('','file');picker.accept='image/jpeg,image/png,image/webp,image/gif';
        const upload=btn('Save picture',async()=>{upload.disabled=true;try{const activeDraft=draft;const value=await resizePortrait(picker.files[0]);if(draft!==activeDraft)return;await save(v,l=>editCharacter(l,p.characterId,{fields:{portrait:value}},{day:v.day}));}catch(e){message(e.message,true);}finally{upload.disabled=false;}});
        body.append(portrait(p),label('Profile picture',picker),row(upload,btn('Cancel',closeDraft)));
        if(p.portrait)body.append(btn('Remove picture',()=>save(v,l=>editCharacter(l,p.characterId,{fields:{portrait:''}},{day:v.day}))));
    });
}
const abilityLimits='Up to '+L.abilities+' abilities, '+L.abilityText+' characters each. One ability per line.';
function abilityFields(p,body){
    const a=area(p.abilities.join('\n'));a.rows=5;
    body.append(label('Abilities (one per line, optional)',a),el('div','nwst-setting-sub',abilityLimits));return a;
}
function readAbilities(a){
    const values=lines(a.value);
    if(values.length>L.abilities||values.some(x=>x.length>L.abilityText))throw Error(abilityLimits);
    return normalizeFields({abilities:values}).abilities;
}
function abilitiesEditor(v,p){
    const expected={abilities:[...p.abilities],origin:p.fieldOrigins.abilities??null};
    const fieldEdit=latest=>latest.day===v.day&&latest.epoch===v.epoch&&characterAbilitiesMatch(latest.library,p.characterId,expected);
    openDraft(v,body=>{
        const a=abilityFields(p,body);
        const submit=btn('Save',()=>{
            let values;
            try{
                values=readAbilities(a);
            }catch(e){message(e.message,true);return;}
            save(v,l=>editCharacterAbilities(l,p.characterId,expected,values,{day:v.day}),{fieldEdit,preserveDraft:true});
        });
        body.append(row(submit,btn('Cancel',closeDraft)));
    },{fieldEdit});
}
function profileDetail(v,p,body){
    body.classList.add('nwst-cl-profile-card');
    const head=el('div','nwst-cl-profile-head');
    const name=input(p.displayName,'text',L.name);name.setAttribute('aria-label','Name');
    const role=select(roles,p.role);role.setAttribute('aria-label','Role');
    const nameBox=append(el('div','nwst-cl-name'),name,role);
    const avatar=btn('',()=>portraitEditor(v,p));avatar.classList.add('nwst-cl-avatar-button');avatar.setAttribute('aria-label','Change profile picture');avatar.title='Change profile picture';avatar.append(portrait(p));head.append(avatar,nameBox);body.append(head);
    name.addEventListener('change',()=>{const value=name.value.trim();if(!value){name.value=p.displayName;return;}if(value!==p.displayName)save(v,l=>editCharacter(l,p.characterId,{fields:{displayName:value}},{day:v.day}));});
    role.addEventListener('change',()=>{if(role.value!==p.role)save(v,l=>editCharacter(l,p.characterId,{fields:{role:role.value}},{day:v.day}));});
    const iconBtn=(icon,description,fn)=>{const b=btn('',fn);b.title=description;b.setAttribute('aria-label',description);b.append(el('i','fa-solid '+icon));return b;};
    body.append(row(iconBtn(p.locked?'fa-lock':'fa-lock-open',p.locked?'Unlock':'Lock',()=>save(v,l=>setCharacterLock(l,p.characterId,!p.locked))),iconBtn('fa-code-merge','Merge',()=>mergeEditor(v,p)),iconBtn('fa-trash','Delete',()=>confirmAction(v,'Delete '+p.displayName+' from the library? You can restore it later.',(l,projection)=>deleteCharacter(l,p.characterId,{aliasProjection:projection}),{next:''}))));
    if(v.ownerConflicts.has(p.characterId))body.append(el('div','nwst-cl-error','This saved identity matches multiple declared owners. Correct its name or aliases before automatic updates.'));
    else if(v.explicitOverlaps.has(p.characterId))body.append(el('div','nwst-cl-error','Configured identity also matches '+[...v.explicitOverlaps.get(p.characterId)].join(', ')+'. Review names or use Merge only if they are the same person.'));
    else if(conflict(v,p))body.append(el('div','nwst-cl-error','Name or alias overlaps another profile.'));
    const aliases=input(p.aliases.map(a=>a.name).join(', '));aliases.placeholder='Comma-separated aliases';
    aliases.classList.add('nwst-cl-aliases');
    body.append(label('Name aliases',aliases));
    aliases.addEventListener('change',()=>{
        const desired=commaAliases(aliases.value);
        if(same(desired,p.aliases.map(a=>a.name))){aliases.value=desired.join(', ');return;}
        save(v,l=>editCharacter(l,p.characterId,{aliasList:desired},{day:v.day}));
    });
    const aff=section('Community affiliations');
    aff.append(el('div','nwst-cl-affiliations',affiliationText(v,p)||'None'),btn('Edit affiliations',()=>affiliationEditor(v,p)));body.append(aff);
    const abilities=section('Abilities');abilities.append(el('div','nwst-setting-sub',p.abilities.join(' · ')||'Not specified'),btn('Edit abilities',()=>abilitiesEditor(v,p)));body.append(abilities);
    const risk=section('Susceptibility');risk.append(el('div','nwst-setting-sub',p.resistance.map(r=>r.domain+': '+title(r.level)+' ('+SUSCEPTIBILITY[r.level]+'×)').join(' · ')||'Unassigned — Normal (1×) fallback'),btn('Risk settings / susceptibility',()=>profileEditor(v,p)));body.append(risk,targetedSection(v,p,action=>action()));
}
function targetedSection(v,p,navigate){
    const target=section('Targeted');const statuses=new Map();
    for(const s of v.risk.get(p.characterId)?.targeted??[]){if(!statuses.has(s.statusId))statuses.set(s.statusId,{...s,domains:[]});statuses.get(s.statusId).domains.push(s.domain);}
    if(!statuses.size)target.append(el('div','nwst-setting-sub','Inactive'));
    for(const s of statuses.values()){
        detailLine(target,s.domains.join(', '),'3× · '+title(s.source)+' · Ends at start of day '+s.endDay);
        const raw=[...v.library.controls.targeted,...v.library.state.targeted].find(t=>t.statusId===s.statusId);if(raw?.reason)detailLine(target,'Reason',raw.reason);
        target.append(row(btn(s.source==='manual'?'Edit / extend':'Apply manual override',()=>navigate(()=>targetedEditor(v,p,s))),btn('End',()=>navigate(()=>confirmAction(v,'End Targeted for '+s.domains.join(', ')+'? The manual decision survives rewind.',l=>endCharacterTargeted(l,p.characterId,s.domains,v.day))))));
    }
    target.append(btn('Apply Targeted',()=>navigate(()=>targetedEditor(v,p))));return target;
}
function renderList(v,body){
    const toolbar=row(btn('+ New character',()=>profileEditor(v,null)),btn(bulkMode?'Exit bulk selection':'Bulk select',()=>{bulkMode=!bulkMode;bulkIds.clear();render();}));body.append(toolbar);
    if(bulkMode){
        const bulk=section('Bulk risk settings');
        const selectedCount=el('div','nwst-setting-sub');const updateCount=()=>selectedCount.textContent=bulkIds.size+' selected';updateCount();
        const apply=changes=>{const ids=v.profiles.filter(p=>bulkIds.has(p.characterId)).map(p=>p.characterId);if(!ids.length){message('Select characters first.',true);return;}confirmAction(v,'Apply to '+ids.length+' selected characters?',l=>ids.reduce((next,id)=>editCharacter(next,id,changes,{day:v.day}),l));};
        bulk.append(selectedCount,row(btn('Select all',()=>{bulkIds=new Set(v.profiles.map(p=>p.characterId));render();}),btn('Clear selection',()=>{bulkIds.clear();render();})),row(btn('Set All Adults',()=>apply({fields:{ageClass:'adult'}})),btn('Set All NPC',()=>apply({fields:{role:'npc'}}))));
        for(const [caption,key] of [['Avail','availability'],['Risk','eligible'],['Injury','injury'],['Death','death']]){
            bulk.append(row(...[true,false].map(on=>btn('Set All '+caption+' '+(on?'On':'Off'),()=>{
                if(key==='injury'&&on){if(!bulkIds.size){message('Select characters first.',true);return;}openDraft(v,body=>body.append(el('p','','Also allow permanent injury or disability for the selected characters?'),row(btn('Temporary only',()=>apply({permissions:{injury:true,temporaryInjury:true,permanentInjury:false}})),btn('Allow permanent too',()=>apply({permissions:{injury:true,temporaryInjury:true,permanentInjury:true}})),btn('Cancel',closeDraft))));return;}
                apply(key==='availability'?{fields:{availability:on?'available':'unavailable'}}:{permissions:key==='injury'?{injury:false,temporaryInjury:false,permanentInjury:false}:{[key]:on}});
            }))));
        }
        body.append(bulk);
    }
    const search=input(filter,'search');search.classList.add('nwst-cl-search');search.placeholder='Search names, aliases, affiliations…';search.setAttribute('aria-label','Search characters');
    const role=select([['','All roles'],...roles],roleFilter);role.setAttribute('aria-label','Filter by role');
    const list=el('div','nwst-cl-list');const count=el('div','nwst-setting-sub');
    function populate(){list.replaceChildren();const q=nameKey(filter);const shown=v.profiles.filter(p=>(!roleFilter||p.role===roleFilter)&&(!q||nameKey([p.displayName,...p.aliases.map(a=>a.name),title(p.role),affiliationText(v,p)].join(' ')).includes(q)));
        count.textContent=shown.length+' of '+v.profiles.length+' characters';
        for(const p of shown){const card=el('button','nwst-community-entry nwst-community-hdr nwst-cl-list-item');card.type='button';
            card.append(portrait(p),append(el('span','nwst-cl-name'),el('strong','',p.displayName),el('span','nwst-setting-sub',title(p.role)+(p.locked?' · Locked':'')+(conflict(v,p)?' · Ambiguous name':''))),el('span','nwst-cl-chevron','›'));
            card.setAttribute('aria-expanded',String(selected===p.characterId));
            card.addEventListener('click',()=>{selected=selected===p.characterId?null:p.characterId;render();});if(bulkMode){const check=el('input','nwst-bulk-check');check.type='checkbox';check.checked=bulkIds.has(p.characterId);check.setAttribute('aria-label','Select '+p.displayName);check.addEventListener('change',()=>{if(check.checked)bulkIds.add(p.characterId);else bulkIds.delete(p.characterId);const count=body.querySelector('.nwst-cl-section .nwst-setting-sub');if(count)count.textContent=bulkIds.size+' selected';});list.append(append(el('div','nwst-bulk-row'),check,card));}else list.append(card);
            if(selected===p.characterId){const detail=el('div','nwst-cl-inline-profile');profileDetail(v,p,detail);list.append(detail);}}
        if(!shown.length)list.append(el('div','nwst-placeholder',v.profiles.length?'No matching characters.':'No characters yet. Create one manually or enable automatic character discovery.'));
    }
    search.addEventListener('input',()=>{filter=search.value;populate();});role.addEventListener('change',()=>{roleFilter=role.value;populate();});body.append(search,role,count,list);populate();
    const suppressed=listSuppressedCharacters(v.library);
    if(suppressed.length){const details=el('details','nwst-cl-section');details.append(el('summary','','Suppressed characters ('+suppressed.length+')'));for(const s of suppressed)details.append(row(el('span','',s.displayName??'Unavailable identity'),btn('Restore',()=>confirmAction(v,'Restore '+(s.displayName??'this identity')+'?',l=>restoreCharacter(l,s.characterId),{next:s.profileAvailable?s.characterId:''}))));body.append(details);}
}
function render(){
    const root=pane();if(!root)return;root.replaceChildren();
    const status=el('div','nwst-cl-notice'+(noticeError?' nwst-cl-error':''),notice);status.setAttribute('role','status');status.setAttribute('aria-live','polite');root.append(status);
    if(!view){
        if(!notice)root.append(el('div','nwst-placeholder','Open a chat.'));
        if(recovery?.error&&!recoveryBlocked(recovery.error)&&isChatScopeActive(recovery.scope)){
            const failed=recovery;
            root.append(row(btn('Retry initialization',()=>{if(recovery===failed)startRecovery(failed.scope);})));
        }
        return;
    }
    const v=view,body=el('div','nwst-cl-content');root.append(body);
    if(draft){
        draft.make(body);
        if(draft.fieldEdit?!draft.fieldEdit(v):draft.v.signature!==v.signature){body.prepend(el('p','nwst-cl-error','Data changed. Cancel and reopen this editor before saving.'));}
    }else{
        const toggle=input('','checkbox');toggle.checked=v.library.controls.automatic;toggle.setAttribute('aria-label','Automatic Character Discovery');
        const sw=append(el('label','nwst-toggle'),toggle,el('span','nwst-slider'));
        body.append(append(el('div','nwst-setting-row'),append(el('div',''),el('div','nwst-setting-label','Automatic Character Discovery'),el('div','nwst-setting-sub','Automatically discover new characters and aliases during existing cadence scans.')),sw));
        toggle.addEventListener('change',()=>{const desired=toggle.checked;toggle.checked=v.library.controls.automatic;save(v,l=>setAutomaticProfileUpdates(l,desired));});
        renderList(v,body);
    }
    body.inert=!!busy;
}
export function buildCharacterLibraryTab(){refreshCharacterLibraryUI();}
export function refreshCharacterLibraryUI(){
    const root=pane();if(!root)return;
    // Only active panes need projection refresh; tab switching refreshes on demand.
    if(!root.classList.contains('nwst-pane-on'))return;
    const scope=captureChatScope();
    if(displayedScopeKey!==chatScopeKey(scope)){
        displayedScopeKey=chatScopeKey(scope);view=null;selected=null;bulkMode=false;bulkIds.clear();filter='';roleFilter='';draft=null;notice='';noticeError=false;busy=null;recovery=null;
    }
    try{
        if(scope&&!readStoredCharacterLibrary(scope.chatId).initialized){
            if(!recovery){startRecovery(scope);return;}
            if(recovery.pending){notice='Initializing Character Library from existing chat data…';noticeError=false;}
            else{notice=describeReadError(recovery.error??new Error('Initialization did not persist.'));noticeError=true;}
            view=null;draft=null;selected=null;render();return;
        }
        // A later normal migration may have succeeded while a recovery was pending/failed.
        if(recovery){recovery=null;notice='';noticeError=false;}
        const next=readView();if(!draft&&view&&chatScopeKey(next.scope)===chatScopeKey(view.scope)&&root.querySelector('.nwst-cl-profile-card')?.contains(document.activeElement)&&document.activeElement?.matches('input,select')&&next.signature!==view.signature&&!busy){message('Data changed. Finish editing to review the latest data.',true);return;}if(draft&&view&&chatScopeKey(next.scope)===chatScopeKey(view.scope)){
        if(draft.fieldEdit?!draft.fieldEdit(next):next.signature!==draft.v.signature)message('Data changed. Cancel and reopen this editor before saving.',true);
        view=next;return; // Preserve unsaved controls and focus.
    }
    if(view&&view.signature===next.signature&&chatScopeKey(view.scope)===chatScopeKey(next.scope)&&root.querySelector('.nwst-cl-content')&&!busy&&notice!=='Saving…'){
        // Explicit completion/failure must still replace the editor or restore controls.
        if(!root.querySelector('.nwst-cl-content').inert&&!root.querySelector('.nwst-cl-form')){view=next;return;}
    }
    view=next;render();
    }catch(e){
        view=null;draft=null;selected=null;recovery=null;
        notice=describeReadError(e);noticeError=true;
        console.warn('[NWST] Character Library read failed:',e);render();
    }
}
