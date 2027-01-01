// mediaSource.js
// The recording a score is synced to, behind one interface so the follower and the editor don't care which kind of
// source it is (an audio file, a stem set, the audio in the Guitar Pro file, the MIDI):
//   { kind, id, durationMs, getTimeMs(), seek(ms), play(), pause(), setRate(r), getRate(), isPlaying(), isBuffering(),
//     on(cb) -> off, capabilities: { waveform, preciseClock, pitchPreservedRate } }
// One that can shift its pitch (Transpose) also has setTranspose(semitones); an audio element cannot.
// Events passed to `on` callbacks: { type: 'state' | 'time' | 'rate' | 'buffering' | 'ended' }.
// Each source is built in its own file (localAudioSource.js, decodedAudioSource.js, the mix sources); there is nothing to run here.
export {};
