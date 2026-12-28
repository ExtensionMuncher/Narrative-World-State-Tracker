// Native snapshot storage codec. The public snapshot map remains full, legacy
// JSON; only the weather payload of retained native rows is encoded. One pool
// per snapshot map, no external file, mutable profile dependency, or save path.
// Arrays are lists of indices into a topologically ordered intern table. Object
// members and scalar values retain exact JSON spelling/order. Interning uses
// complete serialized equality, not a hash or a mutable record id.
const CODEC = 'nwst-weather-snapshot-pool';
const VERSION = 1;
const FIELD = 'weatherSimulationSnapshot';
const object = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const fail = () => { throw Error('NWST weather snapshot archive is invalid or unsupported. Preserve the chat and restore a valid backup before using rewind.'); };
const isPacked = v => object(v) && Object.hasOwn(v, 'codec') && v.codec === CODEC;
const rows = snapshots => Object.entries(snapshots ?? {}).filter(([, row]) => isPacked(row?.[FIELD]));
// Detect accidental corruption of the table, row membership, and reference
// mapping. This is a checksum, not an authentication or authorization token.
export function snapshotArchiveChecksum(value) {
    const text = JSON.stringify(value);
    let h = 2166136261;
    for (let i = 0; i < text.length; ++i) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
    return text.length + ':' + (h >>> 0).toString(16).padStart(8, '0');
}
const checksum=(pool,roots)=>snapshotArchiveChecksum([VERSION,pool,roots]);
export function hasPackedWeatherSnapshots(snapshots) { return rows(snapshots).length > 0; }

// Return independent ordinary JSON, never a shared decoded object. Strictly
// validate before expanding; a missing anchor, unknown version, malformed
// reference, or changed mapping is not interpreted as an empty weather state.
function inspectArchive(snapshots) {
    const packed = rows(snapshots);
    // A damaged/unsupported packed marker must not pass as plain weather.
    for(const [,row] of Object.entries(snapshots??{})){
        const v=row?.[FIELD];
        if(object(v)&&(String(v.codec??'').startsWith('nwst-')||Object.hasOwn(v,'root')&&Object.hasOwn(v,'version')||Object.hasOwn(v,'pool')&&Object.hasOwn(v,'checksum'))&&!isPacked(v))fail();
    }
    if (!packed.length) return null;
    const anchors = packed.filter(([, row]) => Object.hasOwn(row[FIELD], 'pool'));
    if (anchors.length !== 1) fail();
    const anchor = anchors[0][1][FIELD];
    if (!Array.isArray(anchor.pool) || typeof anchor.checksum !== 'string') fail();
    const roots = [];
    for (const [key, row] of packed) {
        const value = row[FIELD];
        if (value.version !== VERSION || !Object.hasOwn(value, 'root') ||
            Object.keys(value).some(k => !['codec','version','root','pool','checksum'].includes(k)) ||
            (value !== anchor && Object.hasOwn(value, 'checksum'))) fail();
        roots.push([key, value.root]);
    }
    if (checksum(anchor.pool, roots) !== anchor.checksum) fail();
    function validate(node,bound){
        if(Array.isArray(node)){for(const i of node)if(!Number.isSafeInteger(i)||i<0||i>=bound)fail();return;}
        if(object(node)){for(const v of Object.values(node))validate(v,bound);return;}
        if(node===null||typeof node==='string'||typeof node==='boolean'||typeof node==='number'&&Number.isFinite(node))return;
        fail();
    }
    for(let i=0;i<anchor.pool.length;i++)validate(anchor.pool[i],i);
    for(const [,root] of roots)validate(root,anchor.pool.length);
    return {pool:anchor.pool,roots:new Map(roots)};
}
export function validateWeatherSnapshotArchive(snapshots){inspectArchive(snapshots);}
const clone=x=>JSON.parse(JSON.stringify(x));
// Narrow header projection never materializes the weather payload. The full
// archive is structurally validated first, including unselected roots.
export function projectWeatherSnapshotRows(snapshots,fields){
    inspectArchive(snapshots);
    return clone(Object.fromEntries(Object.entries(snapshots??{}).map(([key,row])=>[key,row&&typeof row==='object'?Object.fromEntries(fields.filter(k=>k!==FIELD&&Object.hasOwn(row,k)).map(k=>[k,row[k]])):row])));
}
function decodeRows(snapshots,archive,selected=null){
    const entries=selected===null?Object.entries(snapshots):Object.entries(snapshots).filter(([key])=>key===selected);
    if(!archive)return clone(Object.fromEntries(entries));
    const decoded = [];
    function expand(node, bound) {
        if (Array.isArray(node)) return node.map(index => {
            if (!Number.isSafeInteger(index) || index < 0 || index >= bound) fail();
            return decoded[index];
        });
        if (object(node)) return Object.fromEntries(Object.entries(node).map(([k, value]) => [k, expand(value, bound)]));
        if (node === null || typeof node === 'string' || typeof node === 'boolean' || typeof node === 'number' && Number.isFinite(node)) return node;
        fail();
    }
    for (const node of archive.pool) decoded.push(expand(node, decoded.length));
    const weather = new Map(entries.filter(([key])=>archive.roots.has(key)).map(([key])=>[key,expand(archive.roots.get(key),decoded.length)]));
    // Avoid cloning the packed pool into each row. Round trip the reconstructed
    // JSON once to eliminate all shared array-member references.
    return JSON.parse(JSON.stringify(Object.fromEntries(entries.map(([key, row]) =>
        [key, weather.has(key) ? {...row, [FIELD]: weather.get(key)} : row]))));
}

export function unpackWeatherSnapshots(snapshots) {
    const archive=inspectArchive(snapshots);
    return archive?decodeRows(snapshots,archive):clone(snapshots);
}
export function readWeatherSnapshotRow(snapshots,key){
    const archive=inspectArchive(snapshots);
    return Object.hasOwn(snapshots??{},key)?decodeRows(snapshots,archive,key)[key]:null;
}

export function packWeatherSnapshots(snapshots) {
    if (!object(snapshots)) return snapshots;
    if (hasPackedWeatherSnapshots(snapshots)) fail(); // internal callers must use logical JSON
    inspectArchive(snapshots); // reject a damaged/unknown encoded marker before migration can wrap it
    const candidates = Object.entries(snapshots).filter(([, row]) => object(row?.[FIELD]));
    if (candidates.length < 2) return snapshots;
    const originalBytes = candidates.reduce((n, [, row]) => n + JSON.stringify(row[FIELD]).length, 0);
    // Keep small histories and incompressible data in their directly readable
    // legacy representation. This is an encoding threshold, NOT a history cap.
    if (originalBytes < 65536) return snapshots;
    const pool = [], ids = new Map(), roots = [];
    function encode(node) {
        if (Array.isArray(node)) return node.map(item => {
            const value = encode(item), key = JSON.stringify(value);
            let id = ids.get(key);
            if (id === undefined) { id = pool.length; pool.push(value); ids.set(key, id); }
            return id;
        });
        if (object(node)) return Object.fromEntries(Object.entries(node).map(([k, value]) => [k, encode(value)]));
        return node;
    }
    for (const [key, row] of candidates) roots.push([key, encode(row[FIELD])]);
    const digest = checksum(pool, roots);
    const fields = new Map(roots.map(([key, root], i) => [key, {codec:CODEC,version:VERSION,root,...(i===0?{pool,checksum:digest}:{})}]));
    if ([...fields.values()].reduce((n, field) => n + JSON.stringify(field).length, 0) >= originalBytes * 0.9) return snapshots;
    return Object.fromEntries(Object.entries(snapshots).map(([key, row]) => [key, fields.has(key)?{...row,[FIELD]:fields.get(key)}:row]));
}
