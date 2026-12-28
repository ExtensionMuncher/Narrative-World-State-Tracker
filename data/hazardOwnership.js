// Ownership is a generation boundary, not a migration or canon deletion rule.
const TERMS=/\b(?:typhoons?|hurricanes?|cyclones?|monsoons?|blizzards?|heatwaves?|heat waves?|rainy[-\s]?season|rain[-\s]?season|torrential rain|heavy rain|thunderstorms?|lightning|hail(?:storms?)?|snowstorms?|ice storms?|freezing rain|weather[-\s]?(?:delay|closure|damage|outage|disturbance)|storm surge|flood(?:ing|ed|s)?|droughts?|wildfires?|tornado(?:es)?|fire weather|avalanches?|landslides?|earthquakes?|aftershocks?|tsunamis?|volcanic (?:eruptions?|ash(?:fall)?)|ashfall|sinkholes?|mudslides?|debris flows?|downbursts?|microbursts?|wildfire smoke|air pollution|dust storms?|sandstorms?|derechos?|freezing fog|thundersnow|extreme air pollution|magical storm)\b/i;
function literal(name){return String(name??'').replace(/\blightning[-\s]fast\b/gi,'')
 .replace(/\bflood(?:ing)? of (?:counterfeit|fraudulent|forged|fake|bogus|false|spam|unsolicited)\s+(?:insurance\s+)?(?:invoices?|claims?|documents?|messages?|emails?|applications?|transactions?|reports?|complaints?)\b/gi,'')
 .replace(/\bhail (?:a|the) (?:cab|taxi)\b/gi,'')
 .replace(/\bavalanche of (?:messages|paperwork|complaints|requests)\b/gi,'');}
export const isNaturalHazardOwnedText=name=>typeof name==='string'&&TERMS.test(literal(name));
export function isNaturalHazardFormationTitle(title){
 if(!isNaturalHazardOwnedText(title))return false;
 // Forward generation may propose independent human responses, not incident formation.
 if(/\b(?:strikes?|hits?|forms?|erupts?|ignites?|begins?|breaks out|sweeps?|makes landfall|collapses?)\b/i.test(title))return true;
 return !/\b(?:relief|aid|fundraiser|fundraising|donation|memorial|rebuild(?:ing)?|repair(?:s)?|evacuation drill|preparedness|policy|hearing|investigation|insurance|recovery meeting|survivor support|shelter planning|training)\b/i.test(title);
}
export const hazardOwnedRiskRecord=(r,preset)=>[r?.eventName,r?.scenarioHint,preset?.label,preset?.cue].some(isNaturalHazardOwnedText);

export const hazardOwnedRiskCategory=c=>isNaturalHazardOwnedText(c?.displayLabel)||isNaturalHazardOwnedText(c?.scenarioHint)||!!(c?.eventNames?.length&&c.eventNames.every(isNaturalHazardOwnedText));
