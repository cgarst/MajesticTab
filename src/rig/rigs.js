// rigs.js
// The saved rigs: each is a named set of presets. `settings.presets` is always the chosen rig's own array, so the
// rest of the rig reads and edits it there. An edit is heard at once but kept only when saved. Pure: no DOM, no storage.

const copy = (value) => JSON.parse(JSON.stringify(value));
/** Songs remember the rig picked for them by this. */
const newId = () => `r${Math.random().toString(36).slice(2, 10)}`;

// Each rig's presets as last saved
const saved = new WeakMap();

/** Takes the rig's presets as they are now for its saved ones. */
export const saveRig = (rig) => { saved.set(rig, JSON.stringify(rig.presets)); };
export const isEdited = (rig) => saved.has(rig) && saved.get(rig) !== JSON.stringify(rig.presets);
/** The rig as saved, whatever has been turned since. */
export const storedRig = (rig) => (saved.has(rig) ? { ...rig, presets: JSON.parse(saved.get(rig)) } : rig);

export function revertRig(rig) {
    if (saved.has(rig)) rig.presets = JSON.parse(saved.get(rig));
}

/** A name no rig has yet: `base`, or `base 2`, `base 3` and so on. */
export function freeName(rigs, base) {
    let name = base;
    for (let n = 2; rigs.some((r) => r.name === name); n++) name = `${base} ${n}`;
    return name;
}

export function chooseRig(settings, index) {
    settings.rig = settings.rigs[index] ? index : 0;
    settings.presets = settings.rigs[settings.rig].presets;
}

/** Saved settings over the defaults. Settings from before rigs had names become the first rig. */
export function readRigs(saved, defaults) {
    const { presets, ...base } = defaults;
    const { presets: single, ...kept } = saved || {};
    const settings = { ...base, ...kept };
    if (!settings.rigs?.length) settings.rigs = [{ name: 'My rig', presets: single?.length ? single : presets }];
    for (const rig of settings.rigs) {
        rig.id ||= newId();
        saveRig(rig);
    }
    chooseRig(settings, settings.rig);
    return settings;
}

/** Adds a rig with these presets and chooses it. */
export function addRig(settings, base, presets) {
    settings.rigs.push({ id: newId(), name: freeName(settings.rigs, base), presets: copy(presets) });
    saveRig(settings.rigs[settings.rigs.length - 1]);
    chooseRig(settings, settings.rigs.length - 1);
}

export function renameRig(settings, name) {
    if (name.trim()) settings.rigs[settings.rig].name = name.trim();
}

/** Removes the chosen rig. The last one stays. */
export function removeRig(settings) {
    if (settings.rigs.length < 2) return;
    settings.rigs.splice(settings.rig, 1);
    chooseRig(settings, Math.min(settings.rig, settings.rigs.length - 1));
}
