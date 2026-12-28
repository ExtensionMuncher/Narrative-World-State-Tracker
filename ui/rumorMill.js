// Independent World State section. All model/author content is inserted as
// text or form values; no dynamic HTML. Opening/filtering never generates.
import { captureChatScope, isChatScopeActive, chatScopeKey } from '../utils.js?v=1.4.6';
import { isEnabled, isPaused, getConnectionProfile, setConnectionProfile } from '../settings.js?v=1.4.6';
import {interpretationKey,interpretationProfiles,generateSecretInterpretation} from '../llm/rumorSecretInterpretation.js?v=1.4.6';
import { getActiveStoryOperation, getStoryOperationEpoch } from '../lib/storyOperationLock.js?v=1.4.6';
import { getAllCommunities } from '../data/communities.js?v=1.4.6';
import { getSettingContextProfiles } from '../data/worldState.js?v=1.4.6';
import { getRumorState, getRumorControls, getRumorProfile, getVisibleRumors, seedRumor, changeRumor,
    updateRumorControls, changeRumorExclusion, clearRumorSuppression, captureRumorSecretEditor, setRumorSecretPermission, captureRumorPermissions, isSecretDependent, isRumorSuppressed } from '../data/rumorMill.js?v=1.4.6';
import { captureRumorSources } from '../data/rumorSources.js?v=1.4.6';
import { runRumorMaintenance, getRumorMaintenanceStatus, cancelRumorMaintenance } from '../llm/rumorMaintenance.js?v=1.4.6';

const sessions=new WeakMap();
const scopeLabels={ambient:'Ambient',cohort:'Cohort',community:'Community',standalone:'Standalone'};
const truthLabels={unknown:'Unknown',partial:'Partially accurate',accurate:'Accurate',false:'False',debunked:'Debunked'};
const persistenceLabels={short_lived:'Short-lived',sustained:'Sustained',entrenched:'Entrenched'};
const originLabels={canonical_delta:'Processed world evidence',ambient_setting:'Ambient speculation',simulated_spread:'Simulated circulation',sanitized_secret:'Restricted hint',user_seed:'Custom rumor'};
const statusLabels={queued:'Preparing request…',requesting:'Queued or generating…',cancelling:'Cancellation requested; an already sent request may still bill. Waiting for it to settle…',cancelled:'Cancelled before semantic commit.',changed:'Rumor changes saved.',quiet:'Quiet — no rumor changes needed.',failed:'Request or save failed. Refresh before retrying.','save-uncertain':'Save outcome uncertain. Inspect saved state before retrying.',stale:'Discarded: story or data changed.',inactive:'NWST is disabled, paused, or a story operation is running.',disabled:'Rumor Mill is disabled.',busy:'A rumor request is already in progress.','not-eligible':'No eligible request (sources, visibility, or budget).',capacity:'Rumor capacity or protected history exceeds the request budget. Export your data and review retained records or suppressions before retrying.','missing-profile':'Configure a Planning connection profile in NWST Settings.','provider-error':'Planning request returned an error or no usable response.',chronology:'Chronology is inconsistent; restore or rebase first.'};
const el=(tag,text='',cls='')=>{const n=document.createElement(tag);if(text)n.textContent=text;if(cls)n.className=cls;return n;};
const button=(text,action,disabled=false)=>{const n=el('button',text,'menu_button nwst-btn');n.type='button';n.disabled=disabled;n.onclick=action;return n;};
function select(options,value){
    const n=el('select','','text_pole');
    for(const [v,label] of options){const o=el('option',label);o.value=v;n.append(o);}
    n.value=value;return n;
}
function field(parent,label,input){const checkbox=input.type==='checkbox';const l=el('label','',checkbox?'nwst-setting-row nwst-rumor-field nwst-rumor-check':'nwst-rumor-field');l.append(el('span',label,checkbox?'nwst-setting-label':'nwst-rumor-meta'),input);parent.append(l);return input;}
function input(tag,value,type,max){const n=el(tag,'','text_pole');if(type)n.type=type;n.value=value??'';if(max)n.maxLength=max;return n;}
const qual=n=>n<35?'Low':n<70?'Moderate':'High';
const busyStatus=s=>['queued','requesting','cancelling'].includes(s);
function signature(chatId){return JSON.stringify([getRumorState(chatId),getRumorControls(chatId),getRumorProfile(chatId)]);}
function context(scope){
    const id=scope.chatId, profile=getRumorProfile(id), stamp=signature(id), epoch=getStoryOperationEpoch(id);
    return {id,profile,validate:()=>isChatScopeActive(scope)&&getRumorProfile(id)===profile&&getStoryOperationEpoch(id)===epoch&&signature(id)===stamp};
}
function session(root,scope){
    const key=chatScopeKey(scope), profile=scope?getRumorProfile(scope.chatId):null;
    let s=sessions.get(root);
    if(!s||s.key!==key||s.profile!==profile){
        const notice=s?.draft?'Unsaved draft cleared because the chat or setting changed.':'';
        root.replaceChildren();s={key,profile,scope,scopeFilter:'all',view:'circulating',history:false,manageOpen:false,expanded:new Set(),draft:null,notice,busy:false};
        sessions.set(root,s);
    }
    return s;
}
function current(root,s){return root.isConnected&&sessions.get(root)===s&&isChatScopeActive(s.scope)&&getRumorProfile(s.scope.chatId)===s.profile;}
function notice(root,s,msg){if(current(root,s)){s.notice=msg;root.querySelector('.nwst-rumor-notice')?.replaceChildren(document.createTextNode(msg));}}
async function save(root,s,task,{close=false,success='Saved.'}={}){
    if(!current(root,s)||s.busy)return;
    s.busy=true;notice(root,s,'Saving…');
    try{await task();if(current(root,s)){if(close)s.draft=null;s.notice=success;}}
    catch(error){notice(root,s,error?.code==='NWST_PERSISTENCE_UNCERTAIN'?'Save result uncertain. Refresh and inspect saved data before retrying.':String(error?.message||'Save failed.').slice(0,300));}
    finally{s.busy=false;if(current(root,s)){if(root.id==='nwst-rumor-secret-editor')refreshRumorSecretEditor(root);else refreshRumorMillUI(root);}}
}
function startDraft(root,s,render){s.draft=render;refreshRumorMillUI(root);}
function closeDraft(root,s){s.draft=null;s.dependentDraft=false;refreshRumorMillUI(root);}
function renderDraft(root,s,container){
    if(!s.draft)return;
    // Keep the actual nodes, preserving typing, focus and selections through refresh.
    container.append(s.draft);
}
function editor(root,s,record){
    if(!current(root,s)||s.draft)return;
    if(record&&!getVisibleRumors(getRumorState(s.scope.chatId),getRumorControls(s.scope.chatId),s.profile,s.permissionCapture?.isCurrent()?s.permissionCapture.valid:[]).some(r=>JSON.stringify(r)===JSON.stringify(record))){
        notice(root,s,'Rumor changed. Reopen the editor.');return;
    }
    const ctx=context(s.scope), form=el('form','','nwst-card nwst-rumor-card');
    form.append(el('div',record?'Edit rumor':'Add rumor','nwst-lbl'));
    const claim=field(form,'Claim',input('input',record?.claim,'text',240));claim.required=true;
    const summary=field(form,'Summary (optional for seed)',input('textarea',record?.summary,null,900));summary.rows=3;summary.required=!!record;
    const scope=field(form,'Scope',select(Object.entries(scopeLabels),record?.scope||'ambient'));
    const audience=field(form,'Audience',input('input',record?.audienceLabel||'General population','text',120));audience.required=true;
    const location=field(form,'Location (optional)',input('input',record?.locationLabel,'text',120));
    const groups=field(form,'Communities (optional except Community scope)',select(getAllCommunities(ctx.id).map(c=>[String(c.id),c.name]),''));
    groups.multiple=true;groups.size=3;for(const o of groups.options)o.selected=record?.communityIds.includes(o.value)||false;
    const advanced=el('details');advanced.append(el('summary','Advanced'));
    const truth=field(advanced,'Truth',select(Object.entries(truthLabels),record?.truth||'unknown'));
    const persistence=field(advanced,'Persistence',select(Object.entries(persistenceLabels),record?.persistence||'sustained'));
    const heat=field(advanced,'Heat (0–100)',input('input',record?.heat??40,'number'));
    const credibility=field(advanced,'Credibility (0–100)',input('input',record?.credibility??30,'number'));
    for(const n of [heat,credibility]){n.min=0;n.max=100;n.step='any';n.required=true;}
    if(record)form.append(advanced);
    const actions=el('div','','nwst-btn-row');actions.append(button('Save',()=>form.requestSubmit()),button('Cancel',()=>closeDraft(root,s)));form.append(actions);
    form.onsubmit=e=>{e.preventDefault();if(!form.reportValidity())return;
        const patch={claim:claim.value.trim(),summary:summary.value.trim(),scope:scope.value,audienceLabel:audience.value.trim(),locationLabel:location.value.trim(),communityIds:[...groups.selectedOptions].map(o=>o.value)};
        if(!patch.claim||!patch.audienceLabel||record&&!patch.summary){notice(root,s,'Claim, audience and edited summary must not be blank.');return;}
        if(patch.scope==='community'&&!patch.communityIds.length){notice(root,s,'Select at least one existing community.');return;}
        if(record)Object.assign(patch,{truth:truth.value,persistence:persistence.value,heat:Number(heat.value),credibility:Number(credibility.value)});
        save(root,s,()=>record?changeRumor(ctx.id,record.id,'edit',patch,ctx):seedRumor(ctx.id,patch,ctx),{close:true});
    };
    s.dependentDraft=!!record&&isSecretDependent(record);
    startDraft(root,s,form);
}
function controlsEditor(root,s,controls){
    if(!current(root,s)||s.draft)return;
    if(JSON.stringify(getRumorControls(s.scope.chatId))!==JSON.stringify(controls)){notice(root,s,'Settings changed. Reopen the editor.');return;}
    const ctx=context(s.scope),form=el('form','','nwst-card nwst-rumor-card');form.append(el('div','Rumor settings','nwst-lbl'));
    const fields={};
    const group=heading=>{const box=el('div','','nwst-rumor-group');box.append(el('div',heading,'nwst-lbl'));form.append(box);return box;};
    const behaviour=group('Behaviour'),reach=group('Where rumors can appear');
    for(const [key,label] of [['automatic','Automatic maintenance after day advance / time skip'],['strictVisibility','Only use non-secret world info'],['influenceEvents','Allow rumors to influence upcoming Events'],['influenceHI','Allow rumors to influence Hidden Intentions'],['inject','Include unverified background rumors in the main prompt']]){
        const c=el('input');c.type='checkbox';c.checked=controls[key];fields[key]=field(key.startsWith('influence')||key==='inject'?reach:behaviour,label,c);
    }
    const limits=el('div','','nwst-rumor-grid');group('Limits').append(limits);
    for(const [key,label,min,max] of [['ambientIntervalDays','Ambient interval (story days)',1,365],['maxLive','Max active rumors',5,100],['maxArchive','Max archived rumors',10,500],['maxNew','New rumors per request',1,5],['maxOps','Operations per request',1,10]]){
        const n=input('input',controls[key],'number');n.min=min;n.max=max;n.step=1;n.required=true;fields[key]=field(limits,label,n);
    }
    form.append(el('p','Events and Hidden Intentions may consider eligible circulating rumors as optional, unverified background talk. Main-prompt injection is optional and includes only eligible setting-wide talk (up to two rumors). Batch Scan seeds eligible rumors when enabled, even if automatic maintenance is off. Only approved sanitized Secret hints are eligible for generation.', 'nwst-info-box'));
    const actions=el('div','','nwst-btn-row');actions.className='nwst-btn-row nwst-rumor-footer';actions.append(button('Save settings',()=>form.requestSubmit()),button('Cancel',()=>closeDraft(root,s)));form.append(actions);
    form.onsubmit=e=>{e.preventDefault();if(!form.reportValidity())return;const patch=Object.fromEntries(Object.entries(fields).map(([k,v])=>[k,v.type==='checkbox'?v.checked:Number(v.value)]));
        if(patch.maxNew>patch.maxOps){notice(root,s,'New rumors cannot exceed operations per request.');return;}
        save(root,s,()=>updateRumorControls(ctx.id,patch,ctx),{close:true});};
    startDraft(root,s,form);
}
function exclusionsEditor(root,s,controls){
    if(!current(root,s)||s.draft)return;
    const ctx=context(s.scope),box=el('div','','nwst-card nwst-rumor-card');box.append(el('div','Source exclusions','nwst-lbl'));
    box.append(el('p','Exclude an entire processed source category, or inspect eligible excerpts and exclude a specific record. Changes apply to this setting.'));
    const kinds= [['setting','Setting Context'],['day','Current Day'],['condition','World conditions'],['community','Communities'],['notebook','Notebook'],['event','Observed events'],['art','ART observable evidence'],['sanitized_secret','Approved hints']];
    const kind=field(box,'Category',select(kinds,'setting'));
    box.append(button('Exclude category',()=>save(root,s,()=>changeRumorExclusion(ctx.id,{kind:kind.value,key:'',profileId:ctx.profile},false,ctx),{close:true})));
    for(const rule of controls.exclusions.filter(r=>!r.profileId||r.profileId===ctx.profile)){
        const row=el('div','','nwst-btn-row');row.append(el('span',(kinds.find(([k])=>k===rule.kind)?.[1]||rule.kind)+(rule.key?' · '+rule.key:' · all records')),button('Remove',()=>save(root,s,()=>changeRumorExclusion(ctx.id,rule,true,ctx),{close:true})));box.append(row);
    }
    const results=el('div');
    box.append(button('Review eligible excerpts',async()=>{
        if(!current(root,s)||!ctx.validate())return notice(root,s,'Sources changed; reopen settings.');
        results.textContent='Preparing safe excerpts…';
        try{const captured=await captureRumorSources(ctx.id);if(!current(root,s)||s.draft!==box||!ctx.validate()||!captured.isCurrent())return;
            results.replaceChildren();
            for(const r of captured.projection.records.filter(r=>r.kind!=='sanitized_secret')){
                const item=el('div','','nwst-card nwst-rumor-card');item.append(el('p',r.category+': '+r.text),button('Exclude this record',()=>save(root,s,()=>changeRumorExclusion(ctx.id,{kind:r.kind,key:r.key,profileId:ctx.profile},false,{validate:()=>ctx.validate()&&captured.isCurrent()}),{close:true})));results.append(item);
            }
            if(!results.childElementCount)results.textContent='No eligible excerpts.';
        }catch{if(current(root,s)&&s.draft===box)results.textContent='Could not inspect current excerpts.';}
    }),results,button('Close',()=>closeDraft(root,s)));
    startDraft(root,s,box);
}
function deletedEditor(root,s,controls){
    if(!current(root,s)||s.draft)return;
    const ctx=context(s.scope),box=el('div','','nwst-card nwst-rumor-card');box.append(el('div','Deleted rumors','nwst-lbl'),el('p','Clearing a suppression permits future generation or restoration. It does not recreate a deleted record.'));
    const entries=controls.suppressions.filter(t=>t.profileId===ctx.profile);
    for(const t of entries){
        const row=el('div','','nwst-btn-row');
        // Tombstones may originate from imported restricted data: no claim preview.
        row.append(el('span','Deleted on day '+(t.deletedDay??'unknown')+' · '+t.rumorId),
            button('Clear suppression',()=>{if(confirm('Allow this deleted rumor and its prior variants again?'))save(root,s,()=>clearRumorSuppression(ctx.id,t.rumorId,t.profileId,ctx),{close:true});}));
        box.append(row);
    }
    if(!entries.length)box.append(el('p','No deleted rumors for this setting.'));
    box.append(button('Close',()=>closeDraft(root,s)));startDraft(root,s,box);
}
function rumorCard(root,s,r,readOnly){
    const key=JSON.stringify([r.profileId,r.id]),card=el('article','','nwst-community-entry nwst-rumor-entry');
    const heading=el('button','','nwst-community-hdr nwst-rumor-entry-toggle');heading.type='button';
    const title=el('div','','nwst-rumor-entry-title');
    title.append(el('div',r.claim,'nwst-event-title'),el('div',scopeLabels[r.scope]+' · '+r.audienceLabel+(r.locationLabel?' · '+r.locationLabel:''),'nwst-rumor-meta'));
    const arrow=el('span','','nwst-rumor-meta');
    heading.append(title,arrow);
    const body=el('div','','nwst-community-body');
    const sync=()=>{const open=s.expanded.has(key);card.classList.toggle('nwst-open',open);heading.setAttribute('aria-expanded',String(open));arrow.textContent=open?'▾':'▸';};
    heading.onclick=()=>{if(s.expanded.has(key))s.expanded.delete(key);else s.expanded.add(key);sync();};sync();
    body.append(el('div',r.summary,'nwst-rumor-summary'),
        el('div',r.status+' · Heat: '+qual(r.heat)+' · Credibility: '+qual(r.credibility)+' · Truth: '+truthLabels[r.truth],'nwst-rumor-meta'));
    card.append(heading,body);
    const details=el('details');details.append(el('summary','Details and provenance'),
        el('p','Heat '+r.heat.toFixed(1)+' / Credibility '+r.credibility.toFixed(1)+' · '+persistenceLabels[r.persistence]+' · Last evaluated day '+(r.lastEvaluatedDay??'unknown')),
        el('p','Sparked by: '+(originLabels[r.origin.kind]||'Unknown')+(r.origin.note?' — '+r.origin.note:'')+(r.userEdited?' · Author edited':'')));
    const refs=r.origin.refs.map(x=>x.kind+' / '+x.key);if(refs.length)details.append(el('p',refs.join(' · ')));
    for(const p of r.provenance)details.append(el('p','Day '+(p.day??'unknown')+' · '+p.kind+' · '+p.note+(p.refs.length?' · '+p.refs.map(x=>x.kind+' / '+x.key).join(', '):'')));
    body.append(details);
    if(!readOnly){
        const ctx=context(s.scope),actions=el('div','','nwst-btn-row');
        const action=(name,op)=>button(name,()=>{if(op==='delete'&&!confirm('Delete this rumor? Its ID and claim variants will be suppressed, including across rewind.'))return;
            save(root,s,()=>changeRumor(ctx.id,r.id,op,{},ctx));},s.busy);
        actions.append(button('Edit',()=>editor(root,s,r),s.busy),action(r.pinned?'Unpin':'Pin','pin'),action(r.locked?'Unlock':'Lock','lock'),
            action(r.archivedBy?'Restore':'Archive',r.archivedBy?'restore':'archive'),action('Delete','delete'));actions.lastElementChild.className='menu_button nwst-btn-danger';body.append(actions);
    }
    return card;
}
export function refreshRumorMillUI(root=document.getElementById('nwst-rumor-container')){
    if(!root)return;const scope=captureChatScope();const s=session(root,scope);
    if(!scope){root.textContent='Open a chat to use Rumor Mill.';return;}
    try{
        const id=scope.chatId, state=getRumorState(id), controls=getRumorControls(id), progress=getRumorMaintenanceStatus(scope);
        const pending=busyStatus(progress?.status), storyBusy=!!getActiveStoryOperation(id);
        const reason=!controls.enabled?'Enable Rumor Mill for this chat.':!isEnabled()?'Turn on NWST using its main enable switch.':isPaused()?'Resume NWST using its Pause/Resume button.':storyBusy?'Wait for the current story operation to finish.':'';
        const blocked=!!reason;
        // Do not render dependent text before a current version check.
        const hasDependent=state.rumors.some(r=>r.profileId===s.profile&&isSecretDependent(r)&&!isRumorSuppressed(r,controls));
        if(s.permissionCapture&&!s.permissionCapture.isCurrent()){s.permissionCapture=null;s.permissionPending=false;}
        if(s.draft&&s.dependentDraft&&!s.permissionCapture){s.draft=null;s.dependentDraft=false;s.notice='Permission changed; the dependent draft was cleared.';}
        if(hasDependent&&!s.permissionCapture&&!s.permissionPending){
            s.permissionPending=true;
            captureRumorPermissions(id).then(c=>{
                if(current(root,s)&&c.isCurrent()){s.permissionCapture=c;s.permissionPending=false;refreshRumorMillUI(root);}
                else s.permissionPending=false;
            }).catch(()=>{s.permissionPending=false;});
        }
        const valid=s.permissionCapture?.valid||[];
        // If an editor is mounted, update status in place instead of replacing
        // the DOM node (and losing the user's draft/focus).
        if(s.draft&&root.contains(s.draft)){
            root.querySelector('.nwst-rumor-status').textContent=reason||progress?.detail||statusLabels[progress?.status]||'';
            if(s.cancelBtn){s.cancelBtn.disabled=!pending||progress?.status==='cancelling';if(pending&&!root.contains(s.cancelBtn))root.querySelector('.nwst-rumor-toolbar')?.append(s.cancelBtn);else if(!pending)s.cancelBtn.remove();}
            return;
        }
        const header=el('div','','nwst-setting-row nwst-rumor-enable-row');
        const toggle=el('label','','nwst-toggle');toggle.htmlFor='nwst-rumor-enabled';
        const enabled=el('input');enabled.type='checkbox';enabled.id='nwst-rumor-enabled';enabled.setAttribute('aria-label','Enable Rumor Mill');enabled.checked=controls.enabled;enabled.disabled=s.busy||!!s.draft||storyBusy;
        toggle.append(enabled,el('span','','nwst-slider'));header.append(el('div','Rumor Mill','nwst-lbl'),toggle);
        enabled.onchange=()=>{
            if(!current(root,s)||!root.contains(enabled)||s.busy||s.draft||getActiveStoryOperation(id)){
                refreshRumorMillUI(root);return;
            }
            const ctx=context(s.scope),value=enabled.checked;
            enabled.disabled=true;generateButton.disabled=true;
            save(root,s,()=>updateRumorControls(id,{enabled:value},ctx),{success:value?'Rumor Mill enabled.':'Rumor Mill disabled.'});
        };
        const toolbar=el('div','','nwst-btn-row nwst-rumor-toolbar');
        const generateButton=button(pending?(progress?.status==='cancelling'?'Cancelling…':'Generating…'):'✦ Generate Rumors',async()=>{
            if(generateButton.disabled||!root.contains(generateButton)||!current(root,s)||s.busy)return;
            // A stale DOM must not bypass the same live conditions used by the engine.
            if(!getRumorControls(id).enabled||!isEnabled()||isPaused()||getActiveStoryOperation(id)||busyStatus(getRumorMaintenanceStatus(s.scope)?.status)){
                refreshRumorMillUI(root);return;
            }
            generateButton.disabled=true;generateButton.textContent='Generating…';
            try{
                const result=await runRumorMaintenance(id,{manual:true,scope:s.scope});
                if(current(root,s)){
                    s.notice=result?.status==='not-eligible'
                        ?'No eligible sources or open rumor slots yet — add/edit world events or add a rumor first.'
                        :(result?.detail||statusLabels[result?.status]||'Request completed.');
                }
            }catch{if(current(root,s))s.notice=statusLabels.failed;}
            finally{if(current(root,s))refreshRumorMillUI(root);}
        },blocked||pending||s.busy||!!s.draft);
        generateButton.id='nwst-rumor-generate';
        generateButton.className='menu_button nwst-btn-regen';
        if(reason)generateButton.title=reason;
        toolbar.append(button('+ Add rumor',()=>editor(root,s,null),s.busy||!!s.draft||storyBusy),generateButton);
        s.cancelBtn=button('Cancel request',()=>{if(current(root,s))cancelRumorMaintenance(scope);},!pending||progress?.status==='cancelling');
        if(pending)toolbar.append(s.cancelBtn);
        const status=el('div',pending?statusLabels[progress?.status]:reason||progress?.detail||statusLabels[progress?.status]||(state.schedules[s.profile]?.lastSuccessfulDay!=null?'Last successful evaluation: day '+state.schedules[s.profile].lastSuccessfulDay+'.':'No evaluation yet.'),'nwst-rumor-status');
        status.setAttribute('role','status');const message=el('div',s.notice===status.textContent?'':s.notice,'nwst-rumor-notice');message.setAttribute('role','status');
        const priorManage=root.querySelector('.nwst-rumor-manage');if(priorManage)s.manageOpen=priorManage.open;
        const manage=el('details','','nwst-rumor-manage');manage.open=s.manageOpen;manage.ontoggle=()=>{if(root.contains(manage))s.manageOpen=manage.open;};
        manage.append(el('summary','Manage rumors'));
        const management=el('div','','nwst-btn-row');
        management.append(button('Settings',()=>controlsEditor(root,s,controls),s.busy||!!s.draft||storyBusy),
            button('Sources',()=>exclusionsEditor(root,s,controls),s.busy||!!s.draft||storyBusy),
            button('Deleted',()=>deletedEditor(root,s,controls),s.busy||!!s.draft||storyBusy));
        manage.append(management);
        const filters=el('div','','nwst-rumor-filters');
        const sf=field(filters,'Scope',select([['all','All'],...Object.entries(scopeLabels)],s.scopeFilter));
        const vf=field(filters,'Show',select([['circulating','Circulating'],['dormant','Dormant'],['archive','Archive'],['all','All states']],s.view));
        const hist=el('input');hist.type='checkbox';hist.checked=s.history;field(manage,'Include other settings (read-only)',hist);
        sf.onchange=()=>{s.scopeFilter=sf.value;refreshRumorMillUI(root);};vf.onchange=()=>{s.view=vf.value;refreshRumorMillUI(root);};hist.onchange=()=>{s.history=hist.checked;refreshRumorMillUI(root);};
        const profiles=getSettingContextProfiles(id).profiles||[];
        const known=new Set([s.profile,...profiles.map(p=>p.id)]);
        const list=el('div');
        const isSafe = s.permissionCapture?.safe ?? (() => true);
        const rows=[...known].filter(p=>p===s.profile||s.history).flatMap(p=>getVisibleRumors(state,controls,p,p===s.profile?valid:[]))
            .filter(r=>!isSecretDependent(r)||[r.claim,r.summary,r.audienceLabel,r.locationLabel,r.origin.note,...r.provenance.map(p=>p.note)].filter(Boolean).every(isSafe))
            .filter(r=>(s.scopeFilter==='all'||r.scope===s.scopeFilter)&&(s.view==='all'||(s.view==='archive'?!!r.archivedBy:s.view==='dormant'?!r.archivedBy&&r.status==='dormant':!r.archivedBy&&r.status!=='dormant')));
        for(const r of rows){if(r.profileId!==s.profile)list.append(el('div','Setting: '+(profiles.find(p=>p.id===r.profileId)?.name||'Inactive setting'),'nwst-rumor-meta'));list.append(rumorCard(root,s,r,r.profileId!==s.profile||!!s.draft));}
        const visibleIds=new Set(getVisibleRumors(state,controls,s.profile,valid)
            .filter(r=>!isSecretDependent(r)||[r.claim,r.summary,r.audienceLabel,r.locationLabel,r.origin.note,...r.provenance.map(p=>p.note)].filter(Boolean).every(isSafe)).map(r=>r.id));
        for(const r of state.rumors.filter(r=>r.profileId===s.profile&&isSecretDependent(r)&&!isRumorSuppressed(r,controls)&&!visibleIds.has(r.id))){
            const card=el('div','','nwst-card nwst-rumor-card');
            card.append(el('p','Restricted rumor — approval missing, invalid, or being checked.'),
                button('Delete restricted rumor',()=>{if(confirm('Permanently delete this restricted rumor?'))save(root,s,()=>changeRumor(id,r.id,'delete',{},context(s.scope)));},s.busy||!!s.draft));
            list.append(card);
        }
        if(!rows.length&&!list.childElementCount)list.append(el('div','Nothing circulating in this view.','nwst-nb-empty'));
        root.replaceChildren(header,el('div',controls.enabled&&controls.inject?'Unverified background talk · Main-prompt injection on.':'Unverified background talk · Main-prompt injection off.','nwst-rumor-meta'),toolbar,status,message,manage);
        renderDraft(root,s,root);root.append(filters,list);
    }catch{root.textContent='Rumor Mill data is unavailable. Check the chat or imported schema.';}
}

// Author-only permission editor in Notebook. Approval is stored but the
// generator receives only a currently approved sanitized hint.
export function refreshRumorSecretEditor(root=document.getElementById('nwst-rumor-secret-editor'),{open=false}={}){
    if(!root)return;const scope=captureChatScope(),s=session(root,scope);if(!scope){root.replaceChildren();return;}
    if(s.draft&&root.contains(s.draft))return;
    try{
        const ctx=context(scope),controls=getRumorControls(ctx.id),captured=captureRumorSecretEditor(ctx.id),choices=captured.choices;
        const valid=()=>ctx.validate()&&captured.isCurrent();
        root.replaceChildren(el('div','Rumor hint permissions','nwst-lbl'),el('p','Author-only. Only the sanitized hint is eligible for generation. Approval is setting-specific and retired when the secret changes.','nwst-rumor-meta'));
        const permissions=Object.values(controls.secretPermissions).filter(p=>p.profileId===ctx.profile);
        // Include orphaned entries so approvals can always be revoked.
        const all=[...choices,...permissions.filter(p=>!choices.some(c=>c.id===p.secretId)).map(p=>({id:p.secretId,title:'Missing secret · '+p.secretId,active:false}))];
        if(!all.length){root.append(el('p','No secrets.'));return;}
        const btn=button('Edit permission',()=>{
            // Opening is not a write: rebuild the view and capture current
            // permissions, choices and validation at draft creation, not at
            // the previous Notebook render. Never reuse a detached button or
            // follow a stale button into another conversation/setting.
            if(!current(root,s)||s.draft||s.busy||!root.contains(btn))return;
            refreshRumorSecretEditor(root,{open:true});
        },s.busy);
        const openDraft=()=>{
            if(!current(root,s)||s.draft||s.busy||!valid())return;
            btn.disabled=true;const box=el('form','','nwst-card nwst-rumor-card');
            const selectSecret=field(box,'Secret',select(all.map(c=>[c.id,c.title+(c.active?'':' (inactive)')]),all[0].id));
            const hint=field(box,'Public cover clue (no spoilers)',input('textarea','',null,240));hint.rows=3;
            const approved=el('div','','nwst-rumor-meta');
            const configured=getConnectionProfile(interpretationKey);
            const profiles=interpretationProfiles();
            const options=[['','Select non-Planner connection'],...profiles.map(p=>[p.id,p.name||p.id])];
            if(configured&&!profiles.some(p=>p.id===configured))options.push([configured,'Unavailable or Planner (blocked)']);
            const connection=field(box,'Interpretation connection (only)',select(options,configured));
            connection.setAttribute('aria-label','Interpretation connection (only)');
            box.append(el('p','Only for Generate Interpretation. Sends the selected secret to this connection; never uses the Planner. Ordinary rumor generation is unchanged.','nwst-rumor-meta'));
            const generateStatus=el('div','','nwst-rumor-meta');
            let generating=false,sequence=0;
            const generate=button('Generate Interpretation',async()=>{
                if(generating||!valid()||!current(root,s)||s.draft!==box)return;
                const secretId=selectSecret.value,oldHint=hint.value,token=++sequence;
                const fresh=()=>current(root,s)&&s.draft===box&&root.contains(box)&&valid()&&!getActiveStoryOperation(ctx.id)&&sequence===token&&selectSecret.value===secretId&&hint.value===oldHint&&getConnectionProfile(interpretationKey)===connection.value;
                generating=true;updateGenerate();generateStatus.textContent='Generating editable draft…';
                try{
                    const result=await generateSecretInterpretation(captured.interpretationSource(secretId),fresh);
                    if(fresh()){hint.value=result;generateStatus.textContent='Draft only — review and approve to save.';}
                }catch(error){if(current(root,s)&&s.draft===box)generateStatus.textContent=String(error?.message||'Generation failed.').slice(0,240);}
                finally{generating=false;updateGenerate();}
            });
            function updateGenerate(){
                generate.disabled=generating||getConnectionProfile(interpretationKey)!==connection.value||!all.find(c=>c.id===selectSecret.value)?.active||!interpretationProfiles().some(p=>p.id===connection.value);
            }
            connection.onchange=()=>{
                if(!current(root,s)||s.draft!==box||!valid())return;
                sequence++;setConnectionProfile(interpretationKey,connection.value);updateGenerate();
                generateStatus.textContent='';
            };
            box.append(generate,generateStatus);
            const saveBtn=button('Approve hint',()=>box.requestSubmit());
            const revoke=button('Revoke approval',()=>save(root,s,()=>setRumorSecretPermission(ctx.id,selectSecret.value,'',false,{validate:valid}),{close:true,success:'Approval revoked.'}));
            const sync=()=>{const p=permissions.find(p=>p.secretId===selectSecret.value);hint.value=p?.approvedHint||'';approved.textContent=p?'Stored approval — version checked before any use.':'Not approved';saveBtn.disabled=!all.find(c=>c.id===selectSecret.value)?.active;revoke.disabled=!p;};
            selectSecret.onchange=()=>{sequence++;sync();updateGenerate();};hint.oninput=()=>{sequence++;};sync();updateGenerate();const actions=el('div','','nwst-btn-row');actions.append(saveBtn,revoke,button('Cancel',()=>{s.draft=null;refreshRumorSecretEditor(root);}));box.append(approved,actions);
            box.onsubmit=e=>{e.preventDefault();if(!box.reportValidity())return;save(root,s,()=>setRumorSecretPermission(ctx.id,selectSecret.value,hint.value,true,{validate:valid}),{close:true,success:'Approval saved.'});};
            s.draft=box;root.append(box);
        };
        root.append(el('div',permissions.length+' stored approval(s).','nwst-rumor-meta'),btn,el('div',s.notice,'nwst-rumor-notice'));
        if(open)openDraft();
    }catch{root.textContent='Rumor hint permissions unavailable.';}
}

if(typeof window!=='undefined')window.nwstRefreshRumorMill=()=>refreshRumorMillUI();
