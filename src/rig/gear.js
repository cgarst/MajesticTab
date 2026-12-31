// gear.js
// What an amp capture says about itself. A .nam file may name its gear type, which tells whether the cabinet is part
// of the capture. Pure: no DOM.

const CAB = { amp_cab: 'included', amp_pedal_cab: 'included', amp: 'none', preamp: 'none', pedal_amp: 'none' };

/** 'included', 'none' (the capture needs a cabinet after it), or null when the file does not say. */
export function cabOfCapture(bytes) {
    try {
        return CAB[JSON.parse(new TextDecoder().decode(bytes)).metadata?.gear_type] ?? null;
    } catch {
        return null;
    }
}
