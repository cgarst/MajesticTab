import test from 'node:test';
import assert from 'node:assert/strict';

const listeners = new Map();
const state = {
    hasFocus: true,
    activeElement: null,
    elements: [],
};

globalThis.document = {
    addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
    },
    hasFocus() {
        return state.hasFocus;
    },
    get activeElement() {
        return state.activeElement;
    },
    querySelectorAll(selector) {
        if (selector === '[data-pointer-focus]') {
            return state.elements.filter((el) => el.dataset.pointerFocus !== undefined);
        }
        return [];
    },
};

await import('../src/utils/pointerFocus.js');

function emit(type, event) {
    for (const fn of listeners.get(type) || []) fn(event);
}

function makeSlider() {
    const el = {
        dataset: {},
        closest(selector) {
            return selector === '[role="slider"][tabindex]' ? el : null;
        },
    };
    state.elements.push(el);
    return el;
}

test('pointerFocus keeps mark across window blur/focus and clears on in-window blur or Tab', () => {
    const slider = makeSlider();
    const other = { dataset: {} };

    // 1. Pressing the slider marks it as pointer-focused
    state.hasFocus = true;
    state.activeElement = slider;
    emit('pointerdown', { target: slider });
    assert.equal(slider.dataset.pointerFocus, '1');

    // 2. Switching to another window fires focusout while hasFocus is false and activeElement is still slider
    state.hasFocus = false;
    emit('focusout', { target: slider });
    assert.equal(slider.dataset.pointerFocus, '1');

    // 3. Switching back to the window restores hasFocus without clearing the mark
    state.hasFocus = true;
    assert.equal(slider.dataset.pointerFocus, '1');

    // 4. Moving focus to another element inside the window clears the mark
    state.activeElement = other;
    emit('focusout', { target: slider });
    assert.equal(slider.dataset.pointerFocus, undefined);

    // 5. Pressing Tab clears the mark
    state.activeElement = slider;
    emit('pointerdown', { target: slider });
    assert.equal(slider.dataset.pointerFocus, '1');
    emit('keydown', { key: 'Tab' });
    assert.equal(slider.dataset.pointerFocus, undefined);
});
