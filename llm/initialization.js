// CP1: shared, in-memory coordinator for the two initialization entry points.
// No metadata schema, model prompts, or subsystem algorithms belong here.
// The owner predicate is supplied by the caller using the concrete ST scope
// and story epoch. The token prevents overlapping initializations from
// producing a second completion or releasing another operation's lease.
let active = null;

function current(job) {
    return active === job && job.validate() === true;
}

export function isInitializationRunning() {
    return active !== null && current(active);
}

export function ownsInitialization(token) {
    return active !== null && active.token === token && current(active);
}

/**
 * Execute three explicit stages. Grounding owns the existing path-specific
 * analysis/writes; finalization owns optional downstream operations; complete
 * alone transitions the scanner to normal cadence.
 * No successful completion on false/stale/busy results. Exceptions propagate
 * to the existing caller's error handling. A stage must guard its own writes
 * across awaits, using the supplied lease in addition to native validation.
 */
export async function runInitialization({ mode, validate, ground, finalize, complete }) {
    if (mode !== 'initial' && mode !== 'batch') throw new Error('Unknown initialization mode.');
    if (typeof validate !== 'function' || typeof ground !== 'function' || typeof complete !== 'function') {
        throw new Error('Invalid initialization stages.');
    }
    if (!validate()) return { status: 'stale', stage: 'prepare' };
    if (isInitializationRunning()) return { status: 'busy', stage: 'prepare' };
    const job = { mode, validate, token: Symbol(mode) };
    active = job;
    const lease = Object.freeze({
        mode, token: job.token,
        isCurrent: () => current(job),
        assertCurrent() {
            if (!current(job)) {
                const error = new Error('Initialization owner changed.');
                error.code = 'NWST_INITIALIZATION_STALE';
                throw error;
            }
        }
    });
    try {
        for (const [stage, invoke] of [['ground', ground], ['finalize', finalize], ['complete', complete]]) {
            if (!lease.isCurrent()) return { status: 'stale', stage };
            if (!invoke) continue;
            const result = await invoke(lease);
            if (!lease.isCurrent()) return { status: 'stale', stage };
            if (result !== true) return { status: 'failed', stage };
        }
        return { status: 'complete', stage: 'complete' };
    } catch (error) {
        if (!lease.isCurrent() || error?.code === 'NWST_INITIALIZATION_STALE') return { status: 'stale', stage: 'aborted' };
        throw error;
    } finally {
        if (active === job) active = null;
    }
}

// Capture immutable narrative identity, not the live array length. Utility
// output is already excluded by the caller's canonical narrative filter.
export function captureInitializationBoundary(messages, readNarrative) {
    const signature = m => JSON.stringify([m.mes, m.is_user, m.is_system, m.name,
        m.send_date, m.swipe_id, m.original_avatar, m.force_avatar]);
    const snapshot = messages.map(m => ({ ...m }));
    const signatures = snapshot.map(signature);
    const end = snapshot.length;
    return Object.freeze({
        messages: snapshot,
        end,
        validate() {
            const live = readNarrative();
            return live.length >= end && signatures.every((value, i) => signature(live[i]) === value);
        }
    });
}
