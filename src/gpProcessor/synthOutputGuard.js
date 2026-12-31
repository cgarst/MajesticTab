// gpProcessor/synthOutputGuard.js
// AlphaTab's Web Audio output starts its source only once the audio worklet has loaded. A pause before that stops a
// source that never started, which throws and leaves the output half torn down. The load is slow when a song opens
// while the app is in the background, where the muted warm-up's pause arrives first. A pause that comes early is held
// here until the source has started; a play meanwhile takes back the pause and keeps the start already under way.

const guarded = new WeakSet();

export function guardSynthOutput(output) {
    if (!output || guarded.has(output)) return;
    guarded.add(output);
    const own = { play: output.play, pause: output.pause, destroy: output.destroy };
    let waiting = null; // the source that has not started yet: { source, paused }

    output.play = function () {
        if (waiting && waiting.source === this.source) {
            waiting.paused = false;
            this.activate?.();
            return;
        }
        waiting = null;
        own.play.call(this);
        const source = this.source;
        if (!source?.start) return; // another kind of output
        const start = source.start;
        const pending = waiting = { source, paused: false };
        source.start = (...args) => {
            start.apply(source, args);
            if (waiting !== pending) return;
            waiting = null;
            // after the rest of AlphaTab's start, which connects the worklet and hands it what was queued
            if (pending.paused) queueMicrotask(() => { if (this.source === source) own.pause.call(this); });
        };
    };

    output.pause = function () {
        if (waiting && waiting.source === this.source) waiting.paused = true;
        else own.pause.call(this);
    };

    output.destroy = function () {
        if (waiting) {
            waiting = null;
            this.source = null; // never started, so there is nothing to stop
        }
        own.destroy.call(this);
    };
}
