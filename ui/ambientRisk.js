import {populateNarrationProfileSelect,syncNarrationProfileSelects,wireNarrationNoThink} from './ambientRiskConnection.js?v=1.4.7';
import {extractRecoveredRiskResponse,parseRiskProfileResponse,prepareGeneratedRiskProfile,parseRiskExpansionResponse,applyRiskExpansion,isRiskExpansionResponse,isExtremeRiskCategory,buildRiskExpansionRequest} from '../llm/ambientRiskProfileContract.js?v=1.4.7';
import {formatIncidentNarrative} from '../data/ambientRiskNarrative.js?v=1.4.7';
import {genrePool,genreLabels,presetOptions,presetName,isGeneratedPreset,isUserPreset,generatedPresetCount,GENERATED_PRESET_LIMIT} from '../data/ambientRiskPresets.js?v=1.4.7';
// Native World State section. Draft changes are local until explicit save.
import {captureChatScope,isChatScopeActive,chatScopeKey} from '../utils.js?v=1.4.7';
import {getStoryOperationEpoch} from '../lib/storyOperationLock.js?v=1.4.7';
import {readAmbientRiskPanel,readHistoricalRiskCategoryIds,configureAmbientRisk,decideAmbientIncident,decideAmbientThreat,setAmbientRiskRumorDisclosure} from '../data/ambientRiskStorage.js?v=1.4.7';
import {CATEGORY_TYPES,SCOPES,SEVERITIES,LIMITS,GENERATED_PROFILE_LIMITS,THREAT_KINDS,THREAT_LIFECYCLES,THREAT_TEMPLATE_LIMIT,createControls,makeCategory,normalizeControls,isActiveIncident} from '../data/ambientRiskSchema.js?v=1.4.7';
import {selectAmbientRiskDelivery} from '../data/ambientRiskDelivery.js?v=1.4.7';
import {threatLabel} from '../data/ambientRiskThreats.js?v=1.4.7';
import {activeRiskPreset,switchRiskPreset,createGeneratedRiskPreset,createManualRiskPreset,renameRiskPreset,deleteGeneratedRiskPreset,riskOdds,approvalReason,groupRiskExclusions} from '../data/ambientRiskActions.js?v=1.4.7';
const sessions=new WeakMap();
const el=(tag,text='',cls='')=>{const n=document.createElement(tag);if(text)n.textContent=text;if(cls)n.className=cls;return n;};
const button=(text,fn,disabled=false)=>{const b=el('button',text,'menu_button nwst-btn');b.type='button';b.disabled=disabled;b.onclick=fn;return b;};
const row=(...children)=>{const n=el('div','','nwst-btn-row');n.append(...children);return n;};
const note=t=>el('p',t,'nwst-setting-sub');
const title=t=>el('div',t,'nwst-lbl');
const scopeLabel={background:'Unnamed background individuals',npc:'Named NPC',pc:'Player proximity',organization:'Organization'};
const outcomeLabel={none:'Attempt unsuccessful',unresolved:'Unresolved encounter opportunity',consequence:'Consequence',recoverableInjury:'Recoverable injury',permanentInjury:'Permanent injury',death:'Death'};
const pct=n=>(100*n).toLocaleString(undefined,{maximumFractionDigits:2})+'%';
const categoryLabel=c=>(isExtremeRiskCategory(c)?'Rare extreme — ':'')+CATEGORY_TYPES[c.type].label+(genrePool(c.presetGenre,c.type).length?' · '+genreLabels[c.presetGenre]:'')+(c.categoryId.startsWith('custom_')?' (custom '+c.categoryId.slice(-5)+')':'');
const cap=s=>s.charAt(0).toUpperCase()+s.slice(1);
function select(options,value){const n=el('select','','text_pole');for(const [v,t] of options){const o=el('option',t);o.value=v;n.append(o);}n.value=value;return n;}
function field(parent,label,input){const n=el('label','','nwst-cl-field'+(input.type==='checkbox'?' nwst-cl-check':''));n.append(el('span',label,'nwst-setting-label'),input);parent.append(n);return input;}
function check(parent,label,obj,key){const n=el('input');n.type='checkbox';n.checked=obj[key];n.onchange=()=>obj[key]=n.checked;field(parent,label,n);return n;}
function num(parent,label,obj,key,min,max,step='any',factor=1){const n=el('input','','text_pole');n.type='number';n.min=min;n.max=max;n.step=step;n.required=true;n.value=obj[key]*factor;n.oninput=()=>obj[key]=n.valueAsNumber/factor;return field(parent,label,n);}
function chooser(parent,label,obj,key,options){const n=field(parent,label,select(options,obj[key]));n.onchange=()=>obj[key]=n.value;return n;}
const group=(cls,...children)=>{const n=el('div','',cls);n.append(...children);return n;};
const section=(parent,heading)=>{const n=group('nwst-art-group');if(heading)n.append(title(heading));parent.append(n);return n;};
function details(parent,label){const d=el('details');d.append(el('summary',label));parent.append(d);return d;}
const current=(root,s)=>root.isConnected&&sessions.get(root)===s&&isChatScopeActive(s.scope);
function report(root,s,text){s.notice=text;root.querySelector('.nwst-art-notice')?.replaceChildren(document.createTextNode(text));}
function capture(s){const epoch=getStoryOperationEpoch(s.scope.chatId);return ()=>isChatScopeActive(s.scope)&&getStoryOperationEpoch(s.scope.chatId)===epoch;}
async function save(root,s,task,close=false){
    if(!current(root,s)||s.busy)return;
    s.busy=true;report(root,s,'Saving…');refreshAmbientRiskUI(root);
    try{await task();if(current(root,s)){if(close)s.draft=null;s.notice='Saved.';}}
    catch(e){if(current(root,s))s.notice=e?.code==='NWST_PERSISTENCE_UNCERTAIN'?'Save result uncertain. Reopen the chat before retrying.':String(e?.message||'Save failed.');}
    finally{s.busy=false;if(current(root,s))refreshAmbientRiskUI(root);}
}
function names(view,r){return r.scope==='background'?'Unnamed civilian':r.scope==='organization'?view.communities.find(c=>c.communityId===r.targetId)?.label??'Unavailable organization':r.targetId?view.profiles.find(p=>p.characterId===r.targetId)?.displayName??'Unavailable character':'Player proximity';}
function settings(root,s,view){
    const c=view.bundle?.controls??createControls('0'.repeat(32));
    const draft=structuredClone(view.bundle?c:switchRiskPreset(c,'modern')),valid=capture(s),revision=view.bundle?.controls.revision??null;
    const form=el('form','','nwst-art-form');
    const body=el('div');form.append(body);
    const odds=section(body,'Odds and safety');
    const chanceInput=num(odds,'Daily incident chance (%)',draft,'masterChance',0,100,'any',100);
    odds.append(note('Category weights set relative frequency, not additional daily rolls.'));
    draft.llmNarrationEnabled??=false;check(odds,'Allow LLM narration',draft,'llmNarrationEnabled');
    const narrationProfile=field(odds,'Narration connection profile override',select([], ''));
    narrationProfile.id='nwst-art-narration-profile';
    populateNarrationProfileSelect(narrationProfile);
    odds.append(note('Global connection setting, saved immediately. Use Planning LLM to inherit the Planning profile. The narration checkbox is saved with this chat’s ART settings.'));
    narrationProfile.onchange=async()=>{
        const chosen=narrationProfile.value;
        try{
            const {setConnectionProfile}=await import('../settings.js?v=1.4.7');
            if(!current(root,s)||s.draft!==form||s.busy)return;
            const profiles=globalThis.SillyTavern?.getContext?.()?.extensionSettings?.connectionManager?.profiles||[];
            if(chosen!=='__planning__'&&!profiles.some(p=>p.id===chosen||p.name===chosen))throw Error('Narration profile is unavailable.');
            setConnectionProfile('ambientRiskNarrationLLM',chosen);
            syncNarrationProfileSelects();
        }catch(error){
            if(current(root,s)&&s.draft===form){populateNarrationProfileSelect(narrationProfile);report(root,s,error?.message||'Could not save narration profile.');}
        }
    };
    const noThink=group('nwst-art-grid');
    noThink.id='nwst-art-narration-nothink';
    odds.append(title('Narration no-think (per profile)'),noThink,note('Soft appends /no_think; Hard also sends API thinking parameters. Shared with other roles using the same profile; saved immediately.'));
    wireNarrationNoThink(noThink,()=>current(root,s)&&s.draft===form&&!s.busy);
    check(odds,'Allow background permanent injury',draft,'allowBackgroundPermanentInjury');check(odds,'Allow background deaths',draft,'allowBackgroundDeath');check(odds,'Allow named character permanent injury',draft,'allowPermanentInjury');check(odds,'Allow named character death',draft,'allowDeath');check(odds,'Allow PC offscreen harm',draft,'pcOffscreen');
    odds.append(note('Unnamed background casualties occur automatically when permitted. Named character irreversible outcomes require approval. Individual risk permissions are managed in Character Library.'));
    const advancedBox=details(odds,'Advanced settings'),advanced=group('nwst-art-grid');advancedBox.append(advanced);
    for(const scope of SCOPES)num(advanced,scopeLabel[scope]+' weight',draft.scopeWeights,scope,0,1000000);
    num(advanced,'Maximum incidents per time skip',draft,'skipCap',0,10,1);
    num(advanced,'Recent target interval (days)',draft,'recentDays',0,30,1);
    num(advanced,'Recent target weight multiplier',draft,'recentMultiplier',0,1);
    const profileGroup=section(body,'Risk profile'),pickers=el('div');profileGroup.append(pickers);
    const preset=field(pickers,'Risk profile',select(presetOptions(draft),activeRiskPreset(draft)));preset.id='nwst-art-preset';
    pickers.append(note('Select a profile to switch its event set. Save settings to commit.'));
    const deletePreset=button('Delete preset',()=>{
        if(!current(root,s)||s.draft!==form||s.busy||generation?.pending)return;
        try{
            const next=deleteGeneratedRiskPreset(draft,{incidents:view.bundle?.state.incidents??[],threats:view.bundle?.state.threats??[],historicalCategoryIds:readHistoricalRiskCategoryIds(s.scope.chatId)});
            draft.activePreset=next.activePreset;draft.presetProfiles=next.presetProfiles;draft.categories=next.categories;draft.retiredCategories=next.retiredCategories;draft.characterExclusions=next.characterExclusions;draft.presetLabels=next.presetLabels??{};
            refreshPresetPicker();repaintCategories();repaintExclusions();report(root,s,'Preset removed from draft. Save settings to commit.');
        }catch(e){report(root,s,e.message);}
    });
    async function editPresetName(create){
        const selected=activeRiskPreset(draft);
        const stillHere=()=>current(root,s)&&s.draft===form&&!s.busy&&!generation?.pending&&valid()&&activeRiskPreset(draft)===selected&&(readAmbientRiskPanel(s.scope.chatId).bundle?.controls.revision??null)===revision;
        try{
            if(!stillHere())throw Error('Story or settings changed. Cancel and reopen settings.');
            if(create&&generatedPresetCount(draft)>=GENERATED_PRESET_LIMIT)throw Error('Preset limit reached. Delete a user-created preset first.');
            const ctx=globalThis.SillyTavern?.getContext?.();
            if(!ctx?.callGenericPopup||ctx.POPUP_TYPE?.INPUT===undefined)throw Error('Native input popup unavailable.');
            const value=await ctx.callGenericPopup(create?'Name the new preset':'Rename preset',ctx.POPUP_TYPE.INPUT,create?'':presetName(selected,draft),{okButton:create?'Create':'Rename',cancelButton:'Cancel'});
            if(typeof value!=='string')return;
            if(!stillHere())throw Error('Story or settings changed. Preset not changed.');
            const next=create?createManualRiskPreset(draft,value):renameRiskPreset(draft,value);
            draft.activePreset=next.activePreset;draft.presetProfiles=next.presetProfiles;draft.categories=next.categories;draft.presetLabels=next.presetLabels;
            refreshPresetPicker();repaintCategories();repaintExclusions();
            report(root,s,(create?'Preset created with an empty event set. Add categories.':'Preset renamed.')+' Save settings to commit.');
        }catch(e){if(current(root,s)&&s.draft===form)report(root,s,e.message);}
    }
    pickers.append(row(button('Create preset',()=>editPresetName(true)),button('Rename preset',()=>editPresetName(false)),deletePreset));
    function refreshPresetPicker(){
        preset.replaceChildren();
        for(const [value,label] of presetOptions(draft)){const option=el('option',label);option.value=value;preset.append(option);}
        preset.value=activeRiskPreset(draft);deletePreset.hidden=!isUserPreset(preset.value);
    }
    refreshPresetPicker();
    const editableMembership=()=>isUserPreset(activeRiskPreset(draft));
    const categories=el('div','','nwst-art-group'), exclusions=el('div','','nwst-art-group');categories.id='nwst-art-active-categories';
    let generation=null,generatedGuard=null;
    const abandon=()=>{if(generation?.pending)generation.controller.abort();generation=null;};
    const repaintExclusions=()=>{
        exclusions.replaceChildren(title('Character category exclusions'));
        const profile=field(exclusions,'Character',select(view.profiles.map(p=>[p.characterId,p.displayName]),view.profiles[0]?.characterId??''));
        const category=field(exclusions,'Category',select(draft.categories.map(c=>[c.categoryId,categoryLabel(c)]),draft.categories[0]?.categoryId??''));
        const activeIds=new Set(draft.categories.map(c=>c.categoryId));
        const groups=groupRiskExclusions(draft.characterExclusions.filter(x=>activeIds.has(x.categoryId)),view.redirects);
        exclusions.append(button('Exclude character from category',()=>{if(!profile.value||!category.value)return;if(!groups.some(x=>x.characterId===profile.value&&x.categoryId===category.value))draft.characterExclusions.push({characterId:profile.value,categoryId:category.value});repaintExclusions();},!view.profiles.length||!draft.categories.length));
        for(const x of groups){const name=view.profiles.find(p=>p.characterId===x.characterId)?.displayName??'Unavailable character';const cat=draft.categories.find(c=>c.categoryId===x.categoryId);const n=el('div','','nwst-setting-row nwst-art-wrap');n.append(el('span',name+' — '+(cat?categoryLabel(cat):x.categoryId)),button('Remove exclusion',()=>{draft.characterExclusions=draft.characterExclusions.filter(e=>e.categoryId!==x.categoryId||!x.sourceIds.includes(e.characterId));repaintExclusions();}));exclusions.append(n);}
    };
    const repaintCategories=()=>{
        categories.replaceChildren(title('Categories'));
        const flavors=draft.categories.filter(c=>genrePool(c.presetGenre,c.type).length);
        if(flavors.length){
            const poolView=details(categories,'Genre event pools ('+flavors.reduce((n,c)=>n+genrePool(c.presetGenre,c.type).length,0)+' variants)');
            poolView.open=false;
            for(const c of flavors)poolView.append(note(categoryLabel(c)+': '+genrePool(c.presetGenre,c.type).map(e=>e.label).join(' · ')));
        }
        for(const cat of draft.categories){
            const generated=isGeneratedPreset(activeRiskPreset(draft));
            const heading=(cat.displayLabel&&String(cat.displayLabel).trim())||categoryLabel(cat);
            const variantCount=Array.isArray(cat.eventNames)?cat.eventNames.length:0;
            const d=details(categories,variantCount?heading+' ('+variantCount+' variants)':heading);
            if(Array.isArray(cat.eventNames)&&cat.eventNames.length){
                const vBox=group('nwst-art-group');
                vBox.append(title('Event variants ('+cat.eventNames.length+')'));
                const list=el('div','','nwst-art-variants');
                cat.eventNames.forEach((name,idx)=>{
                    const vRow=el('div','','nwst-setting-row nwst-art-wrap');
                    const input=el('input','','text_pole');input.type='text';input.value=name;input.maxLength=100;
                    input.onchange=()=>{const next=input.value.trim();if(next)cat.eventNames[idx]=next;};
                    vRow.append(input,button('Remove',()=>{cat.eventNames.splice(idx,1);repaintCategories();}));
                    list.append(vRow);
                });
                vBox.append(list);
                vBox.append(button('Add variant',()=>{if(cat.eventNames.length>=GENERATED_PROFILE_LIMITS.eventNames)return;cat.eventNames.push('New event variant');repaintCategories();}));
                d.append(vBox);
            }
            if(generated&&heading!==categoryLabel(cat))d.append(note('Risk type: '+CATEGORY_TYPES[cat.type].label));
            const events=genrePool(cat.presetGenre,cat.type);
            if(events.length)d.append(note('Preset events: '+events.map(e=>e.label).join(' · ')));
            if(cat.scenarioHint)d.append(note('Context: '+cat.scenarioHint));
            if(cat.backgroundRole||cat.backgroundRoles?.length)d.append(note('Background roles: '+[...(cat.backgroundRole?[cat.backgroundRole]:[]),...(cat.backgroundRoles??[])].join(' · ')));
            const flags=group('nwst-art-grid'),basics=group('nwst-art-grid');d.append(flags,basics);
            check(flags,'Enabled',cat,'enabled');check(flags,'Excluded',cat,'excluded');
            num(basics,'Relative weight',cat,'weight',0,1000000);
            chooser(basics,'Severity limit',cat,'severityLimit',SEVERITIES.map(k=>[k,cap(k)]));
            const a=details(d,'Advanced category settings');
            const weights=group('nwst-art-grid');a.append(weights);
            for(const k of SEVERITIES)num(weights,cap(k)+' severity weight',cat.severityWeights,k,0,1000000);
            const meta=CATEGORY_TYPES[cat.type];
            if(meta.attempt)num(a,'Conditional success (%)',cat,'success',0,100,'any',100);
            const scopes=el('fieldset');scopes.append(el('legend','Eligible scopes'));
            for(const k of meta.scopes){const o={checked:cat.scopes.includes(k)};const n=check(scopes,scopeLabel[k],o,'checked');n.onchange=()=>{cat.scopes=n.checked?[...new Set([...cat.scopes,k])]:cat.scopes.filter(x=>x!==k);};}
            a.append(scopes);
            const outcomes=el('fieldset');outcomes.append(el('legend','Allowed outcomes'));
            for(const k of meta.injury?['consequence','recoverableInjury','permanentInjury','death']:['consequence']){const o={checked:cat.outcomes.includes(k)};const n=check(outcomes,outcomeLabel[k],o,'checked');n.onchange=()=>{cat.outcomes=n.checked?[...new Set([...cat.outcomes,k])]:cat.outcomes.filter(x=>x!==k);};}
            a.append(outcomes);check(a,'Temporary fluctuations',cat.fluctuation,'enabled');num(a,'Fluctuation start chance (%)',cat.fluctuation,'chance',0,100,'any',100);
            const ranges=group('nwst-art-grid');a.append(ranges);
            num(ranges,'Minimum duration (days)',cat.fluctuation,'minDays',2,14,1);num(ranges,'Maximum duration (days)',cat.fluctuation,'maxDays',2,14,1);
            num(ranges,'Minimum multiplier',cat.fluctuation,'minMultiplier',.25,1);num(ranges,'Maximum multiplier',cat.fluctuation,'maxMultiplier',1,3);
            const templates=details(d,'Persistent threat templates');
            templates.append(note('Enabled templates can start a threat after a qualifying accepted incident. Existing threat windows retain their original settings.'));
            const drawTemplates=()=>{
                templates.replaceChildren(el('summary','Persistent threat templates'),note('Enabled templates can start a threat after a qualifying accepted incident. Existing threat windows retain their original settings.'));
                for(const t of cat.threatTemplates??[]){
                    const section=el('fieldset');section.append(el('legend',t.kind==='cluster'?'Incident cluster':'Recurring source'));
                    if(t.needsReview){section.append(note('Lifecycle classification missing or invalid. Defaults to self-limiting; confirm before enabling.'));section.append(button('Confirm lifecycle',()=>{t.needsReview=false;drawTemplates();}));}
                    const lifecycle=chooser(section,'Lifecycle',t,'lifecycleType',THREAT_LIFECYCLES.map(k=>[k,k==='selfLimiting'?'Self-limiting':'Resolution-dependent']));
                    lifecycle.disabled=t.needsReview;
                    const enabled=check(section,'Enable template',t,'enabled');enabled.disabled=t.needsReview;
                    num(section,'Duration (days)',t,'durationDays',3,30,1);num(section,'Weight multiplier',t,'multiplier',1.25,2);
                    num(section,'Start chance (%)',t,'startChance',0,10,'any',100);
                    section.append(button('Remove template',()=>{cat.threatTemplates=cat.threatTemplates.filter(x=>x!==t);drawTemplates();}));
                    templates.append(section);
                }
                const kinds=THREAT_KINDS.filter(k=>!(cat.threatTemplates??[]).some(t=>t.kind===k));
                const kind=field(templates,'Template kind',select(kinds.map(k=>[k,k==='cluster'?'Incident cluster':'Recurring source']),kinds[0]??''));
                templates.append(button('Add template',()=>{if(!kinds.includes(kind.value))return;cat.threatTemplates??=[];if(cat.threatTemplates.length>=THREAT_TEMPLATE_LIMIT)return;
                    cat.threatTemplates.push({templateId:'pt_'+crypto.randomUUID().replaceAll('-',''),kind:kind.value,lifecycleType:'selfLimiting',needsReview:false,enabled:false,durationDays:7,multiplier:1.4,startChance:.02});drawTemplates();},!kinds.length));
            };
            drawTemplates();
            if(editableMembership())d.append(button('Remove category',()=>{if(cat.excluded||draft.characterExclusions.some(x=>x.categoryId===cat.categoryId)){report(root,s,'Clear the category protections explicitly before removing it.');return;}draft.categories=draft.categories.filter(x=>x!==cat);repaintCategories();repaintExclusions();}));
        }
        if(editableMembership()){
        const type=field(categories,'New category type',select(Object.entries(CATEGORY_TYPES).map(([k,v])=>[k,v.label]),'illness'));
        categories.append(button('Add category',()=>{if(draft.categories.length>=LIMITS.categories){report(root,s,'Category limit reached.');return;}const id='custom_'+crypto.randomUUID().replaceAll('-','');draft.categories.push(makeCategory(id,type.value));repaintCategories();repaintExclusions();}));
        }
    };
    const generator=details(profileGroup,'AI-generated risk profile');
    generator.append(note('One Planning LLM request creates a new independent preset from the active Setting Context and optional note. Save settings to keep it.'));
    const userNote=el('textarea','','text_pole');userNote.maxLength=600;userNote.rows=3;field(generator,'Optional profile note',userNote);
    const generationStatus=note('');generationStatus.setAttribute('role','status');
    // Both fresh and recovered responses create the same independent draft.
    function stageResponse(profile,sourceGuard){
        const expanding=Array.isArray(profile.additions);
        const next=expanding?applyRiskExpansion(profile,draft,{incidents:view.bundle?.state.incidents??[],threats:view.bundle?.state.threats??[]}):createGeneratedRiskPreset(profile,draft,{incidents:view.bundle?.state.incidents??[],threats:view.bundle?.state.threats??[]});
        const previous={activePreset:draft.activePreset,presetProfiles:draft.presetProfiles,categories:draft.categories,masterChance:draft.masterChance,characterExclusions:draft.characterExclusions};
        try{
            draft.activePreset=next.activePreset;draft.presetProfiles=next.presetProfiles;draft.categories=next.categories;draft.masterChance=next.masterChance;draft.characterExclusions=next.characterExclusions;chanceInput.value=100*draft.masterChance;
            refreshPresetPicker();repaintCategories();repaintExclusions();
        }catch(error){
            // A rendering failure must not leave a half-staged preset in the editable draft.
            for(const [key,value] of Object.entries(previous)){if(value===undefined)delete draft[key];else draft[key]=value;}
            chanceInput.value=100*draft.masterChance;
            try{refreshPresetPicker();repaintCategories();repaintExclusions();}catch(rollbackError){console.warn('[NWST ART profile] Unable to repaint restored draft:',rollbackError);}
            throw error;
        }
        const priorGuard=generatedGuard;generatedGuard=()=> (!priorGuard||priorGuard())&&sourceGuard();
        generationStatus.textContent=(expanding?'Added '+profile.additions.reduce((n,r)=>n+r.eventNames.length,0)+(profile.mode==='extreme'?' rare extreme':'')+' event variants — save settings to keep them.':'Created '+presetName(next.activePreset,next)+' — save settings to keep it.')+(profile.warnings?.length?' '+profile.warnings.length+' output issue(s) normalized or omitted. See F12 for details.':'');
    }
    const addCount=field(generator,'More events per category',select([[2,'2'],[4,'4'],[6,'6'],[8,'8']],4));
    const extremeOptions={extreme:false};check(generator,'Extreme events only',extremeOptions,'extreme');
    generator.append(note('Generate More Events expands the selected user-created preset (up to 32 titles per category). Extreme events only applies to this action; new rare groups use a combined default nominal weight share of up to 0.5%.'));
    async function runGeneration(expanding=false){
        if(!current(root,s)||s.busy||generation?.pending)return;
        if(!valid()||s.draft!==form){console.warn('[NWST ART profile] Preflight: story or editor changed.');report(root,s,'Story changed. Cancel and reopen settings.');return;}
        if(!expanding&&generatedPresetCount(draft)>=GENERATED_PRESET_LIMIT){console.warn('[NWST ART profile] Preflight: preset limit reached.');report(root,s,'Preset limit reached. Delete a user-created preset first.');return;}
        if(expanding&&(!editableMembership()||!draft.categories.length)){console.warn('[NWST ART profile] Preflight: no editable category preset selected.');report(root,s,'Select a user-created preset with categories first.');return;}
        let expansion=null;
        try{normalizeControls(draft);if(expanding){expansion={categories:structuredClone(draft.categories),count:Number(addCount.value),extreme:extremeOptions.extreme};buildRiskExpansionRequest('Preflight','',expansion.categories,expansion.count,expansion.extreme);}if((readAmbientRiskPanel(s.scope.chatId).bundle?.controls.revision??null)!==revision)throw Error('ART settings changed. Cancel and reopen before generating again.');if(generatedGuard&&!generatedGuard())throw Error('Story or Planning connection changed. Cancel and reopen settings before generating again.');}
        catch(e){console.warn('[NWST ART profile] Preflight rejected:',e?.message??'invalid settings');report(root,s,e.message);generationStatus.textContent=e.message;return;}
        abandon();
        const job={controller:new AbortController(),pending:true,staged:false};generation=job;
        generate.disabled=true;generateMore.disabled=true;cancelGeneration.disabled=false;generationStatus.textContent='Preparing Planning request…';
        const ownsEditor=()=>current(root,s)&&s.draft===form&&generation===job;
        const stillHere=()=>ownsEditor()&&valid();
        // Once a response is staged, its source authorization belongs to the
        // form, not whichever generation job or preset happens to be selected.
        const originalPreset=activeRiskPreset(draft),originalCategories=JSON.stringify(draft.categories);
        const sourceCurrent=()=>current(root,s)&&s.draft===form&&valid()&&(job.staged||generation===job&&(!expanding||activeRiskPreset(draft)===originalPreset&&JSON.stringify(draft.categories)===originalCategories));
        const staleEditor=()=>{if(ownsEditor())generationStatus.textContent='Story changed. Cancel and reopen settings.';};
        try{
            const {generateAmbientRiskProfile}=await import('../llm/ambientRiskProfile.js?v=1.4.7');
            if(!stillHere()){staleEditor();return;}
            if(job.controller.signal.aborted){generationStatus.textContent='Cancelled. No changes saved.';return;}
            generationStatus.textContent='Planning request queued or running…';
            const result=await generateAmbientRiskProfile(s.scope.chatId,{note:userNote.value,scope:s.scope,signal:job.controller.signal,validate:sourceCurrent,preset:originalPreset,...(expansion?{expansion}:{})});
            if(!stillHere()){staleEditor();if(result.recoverable&&ownsEditor())report(root,s,'Response retained locally. Reopen settings and use Recover paid response.');return;}
            if(result.status!=='ready'){
                const messages={'missing-setting':'Add an active Setting Context first.','missing-profile':'Configure a Planning LLM connection profile first.','busy':'A profile request is already running; wait for it to settle.','cancelled':'Cancelled. No changes saved.','stale':'Story, settings, or Planning connection changed; generate again.','provider-error':'Planning request failed or returned no usable text.','invalid-output':'Model output rejected: '+(result.reason??'invalid response')+'.','invalid-input':'Invalid profile input.','error':'Profile request failed.'};
                const recovery=result.recoverable?' Response retained locally. Use Recover paid response instead of generating again.':'';
                const detail=result.diagnostic;
                if(result.status==='provider-error'&&detail){
                    const descriptions={'reasoning-budget-exhausted':'Planning response exhausted its completion budget before producing usable text.','empty-response':'Planning returned no usable text.','provider-or-connection-error':'Planning connection or provider request failed.'};
                    generationStatus.textContent=(descriptions[detail.reason]??messages['provider-error'])+(detail.httpStatus?' HTTP '+detail.httpStatus+'.':'')+' Finish: '+detail.finishReason+(detail.completionTokens!==undefined?'; completion tokens: '+detail.completionTokens:'')+(detail.reasoningTokens!==undefined?'; reasoning tokens: '+detail.reasoningTokens:'')+'.'+recovery;
                }else generationStatus.textContent=(result.status==='stale'?'Generation not applied: '+(result.reason??'source changed')+'. Cancel and reopen settings if needed.':messages[result.status]??'No profile generated.')+recovery;
                return;
            }
            if(!result.isCurrent()){staleEditor();return;}
            stageResponse(result.profile,result.isCurrent);
            job.staged=true;
        }catch(error){if(stillHere()){console.warn('[NWST ART profile] Preset staging failed:',error?.message??'unknown error');generationStatus.textContent=(typeof error?.message==='string'&&error.message.startsWith('ART: ')?error.message:'Profile request failed.')+' No generated changes saved.';}else staleEditor();}
        finally{if(generation===job){job.pending=false;generate.disabled=false;generateMore.disabled=false;cancelGeneration.disabled=true;}}
    }
    const generate=button('Generate Risk Profile',()=>runGeneration(false));
    const generateMore=button('Generate More Events',()=>runGeneration(true));
    const cancelGeneration=button('Cancel generation',()=>{if(!generation?.pending)return;generation.controller.abort();generationStatus.textContent='Cancelling… An already dispatched request may still finish; its output will be ignored.';cancelGeneration.disabled=true;},true);
    const recover=button('Recover paid response',async()=>{
        const sourceGuard=()=>current(root,s)&&s.draft===form&&valid();
        const draftCurrent=()=>sourceGuard()&&(readAmbientRiskPanel(s.scope.chatId).bundle?.controls.revision??null)===revision&&(!generatedGuard||generatedGuard());
        if(!sourceGuard()||s.busy||generation?.pending)return;
        try{
            if(!draftCurrent())throw Error('Story or settings changed. Cancel and reopen settings.');
            normalizeControls(draft);
            const ctx=globalThis.SillyTavern?.getContext?.();
            if(!ctx?.callGenericPopup||ctx.POPUP_TYPE?.INPUT===undefined)throw Error('Native input popup unavailable.');
            const before=JSON.stringify(draft.categories),selectedPreset=activeRiskPreset(draft);
            const recoveryModule=await import('../llm/ambientRiskProfile.js?v=1.4.7');
            const recovered=await recoveryModule.getRecoverableRiskResponse?.(s.scope,selectedPreset);
            const cached=recovered?.text??'',settingCurrent=recovered?.isCurrent??(()=>true);
            if(!draftCurrent()||!settingCurrent()||selectedPreset!==activeRiskPreset(draft)||s.busy||generation?.pending)throw Error('Story or settings changed; recovery not opened.');
            const text=await ctx.callGenericPopup(cached?'Last nonempty ART response for this chat, setting and preset. Review or replace it, then Recover. No provider request will be made.':'Paste the previous ART model JSON or the complete F12 Model response. No provider request will be made.',ctx.POPUP_TYPE.INPUT,cached,{rows:12,wider:true,okButton:'Recover',cancelButton:'Cancel'});
            if(typeof text!=='string'||!text.trim())return;
            if(!draftCurrent()||!settingCurrent()||selectedPreset!==activeRiskPreset(draft)||s.busy||generation?.pending)throw Error('Story or settings changed; recovered response not applied.');
            const raw=extractRecoveredRiskResponse(text),expanding=isRiskExpansionResponse(raw);
            if(expanding&&(!editableMembership()||selectedPreset!==activeRiskPreset(draft)||before!==JSON.stringify(draft.categories)))throw Error('Selected preset changed; recovered events not applied.');
            if(!expanding&&generatedPresetCount(draft)>=GENERATED_PRESET_LIMIT)throw Error('Preset limit reached. Delete a user-created preset first.');
            const profile=expanding?parseRiskExpansionResponse(raw,draft.categories):prepareGeneratedRiskProfile(parseRiskProfileResponse(raw));
            console.info('[NWST ART profile] Recovered locally:',expanding?profile.additions:profile.categories.map(c=>({type:c.type,eventNames:c.eventNames})),profile.warnings??[]);
            stageResponse(profile,()=>sourceGuard()&&settingCurrent());
        }catch(error){
            if(current(root,s)&&s.draft===form){const reason=error?.reason??error?.message??'Previous response could not be read.';generationStatus.textContent='Recovery failed: '+reason+'. No provider request was made.';console.warn('[NWST ART profile] Recovery rejected:',reason);}
        }
    });
    generator.append(row(generate,generateMore),row(cancelGeneration,recover),note('Recover paid response uses the last nonempty matching response in this browser session, or pasted F12 JSON. No new model request.'),generationStatus);
    preset.onchange=()=>{
        if(!current(root,s)||s.busy||s.draft!==form)return;
        try{
            const next=switchRiskPreset(draft,preset.value,{incidents:view.bundle?.state.incidents??[],threats:view.bundle?.state.threats??[]});
            abandon();generate.disabled=false;generateMore.disabled=false;cancelGeneration.disabled=true;generationStatus.textContent='';
            draft.activePreset=next.activePreset;draft.presetProfiles=next.presetProfiles;draft.categories=next.categories;
            refreshPresetPicker();repaintCategories();repaintExclusions();report(root,s,'');
        }catch(e){preset.value=activeRiskPreset(draft);report(root,s,e.message);}
    };
    body.append(categories,exclusions);
    repaintCategories();repaintExclusions();
    const footer=row(button('Save settings',()=>form.requestSubmit()),button('Cancel',()=>{abandon();s.draft=null;s.notice='';refreshAmbientRiskUI(root);}));
    footer.classList.add('nwst-art-footer');body.append(footer);
    form.addEventListener('invalid',e=>{for(let d=e.target.closest('details');d;d=d.parentElement.closest('details'))d.open=true;},true);
    form.onsubmit=e=>{e.preventDefault();if(s.busy||!current(root,s)||!form.reportValidity())return;
        try{if(generation?.pending)throw Error('Wait for generation to finish or cancel it first.');
            if(!valid()||generatedGuard&&!generatedGuard())throw Error('Story or generated profile context changed. Cancel and reopen settings.');
            const checked=normalizeControls(draft),patch=Object.fromEntries(['llmNarrationEnabled','masterChance','scopeWeights','categories','allowBackgroundPermanentInjury','allowBackgroundDeath','allowPermanentInjury','allowDeath','pcOffscreen','recentDays','recentMultiplier','characterExclusions','skipCap','activePreset','presetProfiles','presetLabels','retiredCategories'].filter(k=>Object.hasOwn(checked,k)).map(k=>[k,checked[k]]));
            const original=c.characterExclusions,proposed=checked.characterExclusions;
            const changed=JSON.stringify(original)!==JSON.stringify(proposed);
            // A merge can change which raw rows make up one visible exclusion.
            // Retain durable raw IDs until an explicit removal, and reject a
            // stale edit if their canonical owner changes before the native save.
            const guard=()=>{if(!valid()||generatedGuard&&!generatedGuard())return false;if(!changed)return true;
                const fresh=readAmbientRiskPanel(s.scope.chatId);
                const rows=[...original,...proposed],a=groupRiskExclusions(rows,view.redirects),b=groupRiskExclusions(rows,fresh.redirects);
                const added=proposed.filter(x=>!original.some(y=>x.characterId===y.characterId&&x.categoryId===y.categoryId));
                if(JSON.stringify(a)!==JSON.stringify(b)||added.some(x=>!fresh.profiles.some(p=>p.characterId===x.characterId)))throw Error('Character identities changed. Cancel and reopen settings.');
                return true;};
            guard();
            save(root,s,()=>configureAmbientRisk(s.scope.chatId,patch,revision,guard),true);
        }catch(e){report(root,s,e.message);}
    };
    s.draft=form;refreshAmbientRiskUI(root);
}
function log(root,s,view,body){
    const {bundle,day,settingProfileId}=view,{controls,state}=bundle;
    const list=[...state.incidents].filter(r=>!controls.suppressed.includes(r.id)).sort((a,b)=>Number(b.status==='pendingApproval')-Number(a.status==='pendingApproval')||b.elapsedDay-a.elapsedDay);
    const valid=capture(s);
    for(const r of list){
        const entry=el('div','','nwst-community-entry nwst-open nwst-art-record'+(r.status==='pendingApproval'?' nwst-art-pending':''));const h=el('div','','nwst-community-hdr');h.append(el('strong',formatIncidentNarrative(r,{targetLabel:names(view,r),day}).headline),el('span','Day '+r.elapsedDay,'nwst-setting-sub'));entry.append(h);
        const inner=el('div','','nwst-community-body');
        inner.append(el('p',formatIncidentNarrative(r,{targetLabel:names(view,r),day}).summary,'nwst-art-summary'),note(r.status==='pendingApproval'?'Awaiting approval':r.deliveryState==='opportunity'?(r.dismissedAtDay!==undefined?'Forecast dismissed':r.elapsedDay!==day?'Forecast expired':'Encounter opportunity, not a confirmed event'):r.status==='accepted'?'Recorded':'Discarded'));
        if(r.threatId)inner.append(note('Linked persistent threat: '+(state.threats?.find(t=>t.id===r.threatId)?threatLabel(state.threats.find(t=>t.id===r.threatId)):'Archived source')));
        if(r.recoveryEndDay!==null)inner.append(note(r.recoveredAtDay!==undefined?'Recovery closed on day '+r.recoveredAtDay:r.recoveryEndDay>day?'Expected recovery day '+r.recoveryEndDay:'Expected recovery period ended'));
        const action=(label,kind,disabled=false)=>button(label,()=>{if(!valid()||!current(root,s)){report(root,s,'Story changed. Refresh.');return;}if(['remove','discard'].includes(kind)&&!window.confirm('Suppress this occurrence across replay? Existing chat prose is not changed.'))return;
            save(root,s,()=>decideAmbientIncident(s.scope.chatId,r,kind,controls.revision,day,valid));},disabled||s.busy);
        if(r.status==='pendingApproval'){
            const why=approvalReason(r,view.effectiveControls??controls,view.characters,view.communities),downgrade=approvalReason(r,view.effectiveControls??controls,view.characters,view.communities,'recoverableInjury');
            if(why)inner.append(note(why));if(downgrade&&downgrade!==why)inner.append(note('Downgrade: '+downgrade));
            inner.append(row(action('Accept','accept',!!why),action('Change to injury','downgrade',!!downgrade),action('Discard','discard')));
        }else{
            const actions=row(action('Remove','remove'));if(r.deliveryState==='opportunity'&&isActiveIncident(r,day))actions.prepend(action('Dismiss forecast','dismiss'));if(r.outcomeClass==='recoverableInjury'&&isActiveIncident(r,day))actions.prepend(action('Mark recovered','recover'));inner.append(actions);
        }
        if(r.status==='accepted'&&r.deliveryState==='offscreen'){
            const d=r.rumorDisclosure,owner=r.settingProfileId||d?.profileId;
            if(owner&&owner!==settingProfileId)inner.append(note('Rumor evidence belongs to another setting profile.'));
            else{
                const editor=details(inner,'Rumor evidence: '+(d?.visibility??'concealed'));
                editor.append(note(r.rumorAutomatic===true?'Automatically assessed.':r.rumorAutomatic===false?'Manual override.':'Legacy incident — no automatic assessment.'));
                editor.append(note('Only share facts or clues already observable in-world. Never paste concealed details or invent witnesses. Saving creates a persistent manual override. Legacy incidents are bound to this setting when saved.'));
                const visibility=field(editor,'Visibility',select([['concealed','Concealed / not shared'],['public','Publicly observable'],['indirect','Indirectly discoverable']],d?.visibility??'concealed'));
                visibility.setAttribute('aria-label','Visibility');
                const excerpt=el('textarea','','text_pole');excerpt.maxLength=500;excerpt.rows=3;excerpt.value=d?.text??'';
                field(editor,'Observable evidence (maximum 500 characters)',excerpt);
                excerpt.disabled=visibility.value==='concealed'||s.busy;
                visibility.onchange=()=>{excerpt.disabled=visibility.value==='concealed'||s.busy;};
                editor.append(button('Save rumor evidence',()=>{
                    if(!valid()||!current(root,s))return;
                    const mode=visibility.value,value=excerpt.value.trim().replace(/\s+/gu,' ');
                    if(mode!=='concealed'&&!value){report(root,s,'Enter observable evidence before sharing.');return;}
                    save(root,s,()=>setAmbientRiskRumorDisclosure(s.scope.chatId,r,mode,value,controls.revision,day,settingProfileId,valid));
                },s.busy));
            }
        }
        entry.append(inner);body.append(entry);
    }
    if(!list.length)body.append(note('No recorded incidents.'));
}
export function refreshAmbientRiskUI(root=document.getElementById('nwst-art-container')){
    if(!root)return;
    const scope=captureChatScope(),key=chatScopeKey(scope);
    let s=sessions.get(root);
    if(!s||s.key!==key||!isChatScopeActive(s.scope)){s={key,scope,notice:'',draft:null,busy:false,show:false};sessions.set(root,s);}
    const header=group('nwst-art-header',title('Ambient Risk Tracker'));root.replaceChildren(header);
    const status=el('div',s.notice,'nwst-art-notice nwst-com-notice');status.setAttribute('role','status');root.append(status);
    if(!scope){root.append(note('Open a chat first.'));return;}
    let view;try{view=readAmbientRiskPanel(scope.chatId);}catch(e){root.append(note(String(e.message||e)));return;}
    const bundle=view.bundle,c=bundle?.controls;
    const toggle=el('label','','nwst-toggle');const checkBox=el('input');checkBox.type='checkbox';checkBox.id='nwst-art-enabled';checkBox.setAttribute('aria-label','Enable Ambient Risk Tracker');checkBox.checked=!!c?.enabled;checkBox.disabled=s.busy||!!s.draft;toggle.htmlFor=checkBox.id;toggle.append(checkBox,el('span','','nwst-slider'));header.append(toggle);
    checkBox.onchange=()=>{const enabled=checkBox.checked,valid=capture(s);const patch={enabled};if(!c&&enabled){const initial=switchRiskPreset(createControls('0'.repeat(32)),'modern');patch.categories=initial.categories;patch.activePreset=initial.activePreset;patch.presetProfiles=initial.presetProfiles;}save(root,s,()=>configureAmbientRisk(scope.chatId,patch,c?.revision??null,valid));};
    root.append(note(c?c.enabled?'Evaluates on story-day advancement only.':'Disabled — saved records and protections are retained.':'Off by default. First enable uses the Modern profile; settings can be edited first.'));
    if(s.draft){const block=el('fieldset');block.disabled=s.busy;block.append(s.draft);root.append(block);return;}
    const toolbar=row(button('Settings',()=>settings(root,s,view),s.busy));toolbar.classList.add('nwst-art-toolbar');
    if(!bundle){root.append(toolbar);return;}
    const odds=riskOdds(c,bundle.state.fluctuations,bundle.state.threats,view.communities),pending=bundle.state.incidents.filter(r=>r.status==='pendingApproval').length;
    const stat=(value,label)=>group('nwst-art-stat',el('strong',String(value)),el('span',label));
    root.append(group('nwst-art-stats',stat(pct(odds.master),'Daily incident chance'),stat(pending,pending===1?'Pending approval':'Pending approvals')));
    if(pending>=LIMITS.pending)root.append(note('Pending approval capacity reached. Resolve proposals before new pending incidents can be retained.'));
    const breakdown=details(root,'Category weights and fluctuations');
    if(!odds.rows.length)breakdown.append(note('No eligible categories.'));
    for(const x of odds.rows){const cat=c.categories.find(y=>y.categoryId===x.categoryId),f=bundle.state.fluctuations.find(y=>y.categoryId===x.categoryId);const meter=el('progress','','nwst-art-meter');meter.max=1;meter.value=x.share;meter.setAttribute('aria-label',categoryLabel(cat)+' share of category rolls');
        breakdown.append(group('nwst-art-odds',el('span',categoryLabel(cat)),el('strong',pct(x.share)),meter,note('Weight '+x.weight.toFixed(2)+(f?', '+f.multiplier.toFixed(2)+'× until day '+f.endDay:''))));}
    const threats=details(root,'Persistent threats');threats.open=!!s.threatOpen;threats.ontoggle=()=>{if(threats.isConnected&&current(root,s))s.threatOpen=threats.open;};
    const records=bundle.state.threats??[];
    threats.append(note(records.filter(t=>t.status==='active').length+' / 3 active · '+records.filter(t=>t.status==='dormant').length+' dormant · '+records.filter(t=>['active','dormant'].includes(t.status)&&t.template.lifecycleType==='resolutionDependent').length+' / 30 unresolved'));
    if(!records.length)threats.append(note('No recorded threats.'));
    for(const t of [...records].sort((a,b)=>Number(['active','dormant'].includes(b.status))-Number(['active','dormant'].includes(a.status))||b.startDay-a.startDay)){
        const item=el('div','','nwst-community-entry nwst-open nwst-art-record'),inner=el('div','','nwst-community-body');
        const h=el('div','','nwst-community-hdr');h.append(el('strong',threatLabel(t)),el('span',cap(t.status),'nwst-setting-sub'));item.append(h,inner);
        inner.append(note('Days '+t.startDay+'–'+(t.endDay-1)+' · '+t.linkedIncidentIds.length+' linked occurrence'+(t.linkedIncidentIds.length===1?'':'s')+(t.organizationId?' · '+names(view,{scope:'organization',targetId:t.organizationId}):'')));
        const valid=capture(s),action=(label,kind)=>button(label,()=>{if(kind==='remove'&&!window.confirm('Suppress this threat across replay? Linked incidents remain.'))return;save(root,s,()=>decideAmbientThreat(scope.chatId,t,kind,c.revision,view.day,valid));},s.busy);
        if(t.status!=='removed'){const actions=row();if(t.status==='active')actions.append(action('End activity','end'));if(['active','dormant'].includes(t.status))actions.append(action('Close','close'));actions.append(action('Remove','remove'));inner.append(actions);}
        threats.append(item);
    }
    let delivery;try{delivery=selectAmbientRiskDelivery(bundle,view);}catch{}
    if(c.enabled&&delivery&&(delivery.daily||delivery.ongoing||delivery.omittedDaily||delivery.omittedOngoing)){
        root.append(note('Eligible roleplay notes: '+delivery.daily+' daily, '+delivery.ongoing+' ongoing.'+(delivery.omittedDaily||delivery.omittedOngoing?' Omitted by cap: '+delivery.omittedDaily+' daily, '+delivery.omittedOngoing+' ongoing.':'')));
    }
    toolbar.append(button(s.show?'Hide incident log':'Show incident log',()=>{s.show=!s.show;refreshAmbientRiskUI(root);},s.busy));root.append(toolbar);
    if(s.show)log(root,s,view,root);
}
if(typeof window!=='undefined')window.nwstRefreshAmbientRisk=()=>refreshAmbientRiskUI();
