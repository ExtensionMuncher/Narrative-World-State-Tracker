import {isNaturalHazardOwnedText} from './hazardOwnership.js?v=1.4.7';
import {CATEGORY_TYPES,narrativeText} from './ambientRiskSchema.js?v=1.4.7';
import {presetEvent} from './ambientRiskPresets.js?v=1.4.7';

// The provider supplies framing, not a second event/outcome authority. Enforce
// a small *format* contract for the English cue requested by our prompts. No
// topic or genre blacklist. Non-English cues are still bounded, explicitly non-authoritative
// framing data; their meaning is never promoted to a canonical assertion.
const cueLead=/^(?:a|an|the|some|several|near|around|amid|among|alongside|outside|inside|along|on|in|at|under|over|during|beside|by|across|within|without|with|beyond|between|throughout)\s+\S/iu;
const sentenceBoundary=/[.!?;。！？；]|[{}]/u;
const finiteAuxiliary=/\b(?:am|is|are|was|were|has|have|had|will|would|shall|should|can|could|may|might|must|do|does|did)\b/iu;
export function circumstanceCue(value){
 try{
  const cue=narrativeText(value);
  if(sentenceBoundary.test(cue))return null;
  if(/^\p{Script=Latin}/u.test(cue)&&(!cueLead.test(cue)||finiteAuxiliary.test(cue)))return null;
  return cue;
 }catch{return null;}
}
function backgroundRole(value){
 try{const role=narrativeText(value);return sentenceBoundary.test(role)||finiteAuxiliary.test(role)?null:role;}catch{return null;}
}

// Separate the simulator's status/outcome sentence from the optional cue.
// The UI may print both, but the RP carrier has separate named fields.
export function formatIncidentNarrative(r,{targetLabel,day}={}){
 const role=r.scope==='background'?(backgroundRole(r.backgroundRole)||r.backgroundRoles?.map(backgroundRole).find(Boolean)||'unnamed civilian'):targetLabel||'player proximity';
 const label=presetEvent(r.presetEvent,r.type)?.label??CATEGORY_TYPES[r.type].label;
 const headline=(r.eventName||label)+' — '+role;
 let fact,ending='',cue=circumstanceCue(r.scenarioHint);
 if(r.status!=='accepted')fact=`${r.status==='pendingApproval'?'Awaiting approval; proposed outcome':r.status}: ${r.outcomeClass}`;
 else if(r.deliveryState==='opportunity'){
  if(r.dismissedAtDay!==undefined){fact='Forecast dismissed; no established harm';cue=null;}
  else if(r.elapsedDay!==day){fact='Forecast expired; no established harm';cue=null;}
  else{fact=`Possible ${label.toLowerCase()} involving ${role}`;ending='No established harm.';}
 }else{
  fact=`${role}: ${label.toLowerCase()}`;
  ending=({death:'Died.',permanentInjury:'Sustained permanent injury.',recoverableInjury:'Sustained injury.',none:'Attempt unsuccessful; no established harm.',consequence:'Adverse consequence recorded.'})[r.outcomeClass]||'';
 }
 const canonicalSummary=`${fact}.${ending?' '+ending:''}`;
 // Preserve the contextual report, but do not make the cue an unqualified fact.
 const shownFact=r.eventName&&r.status==='accepted'&&!(r.deliveryState==='opportunity'&&(r.dismissedAtDay!==undefined||r.elapsedDay!==day))?fact.replace(label.toLowerCase(),r.eventName):fact;
 const summary=cue?`${shownFact}. Context cue (optional framing): ${cue}.${ending?' '+ending:''}`:`${shownFact}.${ending?' '+ending:''}`;
 return {headline,summary,canonicalSummary,contextCue:cue};
}

// Sticky snapshot: once a relevant source mismatch is observed, a later
// restoration of the old values cannot authorize the old in-flight reply.
export function captureNarrationSource(read){
 const value=structuredClone(read()),stamp=JSON.stringify(value);
 let retired=false;
 return {value,current(){
  if(retired)return false;
  try{if(JSON.stringify(read())!==stamp)retired=true;}catch{retired=true;}
  return !retired;
 }};
}

// Optional provider enrichment is a framing cue, never an outcome decision.
export async function narrateIncidentWithLLM(r,setting,send,valid){
 if(!valid())return r;
 try{
  const result=await send([{role:'system',content:'Return only a short setting-appropriate circumstance noun phrase, up to 180 characters (hard limit: 180 characters). For English, begin with a determiner (a, an, the, some) or a scene relation (near, at, during, amid, around, in, on); no complete sentences or finite clauses. Context is optional framing, not a confirmed part of the incident. Do not assert an occurrence, outcome, identity or target, or attribute it to weather or a natural hazard. The tracker determines these independently.'},{role:'user',content:JSON.stringify({settingContext:setting.slice(0,6000),category:r.type,severity:r.severity,outcome:r.outcomeClass,scope:r.scope,scenarioHint:r.scenarioHint})}]);
  if(!valid()||result?.error||result?.reasoningExhausted)return r;
  const cue=isNaturalHazardOwnedText(result.content)?null:circumstanceCue(result.content);
  return cue?{...r,scenarioHint:cue}:r;
 }catch{return r;}
}

// Native text popup, not a custom modal. Only accepted PC records are
// eligible; the caller invokes it after a verified native commit.
export async function notifyPCEventPopup(incident,{targetLabel=null,day=null}={}){
 if(!incident||incident.scope!=='pc'||incident.status!=='accepted'||incident.dismissedAtDay!==undefined)return false;
 try{
  const ctx=globalThis.SillyTavern?.getContext?.();
  if(typeof ctx?.callGenericPopup!=='function'||ctx.POPUP_TYPE?.TEXT===undefined||!globalThis.document)return false;
  const info=formatIncidentNarrative(incident,{targetLabel,day});
  const body=document.createElement('div'),heading=document.createElement('h3'),summary=document.createElement('p');
  heading.textContent=info.headline;summary.textContent=info.summary;body.append(heading,summary);
  await ctx.callGenericPopup(body,ctx.POPUP_TYPE.TEXT,'',{okButton:'OK',cancelButton:false});
  return true;
 }catch(error){console.warn('[NWST ART] Native player-event popup unavailable:',error);return false;}
}
