// pedals.js
// The pedals, knobs and tunings the guitar rig offers. Pure: no DOM.

// Open strings as MIDI numbers, lowest first
export const TUNINGS = [
    { id: 'e', name: 'E standard', notes: [40, 45, 50, 55, 59, 64] },
    { id: 'eb', name: 'E flat standard', notes: [39, 44, 49, 54, 58, 63] },
    { id: 'd', name: 'D standard', notes: [38, 43, 48, 53, 57, 62] },
    { id: 'dropd', name: 'Drop D', notes: [38, 45, 50, 55, 59, 64] },
    { id: 'b7', name: '7 string, B standard', notes: [35, 40, 45, 50, 55, 59, 64] }
];

const knob = (key, label, min, max, step, value, unit = '') => ({ key, label, min, max, step, value, unit });
const mix = (value) => knob('mix', 'Mix', 0, 1, 0.01, value);
const feedback = knob('feedback', 'Feedback', 0, 0.9, 0.01, 0.35);
const time = (key, label) => knob(key, label, 20, 1500, 5, 375, 'ms');

// The pedals the engine has (rig/src/preset.rs), with the same knob names. `after` pedals are stereo and only go after the amp.
export const PEDALS = {
    compressor: { name: 'Compressor', knobs: [knob('threshold_db', 'Threshold', -60, 0, 1, -24, 'dB'), knob('ratio', 'Ratio', 1, 20, 0.5, 4), knob('attack_ms', 'Attack', 0.5, 100, 0.5, 10, 'ms'), knob('release_ms', 'Release', 10, 1000, 10, 100, 'ms'), knob('makeup_db', 'Make-up', 0, 24, 0.5, 0, 'dB')] },
    eq: { name: 'EQ', knobs: [knob('bass_db', 'Bass', -18, 18, 0.5, 0, 'dB'), knob('mid_db', 'Middle', -18, 18, 0.5, 0, 'dB'), knob('treble_db', 'Treble', -18, 18, 0.5, 0, 'dB')] },
    chorus: { name: 'Chorus', knobs: [knob('rate_hz', 'Rate', 0.1, 8, 0.1, 1.5, 'Hz'), knob('depth_ms', 'Depth', 0, 8, 0.1, 1, 'ms'), mix(0.5)] },
    flanger: { name: 'Flanger', knobs: [knob('rate_hz', 'Rate', 0.05, 5, 0.05, 0.25, 'Hz'), knob('depth_ms', 'Depth', 0, 2.9, 0.1, 2, 'ms'), knob('feedback', 'Feedback', -0.95, 0.95, 0.05, 0.5), mix(0.5)] },
    phaser: { name: 'Phaser', knobs: [knob('rate_hz', 'Rate', 0.05, 8, 0.05, 0.5, 'Hz'), knob('feedback', 'Feedback', 0, 0.9, 0.01, 0.5), mix(0.5)] },
    tremolo: { name: 'Tremolo', knobs: [knob('rate_hz', 'Rate', 0.5, 15, 0.1, 5, 'Hz'), knob('depth', 'Depth', 0, 1, 0.01, 0.5)] },
    delay: { name: 'Delay', knobs: [time('left_ms', 'Left'), time('right_ms', 'Right'), feedback, mix(0.25)] },
    tape_delay: { name: 'Tape delay', knobs: [time('time_ms', 'Time'), feedback, knob('drive', 'Drive', 0, 4, 0.1, 0.2), mix(0.25)] },
    ping_pong: { name: 'Ping-pong', after: true, knobs: [time('time_ms', 'Time'), feedback, mix(0.25)] },
    reverb: { name: 'Reverb', after: true, knobs: [knob('size', 'Size', 0, 1, 0.01, 0.5), knob('damping', 'Damping', 0, 1, 0.01, 0.5), mix(0.25)] }
};

// The amp head's own knobs: settings of the preset, not of a pedal
export const PRESET_KNOBS = [
    knob('input_db', 'Drive', -12, 24, 0.5, 0, 'dB'),
    knob('level_db', 'Level', -24, 12, 0.5, 0, 'dB'),
    knob('gate_db', 'Gate', -90, -30, 1, -60, 'dB')
];
