// Separate native context undo carrier. Logical API remains the original
// ordered array. Only legacy weather payloads are interned; other fields and
// unknown legacy rows remain intact. No dependency on live weather or story pool.
import {packWeatherSnapshots,unpackWeatherSnapshots,readWeatherSnapshotRow,validateWeatherSnapshotArchive,hasPackedWeatherSnapshots,snapshotArchiveChecksum} from './weatherSnapshotCodec.js?v=1.4.6';
const CODEC='nwst-context-snapshot-pool',VERSION=1;
const clone=x=>JSON.parse(JSON.stringify(x));
const object=x=>x!==null&&typeof x==='object'&&!Array.isArray(x);
const fail=()=>{throw Error('NWST context snapshot archive is invalid or unsupported. Preserve the chat and restore a valid backup.');};
export const hasPackedContextSnapshots=x=>object(x)&&x.codec===CODEC;
function inspect(value){
    if(Array.isArray(value))return null;
    if(!hasPackedContextSnapshots(value)||value.version!==VERSION||!object(value.rows)||typeof value.checksum!=='string'||Object.keys(value).some(k=>!['codec','version','rows','checksum'].includes(k)))fail();
    const entries=Object.entries(value.rows);
    if(entries.some(([k,r],i)=>k!=='row_'+i||!object(r)||!Object.hasOwn(r,'entry')||Object.keys(r).some(k=>!['entry','weatherSimulationSnapshot'].includes(k))))fail();
    if(snapshotArchiveChecksum([VERSION,value.rows])!==value.checksum)fail();
    if(!hasPackedWeatherSnapshots(value.rows))fail();
    validateWeatherSnapshotArchive(value.rows);
    for(const [,r] of entries)if(Object.hasOwn(r,'weatherSimulationSnapshot')&&(!object(r.entry?.payload)||r.entry.payload.weatherProfilesSnapshot!==null))fail();
    return value.rows;
}
function restore(r){
    if(!Object.hasOwn(r,'weatherSimulationSnapshot'))return r.entry;
    return {...r.entry,payload:{...r.entry.payload,weatherProfilesSnapshot:r.weatherSimulationSnapshot}};
}
export function packContextSnapshots(value){
    if(!Array.isArray(value))fail();
    const rows=Object.fromEntries(value.map((entry,i)=>{
        const weather=entry?.payload?.weatherProfilesSnapshot;
        return ['row_'+i,object(entry)&&object(entry.payload)&&object(weather)?{entry:{...entry,payload:{...entry.payload,weatherProfilesSnapshot:null}},weatherSimulationSnapshot:weather}:{entry}];
    }));
    const packed=packWeatherSnapshots(rows);
    if(!hasPackedWeatherSnapshots(packed))return value;
    const result={codec:CODEC,version:VERSION,rows:packed,checksum:snapshotArchiveChecksum([VERSION,packed])};
    return JSON.stringify(result).length<JSON.stringify(value).length*.9?result:value;
}
export function unpackContextSnapshots(value){
    const rows=inspect(value);
    return rows?Object.values(unpackWeatherSnapshots(rows)).map(restore):clone(value);
}
const header=entry=>entry&&typeof entry==='object'?Object.fromEntries(['id','type','label','createdAt','details'].filter(k=>Object.hasOwn(entry,k)).map(k=>[k,entry[k]])):entry;
export function projectContextSnapshotHeaders(value){
    const rows=inspect(value);
    return clone((rows?Object.values(rows).map(r=>r.entry):value).map(header));
}
export function readContextSnapshotRow(value,id){
    const rows=inspect(value);
    const entries=rows?Object.entries(rows).map(([k,r])=>[k,r.entry]):value.map((r,i)=>[i,r]);
    const found=entries.filter(([,r])=>r&&typeof r==='object'&&r.id===id).sort((a,b)=>(b[1].createdAt||0)-(a[1].createdAt||0))[0];
    if(!found)return null;
    return rows?restore(readWeatherSnapshotRow(rows,found[0])):clone(found[1]);
}
