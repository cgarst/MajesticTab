// tuner.js
// Vanilla JavaScript port of PitchCraft by Niki Indjov (MIT License)
// Integrated into MajesticTab with dynamic track tuning detection from loaded Guitar Pro tabs.

import { formatTuningFromMidi, getTuningInfo, getInstrumentMode, getDefaultTuning, KNOWN_TUNINGS } from '../utils/tuningUtils.js';
import { fretboardController } from '../fretboard/fretboardController.js';
import { updateUrl, clearUrl } from '../utils/urlRouter.js';
import { setAudioSessionCapture, configureAudioSession } from '../utils/iosAudioUnlock.js';
import { detectPitch, createPitchTracker, pickTarget } from './pitch.js';
import { pluckSamples, PLUCK_SECONDS, PLUCKS } from './pluck.js';
import { openInput, inputList, rigSamples, RIG_RATE } from './input.js';
import { rigInput } from '../rig/rig.js';

const NOTES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];

const BASE_INSTRUMENTS = [
    {
        id: "guitar",
        name: "Guitar",
        tuning: ["E2", "A2", "D3", "G3", "B3", "E4"],
        description: "Standard 6-string tuning (E A D G B E)",
        strings: 6,
        type: "guitar"
    },
    {
        id: "bass",
        name: "Bass",
        tuning: ["E1", "A1", "D2", "G2"],
        description: "Standard 4-string bass tuning (E A D G)",
        strings: 4,
        type: "bass"
    },
    {
        id: "ukulele",
        name: "Ukulele",
        tuning: ["G4", "C4", "E4", "A4"],
        description: "Standard GCEA tuning",
        strings: 4,
        type: "ukulele"
    },
    {
        id: "banjo",
        name: "Banjo",
        tuning: ["G4", "D3", "G3", "B3", "D4"],
        description: "Open G tuning",
        strings: 5,
        type: "banjo"
    },
    {
        id: "mandolin",
        name: "Mandolin",
        tuning: ["G3", "D4", "A4", "E5"],
        description: "Standard G D A E tuning",
        strings: 4,
        type: "mandolin"
    },
    {
        id: "violin",
        name: "Violin",
        tuning: ["G3", "D4", "A4", "E5"],
        description: "Standard G D A E tuning",
        strings: 4,
        type: "violin"
    },
    {
        id: "viola",
        name: "Viola",
        tuning: ["C3", "G3", "D4", "A4"],
        description: "Standard C G D A tuning",
        strings: 4,
        type: "viola"
    },
    {
        id: "cello",
        name: "Cello",
        tuning: ["C2", "G2", "D3", "A3"],
        description: "Standard C G D A tuning",
        strings: 4,
        type: "cello"
    },
    {
        id: "chromatic",
        name: "Chromatic",
        tuning: [],
        description: "All pitches & octaves, any instrument",
        strings: 0,
        type: "chromatic"
    }
];

const FLAT_TO_SHARP = { Db: 'C#', Eb: 'D#', Gb: 'F#', Ab: 'G#', Bb: 'A#', Cb: 'B', Fb: 'E' };
// Offered in guitar mode when the library doesn't already contain them (strings listed low to high)
const DEFAULT_GUITAR_TUNINGS = [
    { name: 'Standard', strings: ['E2', 'A2', 'D3', 'G3', 'B3', 'E4'] },
    { name: 'Drop D', strings: ['D2', 'A2', 'D3', 'G3', 'B3', 'E4'] },
    { name: 'DADGAD', strings: ['D2', 'A2', 'D3', 'G3', 'A3', 'D4'] },
    { name: 'Open G', strings: ['D2', 'G2', 'D3', 'G3', 'B3', 'D4'] },
    { name: 'Eb Standard', strings: ['Eb2', 'Ab2', 'Db3', 'Gb3', 'Bb3', 'Eb4'] },
    { name: 'D Standard', strings: ['D2', 'G2', 'C3', 'F3', 'A3', 'D4'] },
    { name: 'Standard', strings: ['B1', 'E2', 'A2', 'D3', 'G3', 'B3', 'E4'] },
    { name: 'Drop A', strings: ['A1', 'E2', 'A2', 'D3', 'G3', 'B3', 'E4'] },
    { name: 'Drop G', strings: ['G1', 'D2', 'G2', 'C3', 'F3', 'A3', 'D4'] },
    { name: 'Bb Standard', strings: ['Bb1', 'Eb2', 'Ab2', 'Db3', 'Gb3', 'Bb3', 'Eb4'] },
    { name: 'Open G', strings: ['G1', 'D2', 'G2', 'D3', 'G3', 'B3', 'D4'] },
    { name: 'Standard', strings: ['F#1', 'B1', 'E2', 'A2', 'D3', 'G3', 'B3', 'E4'] },
    { name: 'Drop E', strings: ['E1', 'B1', 'E2', 'A2', 'D3', 'G3', 'B3', 'E4'] },
    { name: 'Double Drop E', strings: ['E1', 'B1', 'E2', 'A2', 'D3', 'G3', 'B3', 'D4'] },
    { name: 'F Standard', strings: ['F1', 'Bb1', 'Eb2', 'Ab2', 'Db3', 'Gb3', 'Bb3', 'Eb4'] },
    { name: 'Open F#', strings: ['F#1', 'C#2', 'F#2', 'C#3', 'F#3', 'A#3', 'C#4', 'F#4'] }
];
const REFERENCE_A = 440;
const DETECT_INTERVAL_MS = 45;
const TONE_TAIL_MS = 300;     // the reference tone is still in the microphone buffer this long after it stops

const DEFAULT_BASS_TUNINGS = [
    { name: 'Standard', strings: ['B0', 'E1', 'A1', 'D2', 'G2'] },
    { name: 'Standard', strings: ['B0', 'E1', 'A1', 'D2', 'G2', 'C3'] }
];
const STRING_COUNTS_BY_MODE = { guitar: [6, 7, 8], bass: [4, 5, 6] };
const DEFAULT_STRING_COUNT = { guitar: 6, bass: 4 };

function midiToNoteName(m) {
    return `${NOTES[((m % 12) + 12) % 12]}${Math.floor(m / 12) - 1}`;
}

// Library tunings only store pitch classes, so choose octaves that ascend from a plausible lowest string.
function noteLettersToStrings(letters) {
    const n = letters.length;
    const base = n <= 5 ? 23 : n === 6 ? 34 : 26;
    const out = [];
    let prev = null;
    for (const letter of letters) {
        const pc = NOTES.indexOf(FLAT_TO_SHARP[letter] || letter);
        if (pc < 0) return null;
        let m = prev === null ? base + (((pc - base) % 12) + 12) % 12 : prev + 1 + (((pc - prev - 1) % 12) + 12) % 12;
        out.push(m);
        prev = m;
    }
    return out.map(midiToNoteName);
}

class PitchCraftTunerController {
    constructor() {
        this.instruments = [...BASE_INSTRUMENTS];
        this.selectedInstrument = BASE_INSTRUMENTS[0];
        this.selectedStringIndex = null;
        this.mode = getInstrumentMode();
        this.stringCount = DEFAULT_STRING_COUNT[this.mode];
        this.chosenStringCount = null;  // picked in the tuner, kept until the app closes
        this.trackInstruments = [];
        this.libraryTunings = [];

        this.isListening = false;
        this.audioContext = null;
        this.analyser = null;
        this.mediaStream = null;
        this.sourceNode = null;
        this.startingToken = null;
        this.listenToken = 0;
        this.micMessage = '';
        this.animFrameId = null;
        this.detectedNote = null;
        this.tracker = createPitchTracker();
        this.targetNote = null;
        this.toneEndedAt = 0;

        this.initialized = false;
    }

    init() {
        if (this.initialized) return;
        this.initialized = true;

        this.bindGlobalEvents();
    }

    bindGlobalEvents() {
        // Tuner button in top bar
        document.getElementById('tunerToggleBtn')?.addEventListener('click', () => {
            this.open();
        });

        // Close button inside modal
        document.getElementById('tunerModalCloseBtn')?.addEventListener('click', () => {
            this.close();
        });

        // Close on backdrop click
        const backdrop = document.getElementById('tunerModal');
        backdrop?.addEventListener('click', (e) => {
            if (e.target === backdrop && !backdrop.classList.contains('tool-embedded')) {
                this.close();
            }
        });

        // The microphone is held only while the tuner is in front: let go in the background, take it again on return
        const resume = () => {
            if (!document.hidden && this.isOpen()) this.startListening();
        };
        document.addEventListener('visibilitychange', () => {
            if (!document.hidden) return resume();
            this.stopListening();
            this.stopTone();
        });
        window.addEventListener('focus', resume);
        // An interface plugged in or pulled out while the tuner listens: choose again
        navigator.mediaDevices?.addEventListener?.('devicechange', async () => {
            if (!this.mediaStream) return;
            const list = await inputList();
            if (this.mediaStream && list !== this.inputs) this.restartListening();
        });
        // Opened without a press (a link to the tuner), the audio engine waits for one
        document.addEventListener('pointerdown', () => {
            if (this.audioContext?.state === 'suspended') this.audioContext.resume().catch(() => {});
        }, true);

        // A plays every string, or stops. It works from the library tunings list too, which keeps focus after a choice.
        document.addEventListener('keydown', (e) => {
            if (e.key.toLowerCase() !== 'a' || e.ctrlKey || e.metaKey || e.altKey || e.repeat || !this.isOpen()) return;
            const t = e.target;
            const inTuner = document.getElementById('tunerModal').contains(t);
            if (!inTuner && (t.matches?.('input, textarea, select') || t.isContentEditable)) return;
            if (!this.selectedInstrument?.tuning?.length) return;
            e.preventDefault();
            this.playAll();
        });

        // Escape key to close
        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape') {
                const modal = document.getElementById('tunerModal');
                if (modal && modal.style.display !== 'none') {
                    this.close();
                }
            }
        });
    }

    /**
     * Inspect active score & fretboard controller to build dynamic Track Tuning instruments
     * for ALL non-percussion tracks in the opened score.
     */
    buildTrackInstruments() {
        const score = fretboardController?.activeScore || window.gpState?.api?.score;
        const visibleTracks = fretboardController?.visibleTracks || [];
        const allTracks = score?.tracks || window.gpState?.api?.tracks || visibleTracks;

        if (!allTracks || allTracks.length === 0 || !fretboardController?.isScoreAvailable) {
            return [];
        }

        const instruments = [];
        const seenTunings = new Set();

        const processTrack = (track, trackIdx) => {
            if (!track || track.isPercussion) return;

            let rawTuningsList = [];
            for (const staff of (track.staves || [])) {
                if (staff.isPercussion) continue;
                if (staff.stringTuning?.tunings && staff.stringTuning.tunings.length > 0) {
                    rawTuningsList.push(staff.stringTuning.tunings);
                } else if (Array.isArray(staff.tuning) && staff.tuning.length > 0) {
                    rawTuningsList.push(staff.tuning);
                }
            }

            if (rawTuningsList.length === 0 && Array.isArray(track.tuning) && track.tuning.length > 0) {
                rawTuningsList.push(track.tuning);
            }

            // Fallback to fretboardController.tuning if this is the primary visible track and no staff tuning found
            if (rawTuningsList.length === 0 && track === visibleTracks[0] && Array.isArray(fretboardController?.tuning)) {
                rawTuningsList.push(fretboardController.tuning);
            }

            for (let sIdx = 0; sIdx < rawTuningsList.length; sIdx++) {
                const rawTunings = rawTuningsList[sIdx];
                if (!Array.isArray(rawTunings) || rawTunings.length === 0) continue;

                // Normalize order from lowest string to highest string for tuner string layout
                let midiOrder = [...rawTunings];
                if (midiOrder[0] > midiOrder[midiOrder.length - 1]) {
                    midiOrder.reverse();
                }

                const tuningKey = midiOrder.join(',');
                const trackName = (track.name || `Track ${trackIdx + 1}`).trim();
                const dedupKey = `${trackName}:${tuningKey}`;
                if (seenTunings.has(dedupKey)) continue;
                seenTunings.add(dedupKey);

                // Convert MIDI pitches to note names e.g. E2, A2, D3, etc.
                const stringNotes = midiOrder.map(m => {
                    const noteName = NOTES[((m % 12) + 12) % 12];
                    const octave = Math.floor(m / 12) - 1;
                    return `${noteName}${octave}`;
                });

                const formattedTuningName = formatTuningFromMidi(rawTunings) || 'Custom';
                const isBass = midiOrder.length <= 5 && (midiOrder[0] < 36 || trackName.toLowerCase().includes('bass'));

                instruments.push({
                    id: `track-tuning-${track.index ?? trackIdx}-${sIdx}`,
                    name: allTracks.length > 1 ? `${trackName}: ${formattedTuningName}` : `Track: ${formattedTuningName}`,
                    tuning: stringNotes,
                    description: `${trackName} tuning (${stringNotes.join(' ')})`,
                    strings: stringNotes.length,
                    type: isBass ? 'bass' : 'guitar',
                    isTrackTuning: true,
                    trackName,
                    trackIndex: track.index ?? trackIdx
                });
            }
        };

        // First process visible tracks (so primary visible track appears first)
        visibleTracks.forEach((t, i) => processTrack(t, t.index ?? i));

        // Then process any other tracks in the score
        allTracks.forEach((t, i) => processTrack(t, t.index ?? i));

        // Only tracks matching the user's guitar/bass mode; tracks sharing a tuning collapse into one pill
        const merged = new Map();
        for (const inst of instruments) {
            if ((inst.type === 'bass') !== (this.mode === 'bass')) continue;
            const key = inst.tuning.join(',');
            const existing = merged.get(key);
            if (!existing) {
                inst.trackNames = [inst.trackName];
                merged.set(key, inst);
            } else if (!existing.trackNames.includes(inst.trackName)) {
                existing.trackNames.push(inst.trackName);
            }
        }
        for (const inst of merged.values()) {
            if (inst.trackNames.length > 1) {
                const tuningName = formatTuningFromMidi(inst.tuning.map(n => this.noteToMidi(n))) || 'Custom';
                inst.name = `${tuningName} (${inst.trackNames.length} tracks)`;
                inst.description = `${inst.trackNames.join(', ')} (${inst.tuning.join(' ')})`;
            }
        }
        return [...merged.values()];
    }

    noteToMidi(noteStr) {
        const m = noteStr.match(/^([A-G][#b]?)(-?[0-9])$/);
        const pc = NOTES.indexOf(FLAT_TO_SHARP[m[1]] || m[1]);
        return (parseInt(m[2], 10) + 1) * 12 + pc;
    }

    isOpen() {
        const modal = document.getElementById('tunerModal');
        return Boolean(modal) && modal.style.display !== 'none';
    }

    /**
     * Open Tuner Modal and refresh instrument list
     */
    open() {
        const modal = document.getElementById('tunerModal');
        if (!modal) return;

        this.mode = getInstrumentMode();
        // The count chosen here, else the one in Settings ('native' means the usual six, or four on bass)
        const usual = getDefaultTuning(this.mode);
        const wanted = this.chosenStringCount ?? KNOWN_TUNINGS.find((t) => t.shortName === usual)?.midi.length ?? parseInt(usual, 10);
        this.stringCount = STRING_COUNTS_BY_MODE[this.mode].includes(wanted) ? wanted : DEFAULT_STRING_COUNT[this.mode];

        // Build track instruments for all tracks in opened score
        this.trackInstruments = this.buildTrackInstruments();
        this.refreshInstrumentList();
        if (this.trackInstruments.length > 0) {
            this.selectedInstrument = this.trackInstruments[0];
            this.stringCount = this.selectedInstrument.strings;
        } else if (this.selectedInstrument?.strings !== this.stringCount || this.selectedInstrument.isTrackTuning
                || (this.selectedInstrument.type === 'bass') !== (this.mode === 'bass')) {
            this.selectedInstrument = this.pickDefaultForStringCount(this.stringCount);
        }

        this.loadLibraryTunings().then(() => {
            if (!this.selectedInstrument?.isTrackTuning) {
                this.selectedInstrument = this.pickDefaultForStringCount(this.stringCount);
            }
            if (modal.style.display !== 'none') this.renderModalContent();
        });

        this.selectedStringIndex = null;
        this.renderModalContent();

        modal.style.display = 'flex';
        modal.setAttribute('aria-hidden', 'false');
        document.getElementById('tunerToggleBtn')?.classList.add('active');
        updateUrl('tools', 'tuner');

        // Accessibility focus
        document.getElementById('tunerModalCloseBtn')?.focus();

        this.startListening();
    }

    /**
     * Close Tuner Modal and terminate microphone
     */
    close() {
        this.stopTone();
        this.stopListening();

        const modal = document.getElementById('tunerModal');
        const wasEmbedded = modal?.classList.contains('tool-embedded');
        if (modal) {
            modal.style.display = 'none';
            modal.setAttribute('aria-hidden', 'true');
        }
        document.getElementById('tunerToggleBtn')?.classList.remove('active');
        if (wasEmbedded) return;

        const libPage = document.getElementById('libraryPage');
        if (libPage && libPage.style.display !== 'none') {
            import('../libraryModal.js').then(m => {
                const view = m.getActiveLibraryView?.() || 'library';
                if (view !== 'tools') updateUrl(view);
            });
        } else {
            clearUrl();
        }
    }

    refreshInstrumentList() {
        this.instruments = [...this.trackInstruments, ...this.libraryTunings, ...BASE_INSTRUMENTS];
    }

    async loadLibraryTunings() {
        const counts = new Map();
        try {
            const { getLibraryTuningsHierarchy } = await import('../libraryStore.js');
            const { tunings } = await getLibraryTuningsHierarchy(this.mode);
            for (const g of tunings) counts.set(g.key, g);
        } catch (e) {
            console.warn('[Tuner] Could not load library tunings:', e);
        }

        const list = [];
        for (const g of counts.values()) {
            const info = getTuningInfo(g.key);
            const strings = info?.strings
                ? [...info.strings].reverse()
                : noteLettersToStrings((g.notes || '').split(/\s+/).filter(Boolean));
            if (!strings || strings.length === 0) continue;
            const isBass = this.mode === 'bass';
            list.push({
                id: `lib-tuning-${g.key}`,
                name: g.name || g.notes,
                tuning: strings,
                description: `${g.songs.length} ${g.songs.length === 1 ? 'song' : 'songs'} in library (${strings.join(' ')})`,
                strings: strings.length,
                type: isBass ? 'bass' : 'guitar',
                isLibraryTuning: true,
                songCount: g.songs.length
            });
        }
        list.sort((a, b) => b.songCount - a.songCount || a.name.localeCompare(b.name));

        const seen = new Set(list.map(t => t.tuning.map(n => this.noteToMidi(n)).join(',')));
        for (const d of this.mode === 'bass' ? DEFAULT_BASS_TUNINGS : DEFAULT_GUITAR_TUNINGS) {
            if (seen.has(d.strings.map(n => this.noteToMidi(n)).join(','))) continue;
            list.push({
                id: `default-tuning-${d.strings.length}-${d.name}`,
                name: d.name,
                tuning: d.strings,
                description: `${d.strings.length}-string ${d.name} (${d.strings.join(' ')})`,
                strings: d.strings.length,
                type: this.mode,
                isLibraryTuning: true,
                songCount: 0
            });
        }
        this.libraryTunings = list;
        this.refreshInstrumentList();
    }

    pickDefaultForStringCount(count) {
        const lib = this.libraryTunings.find(t => t.strings === count);
        if (lib) return lib;
        return BASE_INSTRUMENTS.find(i => i.id === this.mode) || BASE_INSTRUMENTS[0];
    }

    setStringCount(count) {
        this.stopTone();
        this.stringCount = count;
        this.chosenStringCount = count;
        const current = this.selectedInstrument;
        if (!current || current.strings !== count) {
            this.selectedInstrument = this.pickDefaultForStringCount(count);
        }
        this.selectedStringIndex = null;
        this.renderModalContent();
    }

    selectInstrument(inst) {
        this.stopTone();
        this.selectedInstrument = inst;
        if (STRING_COUNTS_BY_MODE[this.mode].includes(inst.strings)) {
            this.stringCount = inst.strings;
        }
        this.selectedStringIndex = null;
        this.renderModalContent();
    }

    /**
     * Calculate target frequency for a scientific pitch string e.g. "E2"
     */
    getNoteFrequency(noteStr) {
        const match = noteStr.match(/^([A-G][#b]?)(-?[0-9])$/);
        if (!match) return 440;
        const note = FLAT_TO_SHARP[match[1]] || match[1];
        const octave = parseInt(match[2], 10);
        const noteIndex = NOTES.indexOf(note);
        if (noteIndex === -1) return 440;
        const semitonesFromA4 = (octave - 4) * 12 + (noteIndex - 9);
        return REFERENCE_A * Math.pow(2, semitonesFromA4 / 12);
    }

    /**
     * Pluck each note twice, one after the other. onEnd runs when they have sounded out, not when stopTone() cuts
     * them short. One buffer holds them all: a later note would otherwise need a new press to be heard on iOS.
     */
    playTone(freqs, onEnd) {
        this.stopTone();
        try {
            configureAudioSession(); // heard with the silent switch on
            const ctx = new (window.AudioContext || window.webkitAudioContext)();
            const notes = freqs.map(freq => pluckSamples(freq, ctx.sampleRate));
            const buffer = ctx.createBuffer(1, notes[0].length * notes.length, ctx.sampleRate);
            notes.forEach((samples, i) => buffer.getChannelData(0).set(samples, i * samples.length));
            const source = ctx.createBufferSource();
            source.buffer = buffer;
            const gain = ctx.createGain();
            source.connect(gain);
            gain.connect(ctx.destination);
            const tone = { ctx, source, gain };
            source.onended = () => {
                if (this.tone !== tone) return;
                this.stopTone();
                onEnd?.();
            };
            source.start();
            this.tone = tone;
        } catch (err) {
            console.warn('Tone playback failed:', err);
        }
    }

    stopTone() {
        const tone = this.tone;
        this.tone = null;
        this.showSounding(null);
        this.showPlayingAll(false);
        if (!tone) return;
        this.toneEndedAt = performance.now();
        try {
            const t = tone.ctx.currentTime;
            tone.gain.gain.cancelScheduledValues(t);
            tone.gain.gain.setValueAtTime(Math.max(tone.gain.gain.value, 0.0001), t);
            tone.gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.08);
            tone.source.stop(t + 0.1);
            setTimeout(() => { try { tone.ctx.close(); } catch (_) {} }, 200);
        } catch (_) {}
    }

    /** Fill the button of the string that is sounding, or none. */
    showSounding(index) {
        this.selectedStringIndex = index;
        document.querySelectorAll('.tuner-string-btn').forEach((b, i) => b.classList.toggle('active', i === index));
    }

    showPlayingAll(playing) {
        const btn = document.getElementById('tunerPlayAllBtn');
        if (!btn) return;
        btn.classList.toggle('active', playing);
        btn.querySelector('.tuner-play-all-label').textContent = playing ? 'Stop' : 'Play all';
    }

    /** Every string from the lowest note to the highest; a second call stops. */
    playAll() {
        const btn = document.getElementById('tunerPlayAllBtn');
        if (!btn) return;
        if (btn.classList.contains('active')) {
            this.stopTone();
            return;
        }
        const freqs = this.selectedInstrument.tuning.map(n => this.getNoteFrequency(n));
        const order = freqs.map((_, i) => i).sort((a, b) => freqs[a] - freqs[b]);
        this.playTone(order.map(i => freqs[i]), () => {});
        const tone = this.tone;
        if (!tone) return;
        btn.style.setProperty('--tone-duration', `${PLUCK_SECONDS * PLUCKS * order.length}s`);
        this.showPlayingAll(true);

        // The string buttons follow the audio clock
        const startedAt = tone.ctx.currentTime;
        let shown = -1;
        const follow = () => {
            if (this.tone !== tone) return;
            const n = Math.min(order.length - 1, Math.floor((tone.ctx.currentTime - startedAt) / (PLUCK_SECONDS * PLUCKS)));
            if (n !== shown) {
                shown = n;
                this.showSounding(order[n]);
            }
            requestAnimationFrame(follow);
        };
        follow();
    }

    /**
     * Start pitch detection, on NAM Rig's input where there is one (input.js)
     */
    async startListening() {
        // A request still waiting counts only if nothing has stopped it since
        if (this.isListening || this.startingToken === this.listenToken) return;
        const startToken = ++this.listenToken;
        this.startingToken = startToken;
        this.micMessage = '';
        try {
            // A running rig has the input already, on Windows to itself
            const heard = await rigSamples();
            if (startToken !== this.listenToken) return;
            if (heard) return this.detect(rigSamples, RIG_RATE);

            const rig = await rigInput().catch(() => null);
            if (startToken !== this.listenToken) return;
            setAudioSessionCapture(true);
            const { stream, channel } = await openInput(rig);
            const inputs = await inputList();
            // Stop was requested while the permission prompt / capture start was pending
            if (startToken !== this.listenToken) {
                stream.getTracks().forEach(t => t.stop());
                return;
            }
            this.mediaStream = stream;
            this.inputs = inputs;
            const [track] = stream.getAudioTracks();
            if (track) track.onended = () => { if (this.mediaStream === stream) this.restartListening(); };

            const audioContext = new (window.AudioContext || window.webkitAudioContext)();
            this.audioContext = audioContext;
            // Created after the permission prompt, so it may start suspended
            if (audioContext.state === 'suspended') audioContext.resume().catch(() => {});

            const analyser = audioContext.createAnalyser();
            // About 85 ms: two and a half periods of the lowest bass string
            analyser.fftSize = audioContext.sampleRate > 50000 ? 8192 : 4096;
            this.analyser = analyser;

            const source = audioContext.createMediaStreamSource(stream);
            this.sourceNode = source;
            const channels = track?.getSettings?.().channelCount || 1;
            if (channels > 1) {
                // An interface's inputs are separate instruments, so hear one rather than their mix
                const splitter = audioContext.createChannelSplitter(channels);
                source.connect(splitter);
                splitter.connect(analyser, channel < channels ? channel : 0);
            } else {
                source.connect(analyser);
            }

            const buf = new Float32Array(analyser.fftSize);
            this.detect(() => {
                analyser.getFloatTimeDomainData(buf);
                return buf;
            }, audioContext.sampleRate);
        } catch (err) {
            console.error("Microphone access failed:", err);
            if (startToken !== this.listenToken) return;
            // Say what is wrong in words; the raw error stays in the console above
            let message = 'Microphone unavailable.';
            if (!navigator.mediaDevices) message = 'The microphone is not available here.';
            else if (['NotAllowedError', 'SecurityError', 'PermissionDeniedError'].includes(err?.name)) message = 'Microphone access is blocked. Allow it in your system settings.';
            else if (['NotFoundError', 'OverconstrainedError', 'DevicesNotFoundError'].includes(err?.name)) message = 'No microphone found.';
            this.stopListening();
            this.micMessage = message;
            this.resetPitchUI();
        } finally {
            if (this.startingToken === startToken) this.startingToken = null;
        }
    }

    /** Reads the input's newest samples over and over; `read` gives null when the rig it reads has stopped. */
    detect(read, sampleRate) {
        this.isListening = true;
        this.resetDetection();
        const token = this.listenToken;
        let detectedAt = 0;
        let reading = false;

        const tick = async () => {
            if (token !== this.listenToken) return;
            this.animFrameId = requestAnimationFrame(tick);

            const now = performance.now();
            if (reading || now - detectedAt < DETECT_INTERVAL_MS) return;
            detectedAt = now;
            reading = true;
            const samples = await read();
            reading = false;
            if (token !== this.listenToken) return;
            if (!samples) return this.restartListening();

            const { freq, rms } = detectPitch(samples, sampleRate);
            this.updateVolumeUI(rms);

            // The reference tone would read as a string in perfect tune
            if (this.tone || now - this.toneEndedAt < TONE_TAIL_MS) return;
            this.showPitch(freq > 0 ? 69 + 12 * Math.log2(freq / REFERENCE_A) : null, now);
        };

        tick();
    }

    restartListening() {
        this.stopListening();
        this.startListening();
    }

    /**
     * Stop listening
     */
    stopListening() {
        // Invalidate any capture request still waiting on getUserMedia
        this.listenToken++;
        if (this.animFrameId) {
            cancelAnimationFrame(this.animFrameId);
            this.animFrameId = null;
        }
        // iOS WKWebView keeps the mic indicator on until the source is disconnected
        // and every capture track is both disabled and stopped.
        if (this.sourceNode) {
            try { this.sourceNode.disconnect(); } catch (_) {}
            this.sourceNode = null;
        }
        if (this.mediaStream) {
            this.mediaStream.getTracks().forEach(t => {
                t.enabled = false;
                t.stop();
            });
            this.mediaStream = null;
        }
        if (this.analyser) {
            try { this.analyser.disconnect(); } catch (_) {}
            this.analyser = null;
        }
        if (this.audioContext) {
            try { this.audioContext.close(); } catch (_) {}
            this.audioContext = null;
        }

        setAudioSessionCapture(false);
        this.isListening = false;
        this.detectedNote = null;
        this.tracker.reset();
        this.targetNote = null;

        this.resetPitchUI();
        this.updateVolumeUI(0);
    }

    resetDetection() {
        this.tracker.reset();
        this.targetNote = null;
        this.detectedNote = null;
        this.resetPitchUI();
    }

    showPitch(reading, now) {
        const midi = this.tracker.push(reading, now);
        if (midi === null) {
            if (this.detectedNote) this.resetDetection();
            return;
        }
        const strings = (this.selectedInstrument?.tuning || []).map(n => this.noteToMidi(n));
        const { note, cents, stringIndex } = pickTarget(midi, strings, this.targetNote);
        this.targetNote = note;
        this.detectedNote = {
            note: NOTES[((note % 12) + 12) % 12],
            octave: Math.floor(note / 12) - 1,
            cents,
            stringIndex
        };
        this.updatePitchUI(this.detectedNote);
    }

    updateVolumeUI(rms) {
        // In decibels, so a quiet instrument still moves the meter
        const volume = rms > 0 ? Math.max(0, Math.min(1, (20 * Math.log10(rms) + 60) / 48)) : 0;
        const bars = document.querySelectorAll('.tuner-vol-bar');
        const activeCount = Math.round(volume * bars.length);
        bars.forEach((bar, idx) => {
            const isActive = idx < activeCount;
            bar.classList.toggle('is-active', isActive);
            const height = Math.max(4, (isActive ? (idx + 1) / bars.length : 0.15) * 20);
            bar.style.height = `${height}px`;
        });
    }

    updatePitchUI(noteInfo) {
        const needle = document.getElementById('tunerNeedle');
        const noteEl = document.getElementById('tunerBigNote');
        const octaveEl = document.getElementById('tunerBigOctave');
        const statusEl = document.getElementById('tunerStatusReadout');
        const centsEl = document.getElementById('tunerCentsReadout');

        if (!needle || !noteEl) return;

        document.querySelectorAll('.tuner-string-btn').forEach((b, i) => {
            b.classList.toggle('is-heard', i === noteInfo.stringIndex);
        });

        // Needle position (-50 to +50 cents mapped to 0% to 100%)
        const clampedCents = Math.max(-50, Math.min(50, noteInfo.cents));
        needle.style.setProperty('--needle', `${clampedCents}%`);
        const meter = document.getElementById('tunerCentsMeter');
        if (meter) {
            meter.setAttribute('aria-valuenow', String(noteInfo.cents));
            meter.setAttribute('aria-valuetext', `${Math.abs(noteInfo.cents)} cents ${noteInfo.cents > 0 ? 'sharp' : noteInfo.cents < 0 ? 'flat' : 'in tune'}`);
        }

        // Note and Octave
        noteEl.textContent = noteInfo.note;
        if (octaveEl) octaveEl.textContent = noteInfo.octave;

        const absCents = Math.abs(noteInfo.cents);
        let statusText = '';
        let statusClass = '';

        // Once in tune it stays so a little past the mark, so the word does not flicker
        if (absCents <= (noteEl.classList.contains('is-in-tune') ? 8 : 5)) {
            statusText = 'In tune';
            statusClass = 'tuner-status-in-tune';
        } else if (absCents <= 15) {
            statusText = noteInfo.cents > 0 ? 'Slightly sharp' : 'Slightly flat';
            statusClass = 'tuner-status-almost';
        } else {
            statusText = noteInfo.cents > 0 ? 'Too sharp' : 'Too flat';
            statusClass = 'tuner-status-off';
        }

        // The needle is the playhead: it keeps the one hue. In tune is said in words, never by color alone.
        noteEl.classList.toggle('is-in-tune', statusClass === 'tuner-status-in-tune');
        noteEl.classList.remove('is-idle');

        if (statusEl) {
            statusEl.textContent = statusText;
            statusEl.className = `tuner-status-readout ${statusClass}`;
        }

        if (centsEl) {
            centsEl.textContent = `${noteInfo.cents > 0 ? '+' : ''}${noteInfo.cents} cents`;
        }
    }

    resetPitchUI() {
        const needle = document.getElementById('tunerNeedle');
        const noteEl = document.getElementById('tunerBigNote');
        const octaveEl = document.getElementById('tunerBigOctave');
        const statusEl = document.getElementById('tunerStatusReadout');
        const centsEl = document.getElementById('tunerCentsReadout');

        document.querySelectorAll('.tuner-string-btn.is-heard').forEach(b => b.classList.remove('is-heard'));

        if (needle) {
            needle.style.setProperty('--needle', '0%');
            const meter = document.getElementById('tunerCentsMeter');
            meter?.setAttribute('aria-valuenow', '0');
            meter?.setAttribute('aria-valuetext', 'No note');
        }
        if (noteEl) { noteEl.textContent = '—'; noteEl.classList.remove('is-in-tune'); noteEl.classList.add('is-idle'); }
        if (octaveEl) octaveEl.textContent = '';
        if (statusEl) {
            statusEl.textContent = this.micMessage || 'Waiting for audio';
            statusEl.className = 'tuner-status-readout';
        }
        if (centsEl) centsEl.textContent = '';
    }

    renderModalContent() {
        const container = document.getElementById('tunerModalBody');
        if (!container) return;
        this.stopTone();

        const inst = this.selectedInstrument;

        // 1. Track tuning pills, string-count pill and a dropdown of library tunings (most common first)
        const renderChip = (item) => {
            const isActive = item.id === inst.id;
            const isTrack = Boolean(item.isTrackTuning);
            return `
            <button type="button" class="ref-chip tuner-inst-chip ${isActive ? 'active' : ''} ${isTrack ? 'is-track-chip' : ''}" data-tuner-inst="${item.id}" aria-pressed="${isActive}" title="${item.description}">${item.name}</button>
            `;
        };
        const trackChipsHtml = this.trackInstruments.map(renderChip).join('');
        const libraryItems = this.libraryTunings.filter(t => t.strings === this.stringCount);
        const libraryActive = libraryItems.some(t => t.id === inst.id);
        const libraryOptionsHtml = libraryItems.map(t =>
            `<option value="${t.id}" ${t.id === inst.id ? 'selected' : ''}>${t.name}</option>`).join('');
        const countPillHtml = STRING_COUNTS_BY_MODE[this.mode].map(n => `
            <button type="button" class="ref-chip ${n === this.stringCount ? 'active' : ''}" data-tuner-string-count="${n}" aria-pressed="${n === this.stringCount}">${n}</button>
        `).join('');

        // 2. String buttons for reference tone playback
        const stringsHtml = (inst.tuning && inst.tuning.length > 0)
            ? inst.tuning.map((noteStr, idx) => `
                <button type="button" class="tuner-string-btn" data-tuner-string="${idx}" title="Play ${noteStr} reference tone">
                  <span class="tuner-string-note">${noteStr}</span>
                </button>
                `).join('')
            : '<span class="tuner-chromatic-note">Chromatic mode detects every note in any pitch range.</span>';
        const playAllHtml = inst.tuning?.length ? `
              <button type="button" class="tuner-play-all" id="tunerPlayAllBtn" title="Play every string, lowest first (A)" aria-keyshortcuts="A">
                <span class="tuner-play-all-label">Play all</span>
                <kbd aria-hidden="true">A</kbd>
              </button>` : '';

        container.style.setProperty('--tone-duration', `${PLUCK_SECONDS * PLUCKS}s`);
        container.innerHTML = `
          <div class="tuner-controls-col">
          <!-- Instrument Carousel / Grid -->
          ${trackChipsHtml ? `<div class="tuner-instrument-grid" aria-label="Track tunings">${trackChipsHtml}</div>` : ''}
          <div class="tuner-selector-row">
            <div class="d-flex align-items-center gap-2">
              <span class="tuner-selector-label">Strings</span>
              <div class="ref-chip-row" role="group" aria-label="Number of strings">${countPillHtml}</div>
            </div>
            <select class="form-select tuner-other-select ${libraryActive ? 'active' : ''}" id="tunerLibrarySelect" aria-label="Library tunings">
              <option value="" ${libraryActive ? '' : 'selected'}>Library tunings</option>
              ${libraryOptionsHtml}
            </select>
          </div>

          <!-- Active Instrument Details & String Reference Row -->
          <div class="tuner-instrument-banner">
            <div class="tuner-banner-meta">
              ${(libraryActive && !inst.isTrackTuning) ? '' : `<div class="tuner-banner-title">
                ${inst.name}
                ${inst.isTrackTuning ? '<span class="tuner-active-note">Active track</span>' : ''}
              </div>`}
              <div class="tuner-strings-row" style="--n: ${inst.tuning ? inst.tuning.length : 0};">
                ${stringsHtml}
              </div>
              ${playAllHtml}
            </div>
          </div>

          </div>

          <!-- Real-Time Chromatic Pitch & Cents Display -->
          <div class="tuner-display-card">
            <!-- Cents Meter Bar -->
            <div class="tuner-cents-meter" id="tunerCentsMeter" role="meter" aria-label="Tuning offset in cents" aria-valuemin="-50" aria-valuemax="50" aria-valuenow="0" aria-valuetext="No note">
              <div class="tuner-center-target"></div>
              <div class="tuner-green-zone"></div>
              <div class="tuner-needle" id="tunerNeedle"></div>
              <div class="tuner-tick-marks">
                ${[-40, -30, -20, -10, 0, 10, 20, 30, 40].map(tick => `
                  <div class="tuner-tick ${tick === 0 ? 'is-major' : ''}" style="left: ${50 + tick}%;"></div>
                `).join('')}
              </div>
            </div>

            <!-- Pitch Readout -->
            <div class="tuner-pitch-display">
              <span class="tuner-big-note is-idle" id="tunerBigNote">—</span>
              <span class="tuner-big-octave" id="tunerBigOctave"></span>
            </div>

            <div class="tuner-status-readout" id="tunerStatusReadout" role="status">Waiting for audio</div>
            <div class="tuner-cents-readout" id="tunerCentsReadout"></div>

            <!-- Volume Audio Input Meter -->
            <div class="tuner-volume-meter" aria-hidden="true">
              ${Array.from({ length: 14 }).map(() => '<div class="tuner-vol-bar"></div>').join('')}
            </div>
          </div>
        `;

        // Bind interactive events within freshly rendered body
        container.querySelectorAll('[data-tuner-inst]').forEach(btn => {
            btn.addEventListener('click', () => {
                const instId = btn.dataset.tunerInst;
                const found = this.instruments.find(i => i.id === instId);
                if (found) this.selectInstrument(found);
            });
        });

        container.querySelectorAll('[data-tuner-string-count]').forEach(btn => {
            btn.addEventListener('click', () => this.setStringCount(parseInt(btn.dataset.tunerStringCount, 10)));
        });
        container.querySelector('#tunerLibrarySelect')?.addEventListener('change', (e) => {
            const found = this.libraryTunings.find(i => i.id === e.target.value);
            if (found) this.selectInstrument(found);
        });

        container.querySelectorAll('[data-tuner-string]').forEach(btn => {
            btn.addEventListener('click', () => {
                const strIdx = parseInt(btn.dataset.tunerString, 10);
                // While all are playing, a string press plays that string instead
                const playingAll = container.querySelector('#tunerPlayAllBtn')?.classList.contains('active');
                if (this.selectedStringIndex === strIdx && this.tone && !playingAll) {
                    this.stopTone();
                    return;
                }
                const noteStr = inst.tuning[strIdx];
                if (!noteStr) return;
                this.playTone([this.getNoteFrequency(noteStr)]);
                if (this.tone) this.showSounding(strIdx);
            });
        });
        container.querySelector('#tunerPlayAllBtn')?.addEventListener('click', () => this.playAll());

        // A new tuning starts the reading afresh
        if (this.isListening) this.resetDetection();
        else this.resetPitchUI();
    }
}

export const pitchCraftTuner = new PitchCraftTunerController();

export function initTuner() {
    pitchCraftTuner.init();
}

export function closeTunerModal() {
    pitchCraftTuner.close();
}
