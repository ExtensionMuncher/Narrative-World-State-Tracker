// CL5: native World State community manager. Membership is a projection of
// the Character Library; legacy text is retained without rewriting consumers.
import { captureChatScope, chatScopeKey, isChatScopeActive } from '../utils.js?v=1.4.7';
import { getStoryOperationEpoch, getActiveStoryOperation } from '../lib/storyOperationLock.js?v=1.4.7';
import { getAllCommunities, addCommunity, updateCommunity, deleteCommunity, findSimilarCommunity, enrollCommunityMembers } from '../data/communities.js?v=1.4.7';
import { readStoredCharacterLibrary } from '../data/storage.js?v=1.4.7';
import { editStoredCharacterLibrary } from '../data/characterLibraryStorage.js?v=1.4.7';
import { readCharacterLibraryAliasProjection } from '../data/characterLibraryReader.js?v=1.4.7';
import { listCharacterProfiles } from '../data/characterLibrary.js?v=1.4.7';
import { communityMembershipViews, communityAutomatic, setCommunityAutomatic, COMMUNITY_TYPES } from '../data/communityMembership.js?v=1.4.7';
import { nameKey, CHARACTER_LIMITS as L } from '../data/characterLibrarySchema.js?v=1.4.7';
const container=()=>document.getElementById('nwst-communities-container');
const el=(tag,cls='',txt='')=>{const n=document.createElement(tag);if(cls)n.className=cls;if(txt)n.textContent=txt;return n;};
const append=(node,...children)=>{node.append(...children);return node;};
const btn=(txt,fn,cls='menu_button nwst-btn')=>{const n=el('button',cls,txt);n.type='button';n.addEventListener('click',fn);return n;};
const actions=(...children)=>append(el('div','nwst-cl-actions'),...children);
const label=(txt,n)=>{n.setAttribute('aria-label',txt);return append(el('label','nwst-cl-field'),el('span','',txt),n);};
const input=(val='',type='text',max=null)=>{const n=el('input','text_pole');n.type=type;n.value=val??'';if(max)n.maxLength=max;return n;};
const textarea=(val='')=>{const n=el('textarea','text_pole');n.rows=6;n.value=val??'';return n;};
const select=(opts,val)=>{const n=el('select','text_pole');for(const [v,t] of opts){const o=el('option','',t);o.value=v;n.append(o);}n.value=val;return n;};
const check=(txt,value)=>{const n=el('input');n.type='checkbox';n.checked=value===true;n.setAttribute('aria-label',txt);return {n,label:append(el('label','nwst-cl-check'),n,el('span','',txt))};};
const safeColor=(value,fallback)=>typeof value==='string'&&CSS.supports('color',value)?value:fallback;
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
let view=null,draft=null,busy=null,needle='',filter='',notice='',error=false,open=new Set(),regen=null;
function readView(){
    const scope=captureChatScope();if(!scope)throw Error('Open a chat first.');
    const id=scope.chatId,communities=getAllCommunities(id),{library,initialized}=readStoredCharacterLibrary(id);
    const projection=readCharacterLibraryAliasProjection(id),profiles=listCharacterProfiles(library,{aliasProjection:projection});
    const epoch=getStoryOperationEpoch(id);
    const membership=communityMembershipViews(library,communities,projection);
    return {id,scope,library,initialized,communities,projection,profiles,epoch,membership,signature:JSON.stringify([library,communities,projection,epoch])};
}
function current(v){try{return isChatScopeActive(v.scope)&&!getActiveStoryOperation(v.id)&&v.epoch===getStoryOperationEpoch(v.id)&&readView().signature===v.signature;}catch{return false;}}
function message(txt,bad=false){notice=txt;error=bad;const n=container()?.querySelector('.nwst-com-notice');if(n){n.textContent=txt;n.classList.toggle('nwst-cl-error',bad);}}
function rebuild(){const root=container();if(!root)return;root.replaceChildren();const n=el('div','nwst-com-notice'+(error?' nwst-cl-error':''),notice);n.setAttribute('role','status');n.setAttribute('aria-live','polite');root.append(n);
    if(!view){root.append(el('div','nwst-nb-empty',notice||'Open a chat first.'));return;}
    const body=el('div','nwst-com-content');root.append(body);
    if(draft)draft.render(body);else renderList(view,body);
    body.inert=!!busy;
}
async function perform(v,operation){
    if(busy)return;if(!current(v)){message('Community or Character Library changed. Cancel and review again.',true);return;}
    const token={scope:v.scope};busy=token;const b=container()?.querySelector('.nwst-com-content');if(b)b.inert=true;message('Saving…');
    try{const result=await operation(()=>current(v));if(isChatScopeActive(v.scope)){draft=null;notice=result?.unchanged?'No eligible unlinked characters. Review aliases or suppression.':'Saved.';error=false;if(result?.id)open.add(result.id);}}
    catch(e){if(isChatScopeActive(v.scope)){notice=e?.code?.startsWith('NWST_CHARACTER_LIBRARY')?e.message:'Save not confirmed. Review current data; reopen the chat if unavailable.';error=true;draft=null;}}
    finally{if(busy===token)busy=null;refreshCommunityPanel(regen,true);if(isChatScopeActive(v.scope)&&typeof window.nwstRefreshTabs==='function')window.nwstRefreshTabs('characters');}
}
function cancel(){draft=null;notice='';error=false;rebuild();}
function confirm(v,txt,fn){draft={v,render:body=>body.append(el('p','',txt),actions(btn('Confirm',()=>perform(v,fn)),btn('Cancel',cancel)))};rebuild();}
function makeEditor(v,c){
    if(!v.initialized){message('Character Library is not initialized. Reopen the chat first.',true);return;}
    draft={v,render:body=>{
        body.append(el('div','nwst-lbl',c?'Edit community':'New community'));
        const form=el('form','nwst-com-form');
        const name=input(c?.name??'','text',160);name.required=true;
        const members=textarea(c?.members??'');members.rows=2;
        const summary=textarea(c?.summary??'');
        const type=select([['','Unspecified'],...COMMUNITY_TYPES.map(x=>[x,x[0].toUpperCase()+x.slice(1)])],c?.communityType??'');
        const lock=check('Lock automatic updates',c?.locked),exclude=check('Exclude from future ambient risk',c?.riskExcluded);
        form.append(label('Community name',name),label('Community type',type),label('Legacy members (comma-separated)',members),el('div','nwst-setting-sub','Original member text remains available to existing NWST systems. Link known profiles below; editing links does not rewrite this text.'),label('Summary',summary),lock.label,exclude.label);
        const original=c?v.membership.get(c.id)?.members??[]:[];
        const entries=new Map();const links=el('div','nwst-com-form');
        function addLink(id,role){
            const profile=v.profiles.find(p=>p.characterId===id);if(!profile||entries.has(id))return;
            const field=input(role,'text',L.shortText);
            const line=el('div','nwst-com-member-edit');
            entries.set(id,{field,line});line.append(el('strong','',profile.displayName),label('Membership role',field),btn('Remove link',()=>{entries.delete(id);line.remove();refreshChoices();}));links.append(line);
        }
        const picker=select([['','Select character']],'');picker.setAttribute('aria-label','Character to link');
        function refreshChoices(){picker.replaceChildren();const empty=el('option','','Select character');empty.value='';picker.append(empty);
            for(const p of v.profiles)if(!entries.has(p.characterId)){const opt=el('option','',p.displayName+' · '+p.characterId.slice(-8));opt.value=p.characterId;picker.append(opt);}}
        for(const m of original)addLink(m.characterId,m.role);
        refreshChoices();
        form.append(el('div','nwst-lbl','Linked characters'),links,picker,btn('Link character',()=>{if(picker.value){addLink(picker.value,'member');refreshChoices();}}));
        const save=btn('Save',()=>{});save.type='submit';form.append(actions(save,btn('Cancel',cancel)));
        if(c)form.append(btn('Delete community',()=>confirm(v,'Delete '+c.name+' and remove its active profile links? Existing historical records are not rewritten.',guard=>deleteCommunity(v.id,c.id,guard)),'menu_button nwst-btn-danger'));
        form.addEventListener('submit',e=>{e.preventDefault();
            const update={};const values={name:name.value.trim(),members:members.value,summary:summary.value,communityType:type.value,locked:lock.n.checked,riskExcluded:exclude.n.checked};
            if(!values.name){message('A community name is required.',true);return;}
            for(const [k,val] of Object.entries(values))if(!c||!same(val,c[k]??(typeof val==='boolean'?false:'')))update[k]=val;
            const prior=new Map(original.map(m=>[m.characterId,m.role]));
            const edits=[];
            for(const [id,entry] of entries){const role=entry.field.value.trim();if(prior.get(id)!==role)edits.push({characterId:id,role});}
            for(const id of prior.keys())if(!entries.has(id))edits.push({characterId:id,role:null});
            if(c&&!Object.keys(update).length&&!edits.length){cancel();return;}
            if(!c&&findSimilarCommunity(v.communities,values.name,values.members)){message('A matching community exists. Open it to edit or link members.',true);return;}
            if(c&&update.name&&v.communities.some(other=>other.id!==c.id&&nameKey(other.name)===nameKey(update.name))){message('A community with that name already exists. Review before editing.',true);return;}
            perform(v,guard=>c?updateCommunity(v.id,c.id,update,guard,{memberEdits:edits}):addCommunity(v.id,update,guard,null,{memberEdits:edits}));
        });body.append(form);
    }};rebuild();
}
// Keep every line, including continuation paragraphs after bullets.
function summaryNode(summary){
    const node=el('div','nwst-community-summary-text');
    if(!summary||!summary.trim()){node.append(el('div','nwst-setting-sub','No summary yet.'));return node;}
    for(const raw of summary.split('\n')){
        if(!raw.trim())continue;
        const line=raw.trim(),bullet=/^[•\-]\s*/u.test(line);
        node.append(el('div',bullet?'nwst-com-bullet':'nwst-com-paragraph',line));
    }
    return node;
}
function renderList(v,body){
    const toggle=check('Automatic community updates',communityAutomatic(v.library));
    const sw=append(el('label','nwst-toggle'),toggle.n,el('span','nwst-slider'));
    body.append(append(el('div','nwst-setting-row'),append(el('div'),el('div','nwst-setting-label','Automatic community updates'),el('div','nwst-setting-sub','Existing scanner cadence; manual editing remains available.')),sw));
    toggle.n.addEventListener('change',()=>{const desired=toggle.n.checked;toggle.n.checked=communityAutomatic(v.library);perform(v,guard=>editStoredCharacterLibrary(v.id,l=>setCommunityAutomatic(l,desired),{expected:v.library,validate:guard}));});
    const search=input(needle,'search');search.placeholder='Search communities or members…';search.setAttribute('aria-label','Search communities');
    const type=select([['','All types'],['unspecified','Unspecified'],...COMMUNITY_TYPES.map(x=>[x,x])],filter);type.setAttribute('aria-label','Filter community type');
    const list=el('div','nwst-com-list');body.append(search,type,list);
    function populate(){
        list.replaceChildren();const q=nameKey(needle);
        const visible=v.communities.filter(c=>(!filter||(c.communityType||'unspecified')===filter)&&(!q||nameKey([c.name,c.members,...(v.membership.get(c.id)?.members??[]).map(m=>m.displayName)].join(' ')).includes(q)));
        if(!visible.length)list.append(el('div','nwst-nb-empty',v.communities.length?'No matching communities.':'No communities yet. Add one below or let the existing scanner identify them.'));
        for(const c of visible){
            const row=el('div','nwst-community-entry nwst-com-entry');row.dataset.communityId=c.id;
            const m=v.membership.get(c.id)??{members:[],unresolved:[]};
            const avatar=el('span','nwst-community-av',c.avatarInitials||'??');avatar.style.backgroundColor=safeColor(c.avatarColors?.bg,'#EEEDFE');avatar.style.color=safeColor(c.avatarColors?.text,'#3C3489');
            const intro=typeof c.summary==='string'?c.summary.trim().split(/\n/)[0]:'';
            const name=append(el('span','nwst-com-name'),el('strong','',c.name||'Unnamed Community'),el('span','nwst-setting-sub',[c.communityType,c.locked?'Locked':'',m.members.length+' linked',m.unresolved.length?m.unresolved.length+' unlinked':''].filter(Boolean).join(' · ')),...(intro?[el('span','nwst-com-preview',intro)]:[]));
            const header=el('div','nwst-community-hdr');const toggle=btn('',()=>{if(open.has(c.id))open.delete(c.id);else open.add(c.id);setOpen();},'nwst-community-toggle nwst-com-toggle');toggle.append(avatar,name,el('span','nwst-community-arrow','▸'));toggle.setAttribute('aria-label','Open '+c.name);
            header.append(toggle,btn('✎',()=>makeEditor(v,c),'menu_button nwst-icon-btn nwst-community-edit-pencil'));header.lastChild.setAttribute('aria-label','Edit '+c.name);
            const detail=el('div','nwst-community-body');detail.append(summaryNode(c.summary));
            detail.append(el('div','nwst-lbl','Linked characters'));
            for(const p of m.members)detail.append(el('div','nwst-com-member',p.displayName+' — '+(p.role||'member')+' ('+p.origin+')'));
            if(!m.members.length)detail.append(el('div','nwst-setting-sub','No linked profiles.'));
            if(m.unresolved.length){
                detail.append(el('div','nwst-lbl','Unlinked characters'),el('div','nwst-com-paragraph',m.unresolved.join(', ')));
                if(m.actionable?.length)detail.append(actions(btn('Link named members',()=>perform(v,guard=>enrollCommunityMembers(v.id,c.id,guard)))));
            }
            if(m.confirmable?.length)detail.append(actions(btn('Identify named members…',()=>{
                const selected=new Set();
                draft={v,render:body=>{
                    body.append(el('div','nwst-lbl','Select individual characters'),el('p','','Select only distinct people, not groups or background roles.'));
                    for(const n of m.confirmable){const item=check(n,selected.has(n));item.n.addEventListener('change',()=>{if(item.n.checked)selected.add(n);else selected.delete(n);});body.append(item.label);}
                    body.append(actions(btn('Link selected',()=>{if(selected.size)perform(v,guard=>enrollCommunityMembers(v.id,c.id,guard,[...selected]));else message('Select at least one individual.',true);}),btn('Cancel',cancel)));
                }};rebuild();
            })));
            if(c.members)detail.append(el('div','nwst-lbl','Original member text'),el('div','nwst-com-paragraph',c.members));
            detail.append(actions(btn(c.locked?'Unlock':'Lock',()=>perform(v,guard=>updateCommunity(v.id,c.id,{locked:!c.locked},guard))),btn('↺ Regen',()=>regen?.(c.id),'menu_button nwst-btn-regen nwst-community-regen')));
            row.append(header,detail);list.append(row);
            function setOpen(){const expanded=open.has(c.id);row.classList.toggle('nwst-open',expanded);toggle.setAttribute('aria-expanded',String(expanded));toggle.querySelector('.nwst-community-arrow').textContent=expanded?'▾':'▸';}
            setOpen();
        }
    }
    search.addEventListener('input',()=>{needle=search.value;populate();});type.addEventListener('change',()=>{filter=type.value;populate();});populate();
}
export function openNewCommunity(){if(view&&!busy)makeEditor(view,null);}
export function refreshCommunityPanel(regenerate,force=false){
    const root=container();if(!root)return;regen=regenerate;
    const scope=captureChatScope();if(view&&chatScopeKey(view.scope)!==chatScopeKey(scope)){view=null;draft=null;busy=null;needle='';filter='';open=new Set();notice='';error=false;}
    try{const next=readView();
        if(draft&&!force){if(next.signature!==draft.v.signature)message('Community or Character Library changed. Cancel and review again.',true);view=next;return;}
        if(!force&&view?.signature===next.signature&&root.querySelector('.nwst-com-content')){view=next;return;}
        view=next;rebuild();
    }catch(e){view=null;draft=null;notice='Communities unavailable. Open or reopen the chat and try again.';error=true;rebuild();}
}
