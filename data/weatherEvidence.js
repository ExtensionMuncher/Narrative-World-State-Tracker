// CP09-R1: explicit categorical observation and bounded advisory forecast
// vocabulary. No chronology, RNG, provider, or persistence authority.
export const OBSERVATION_FIELDS=Object.freeze({
 precipitation:Object.freeze(['unknown','dry','rain','heavy_rain','snow','heavy_snow','mixed']),
 temperature:Object.freeze(['unknown','cold','mild','hot']),
 wind:Object.freeze(['unknown','calm','windy','strong'])
});
export function validateTypedWeather(value){
 if(!value||typeof value!=='object'||Array.isArray(value))return null;
 const keys=Object.keys(OBSERVATION_FIELDS);
 if(Object.keys(value).length!==keys.length||!keys.every(k=>Object.hasOwn(value,k)&&OBSERVATION_FIELDS[k].includes(value[k])))return null;
 return Object.fromEntries(keys.map(k=>[k,value[k]]));
}
// Forecast text is advisory; it never establishes an occurrence. While V2 is
// enabled, use controlled ordinary-weather labels rather than arbitrary claims.
// Existing authoritative V1/V2 records are independently projected.
const labels={
 clear:['Clear','☀️'],sunny:['Sunny','☀️'],mostly_sunny:['Mostly sunny','🌤️'],partly_cloudy:['Partly cloudy','⛅'],mostly_cloudy:['Mostly cloudy','🌥️'],cloudy:['Cloudy','☁️'],overcast:['Overcast','☁️'],dry:['Dry','☀️'],drizzle:['Drizzle','🌦️'],light_rain:['Light rain','🌦️'],rain:['Rain','🌧️'],moderate_rain:['Moderate rain','🌧️'],heavy_rain:['Heavy rain','🌧️'],torrential_rain:['Torrential rain','🌧️'],showers:['Showers','🌦️'],scattered_showers:['Scattered showers','🌦️'],thunderstorms:['Thunderstorms','⛈️'],snow:['Snow','🌨️'],light_snow:['Light snow','🌨️'],heavy_snow:['Heavy snow','🌨️'],snow_showers:['Snow showers','🌨️'],rain_and_snow:['Rain and snow','🌨️'],sleet:['Sleet','🌨️'],fog:['Fog','🌫️'],mist:['Mist','🌫️'],haze:['Haze','🌫️'],windy:['Windy','💨'],strong_winds:['Strong winds','💨'],breezy:['Breezy','🌬️'],calm:['Calm','🌤️'],hot:['Hot','☀️'],cold:['Cold','❄️'],mild:['Mild','🌤️'],unknown:['Weather details unavailable','—']
};
export const ADVISORY_WEATHER_CODES=Object.freeze(Object.keys(labels));
export const ADVISORY_WEATHER_INSTRUCTION='For every forecast entry, supply ordinaryWeather using exactly one of: '+ADVISORY_WEATHER_CODES.join(', ')+'. Use unknown if indeterminate. Description describes ordinary weather only, never an independent natural hazard event, prediction, resolution or warning. Confirmed hazards are supplied separately by NWST; respect their timing. Temperature and precipitation probability remain independent.';
export function naturalHazardForecastAuthority(state){
 if(state?.enabled!==true)return false;
 const p=Array.isArray(state.profiles)?state.profiles.find(x=>x?.id===state.activeProfileId):null;
 return p?.naturalHazards?.schemaVersion===1&&Object.values(p.naturalHazards.domains??{}).some(x=>x?.enabled===true);
}
function legacyCode(text){
 if(typeof text!=='string')return null;
 const normalized=text.trim().toLowerCase().replace(/[.!]$/,'').replace(/\s+/g,'_');
 return Object.hasOwn(labels,normalized)?normalized:null;
}
export function projectAdvisoryForecast(entries,enabled,weekDays=[]){
 if(!enabled||!Array.isArray(entries))return entries;
 const safeLabels=new Set(['Today','Tomorrow','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday','Sunday','Mon','Tue','Wed','Thu','Fri','Sat','Sun',...weekDays]);
 return entries.map((entry,i)=>{
  if(!entry||typeof entry!=='object'||Array.isArray(entry))entry={};
  // Never infer from freeform prose. Old exact ordinary descriptions remain
  // supported; a mixed description is accepted only via its independently
  // supplied enum. Missing/invalid explicit enum fails closed.
  const code=Object.hasOwn(entry,'ordinaryWeather')?(ADVISORY_WEATHER_CODES.includes(entry.ordinaryWeather)?entry.ordinaryWeather:'unknown'):(legacyCode(entry.description)??'unknown');
  const [description,icon]=labels[code];
  const label=typeof entry.label==='string'&&(safeLabels.has(entry.label)||/^Day [1-9]\d*$/.test(entry.label))?entry.label:(i===0?'Today':i===1?'Tomorrow':'Day '+(i+1));
  const numeric={};
  for(const k of ['highF','lowF','highC','lowC','precipChance']){
   const v=entry[k];
   if(typeof v==='number'&&Number.isFinite(v)||typeof v==='string'&&v.trim()!==''&&Number.isFinite(Number(v)))numeric[k]=v;
  }
  return {label,...numeric,ordinaryWeather:code,description,icon};
 });
}
