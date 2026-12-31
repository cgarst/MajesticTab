import test from 'node:test';
import assert from 'node:assert/strict';
import { classify, mainPart, ranges, CLEAN, RHYTHM, LEAD } from '../src/rig/toneMap.js';
import { parseGpifSounds } from '../src/gpProcessor/gpSoundHints.js';

const chugs = { noteBeats: 8, singles: 0.2, chords: 0.6, fret: 2, expression: 0, density: 2, palmMute: 0.8, letRing: 0 };
const shred = { noteBeats: 16, singles: 1, chords: 0, fret: 14, expression: 3, density: 4, palmMute: 0, letRing: 0 };
const bar = (over = {}) => ({ section: null, sounds: [], programs: [], words: [], notes: chugs, ...over });
const track = (bars, over = {}) => ({ name: 'Guitar 1', sound: '', program: 30, bars, ...over });
const slots = (t) => classify(t).map((b) => b.slot);

test('a sound change outranks a distortion program', () => {
    const t = track([bar(), bar({ sounds: ['Clean'], programs: [30] }), bar(), bar({ sounds: ['Dist'] })]);
    assert.deepEqual(slots(t), [RHYTHM, CLEAN, CLEAN, RHYTHM]);
});

test('a solo section is lead until the next section, whatever the notes', () => {
    const t = track([bar(), bar({ section: 'Guitar Solo' }), bar(), bar({ section: 'Verse' })]);
    assert.deepEqual(slots(t), [RHYTHM, LEAD, LEAD, RHYTHM]);
});

test('a clean solo stays clean', () => {
    assert.deepEqual(slots(track([bar({ section: 'Solo' })], { sound: 'Clean' })), [CLEAN]);
});

test('notes decide when nothing is written, and a one bar fill is left alone', () => {
    const t = track([bar(), bar({ notes: shred }), bar(), bar({ notes: shred }), bar({ notes: shred }), bar({ notes: { noteBeats: 0 } })]);
    assert.deepEqual(slots(t), [RHYTHM, RHYTHM, RHYTHM, LEAD, LEAD, LEAD]);
});

test('ranges split at sections and keep corrections apart', () => {
    const map = classify(track([bar({ section: 'Intro' }), bar(), bar({ section: 'Verse' }), bar()]));
    assert.deepEqual(ranges(map).map((r) => [r.from, r.to, r.section]), [[1, 2, 'Intro'], [3, 4, 'Verse']]);
    assert.deepEqual(ranges(map, { 3: CLEAN, 4: CLEAN })[1], { from: 3, to: 4, slot: CLEAN, why: 'your choice', section: 'Verse' });
});

test('Guitar Pro 7 sound changes are read with their names', () => {
    const xml = `<Track id="0"><Sounds><Sound><Name><![CDATA[Dist]]></Name><Path>p</Path><Role>User</Role><MIDI><Program>30</Program></MIDI></Sound></Sounds>
      <Automations><Automation><Type>Sound</Type><Bar>4</Bar><Value><![CDATA[Guitars/Electric;Clean;User]]></Value></Automation>
      <Automation><Type>Tempo</Type><Bar>0</Bar><Value>120 2</Value></Automation></Automations></Track>`;
    const [sounds] = parseGpifSounds(xml);
    assert.equal(sounds[0].name, 'Dist');
    assert.deepEqual(sounds.changes, [{ bar: 4, name: 'Clean' }]);
});

test('a rhythm part stays rhythm under a solo, and a lead part still plays riffs', () => {
    const solo = [bar({ section: 'Guitar Solo' })];
    assert.deepEqual(slots(track(solo, { name: 'Rhythm Guitar' })), [RHYTHM]);
    assert.deepEqual(slots(track([bar(), bar({ notes: shred })], { name: 'Lead Guitar' })), [RHYTHM, LEAD]);
});

test('the main part takes in every guitar: clean alone, rhythm when driven comes in, lead for solos', () => {
    const rest = { noteBeats: 0 };
    const acoustic = track([bar({ section: 'Intro' }), bar(), bar({ section: 'Guitar Solo' }), bar(), bar({ section: 'Organ Solo' })], { program: 25 });
    const rhythm = track([bar({ section: 'Intro', notes: rest }), bar(), bar({ section: 'Guitar Solo' }), bar(), bar({ section: 'Organ Solo' })], { name: 'Rhythm Guitar' });
    const lead = track([bar({ section: 'Intro', notes: rest }), bar({ notes: rest }), bar({ section: 'Guitar Solo' }), bar({ notes: rest }), bar({ section: 'Organ Solo', notes: rest })], { name: 'Lead Guitar' });
    assert.deepEqual(mainPart([acoustic, rhythm, lead]).map((b) => b.slot), [CLEAN, RHYTHM, LEAD, LEAD, RHYTHM]);
});

test('a single-note line high above the other guitar is lead, without bends or speed', () => {
    const line = { noteBeats: 8, singles: 1, chords: 0, fret: 14, pitch: 66, expression: 0, density: 2, palmMute: 0, letRing: 0 };
    const under = { ...line, fret: 3, pitch: 43 };
    const map = (a, b, name = 'Rhythm') => mainPart([track([bar({ notes: a })]), track([bar({ notes: b })], { name })])[0].slot;
    assert.equal(map(line, under), LEAD);
    assert.equal(map(line, line, 'Guitar 2'), RHYTHM, 'in unison');
    assert.equal(mainPart([track([bar({ notes: line })])])[0].slot, RHYTHM, 'on its own');
});

test('a last chord ringing into a new section does not hold its preset', () => {
    const rest = { noteBeats: 0 };
    const ring = { ...chugs, noteBeats: 1 };
    const guitar = track([bar(), bar({ notes: ring, section: 'III' }), bar({ notes: rest })]);
    const clean = track([bar({ notes: rest }), bar({ section: 'III' }), bar()], { program: 25 });
    assert.deepEqual(mainPart([guitar, clean]).map((b) => b.slot), [RHYTHM, CLEAN, CLEAN]);
});

test('a clean written above the staff lasts until the next section', () => {
    const t = track([bar({ section: 'Clean Interlude' }), bar(), bar({ section: 'Build up' }), bar({ words: ['clean'] }), bar(), bar({ section: 'III' })]);
    assert.deepEqual(slots(t), [CLEAN, CLEAN, RHYTHM, CLEAN, CLEAN, RHYTHM]);
});

test('a solo that holds back for one bar is lead from its first bar', () => {
    const held = { ...shred, fret: 12, expression: 1, density: 1.3 };
    const t = track([bar(), bar({ notes: shred }), bar({ notes: held }), bar({ notes: shred }), bar({ notes: shred })]);
    assert.deepEqual(slots(t), [RHYTHM, LEAD, LEAD, LEAD, LEAD]);
});

test('a part named for both lead and rhythm takes a solo', () => {
    const solo = [bar({ section: 'Solo II' })];
    assert.deepEqual(slots(track(solo, { name: 'Lead / Rhythm Extras' })), [LEAD]);
    const rhythm = track(solo, { name: 'Rhythm Guitar' });
    assert.equal(mainPart([rhythm, track(solo, { name: 'Lead / Rhythm Extras' })])[0].slot, LEAD);
});

test('single lines over a clean guitar are the melody, even from parts called rhythm', () => {
    const line = { noteBeats: 2, singles: 1, chords: 0, fret: 7, pitch: 55, expression: 0, density: 0.5, palmMute: 0, letRing: 0 };
    const clean = track([bar({ notes: { ...line, letRing: 1 } })], { program: 27 });
    const rhythm = (notes) => track([bar({ notes })], { name: 'Rhythm Guitar' });
    assert.equal(mainPart([clean, rhythm(line)])[0].slot, LEAD);
    assert.equal(mainPart([clean, rhythm(line), rhythm(chugs)])[0].slot, RHYTHM, 'another still chugs');
    assert.equal(mainPart([rhythm(line)])[0].slot, RHYTHM, 'no clean under it');
});
