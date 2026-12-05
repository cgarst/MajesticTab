// The metronome click, shared by the player (gpPlayer's playClick) and the Metronome tool, so the two sound the same.

/** Schedules one click on `ctx` at `time` (its clock); the accent is the downbeat. Returns the nodes, to cancel it. */
export function scheduleClickSound(ctx, time, accent) {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'square';
    osc.frequency.value = accent ? 1760 : 1175;
    gain.gain.setValueAtTime(0.0001, time);
    gain.gain.exponentialRampToValueAtTime(accent ? 0.35 : 0.25, time + 0.002);
    gain.gain.exponentialRampToValueAtTime(0.0001, time + 0.05);
    osc.connect(gain).connect(ctx.destination);
    osc.start(time);
    osc.stop(time + 0.06);
    return { osc, gain };
}
