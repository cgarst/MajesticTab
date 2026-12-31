// rig/health.js
// Watches the running rig (rig.js asks its status each second): says when its audio has stopped and the rig should be
// opened again, and puts what changed into the app's log. iOS can stop the streams and never start them, with the rig
// still shown as on.

const STALLED_AFTER = 1500;   // ms without a sample captured, or played
const HEALTHY_AFTER = 10000;  // ms of running that forgives earlier restarts
const TRIES = 3;
const REPORT_EVERY = 30000;   // ms between lines about a rig where nothing changes

export function createRigHealth({ log = () => {}, now = () => Date.now() } = {}) {
    let seen = null;   // the last status, and since when each count has stood still
    let tries = 0, goodSince = 0, said = null, saidAt = 0;

    /** Puts a line in the log when what it says of the rig changed, and now and then otherwise. */
    function report(status, at) {
        for (const event of status.events || []) log(`rig stream: ${event}`);
        const state = `${status.session || ''}${status.lost ? ' lost' : ''}`;
        const signal = status.peak > 0.001 ? 'signal' : 'silent';
        const key = `${state} ${signal} ${status.errors}`;
        if (key === said && at - saidAt < REPORT_EVERY) return;
        said = key;
        saidAt = at;
        const peak = status.peak > 0 ? `${Math.round(20 * Math.log10(status.peak))} dB` : 'none';
        log(`rig: input ${peak}, late samples ${status.missing}, stream errors ${status.errors}${state && `, ${state}`}`);
    }

    return {
        /** 'ok', 'restart' when the audio stopped, or 'give-up' when restarting has not helped. */
        check(status) {
            const at = now();
            report(status, at);
            if (!seen) {
                seen = { captured: status.captured, played: status.played, capturedAt: at, playedAt: at };
                return 'ok';
            }
            if (status.captured !== seen.captured) Object.assign(seen, { captured: status.captured, capturedAt: at });
            if (status.played !== seen.played) Object.assign(seen, { played: status.played, playedAt: at });
            const stopped = ['captured', 'played'].filter((side) => at - seen[`${side}At`] >= STALLED_AFTER);
            if (!stopped.length) {
                goodSince ||= at;
                if (at - goodSince >= HEALTHY_AFTER) tries = 0;
                return 'ok';
            }
            log(`rig: nothing ${stopped.join(' or ')} for ${STALLED_AFTER} ms, ${status.session || 'no session details'}`);
            seen = null;
            goodSince = 0;
            if (tries >= TRIES) return 'give-up';
            tries++;
            return 'restart';
        },
        /** Forgets the counts: the app was away, or the rig was opened again. */
        pause() { seen = null; goodSince = 0; },
        /** The rig was turned on by hand or off. */
        reset() { this.pause(); tries = 0; said = null; },
    };
}
