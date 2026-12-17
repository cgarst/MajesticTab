// gamepadManager.js
// Cross-platform game controller manager for MajesticTab (Web, Tauri Linux / Steam Deck, Windows, macOS).
// Uses the W3C Gamepad API with standard XInput / Xbox / Steam Deck controller layout.

import { setSongLayout } from './viewPrefs.js';
import { showToast } from './toast.js';
import { isTvMode } from '../tvMode.js';
import { getDefaultGpDisplayScalePercent } from '../gpProcessor/gpProcessor.js';
import { performAppBack } from './navigationUtils.js';
import { isPhoneReader } from './viewModeUtils.js';

// Controller configuration constants
// Reading mode is remembered across sessions on phones
export const READING_MODE_KEY = 'majestictab.readingMode';
const STICK_DEADZONE = 0.18;
const STICK_NAV_THRESHOLD = 0.45;
const STICK_NAV_RELEASE = 0.25;
const TRIGGER_THRESHOLD = 0.15;
const BUTTON_REPEAT_DELAY_MS = 360;
const BUTTON_REPEAT_INTERVAL_MS = 90;
const ZOOM_REPEAT_INTERVAL_MS = 200;
const VIEW_HOLD_MS = 700;

const COMPOSITE_ROW_SELECTOR = [
    '.library-song-row',
    '.library-card',
    '.library-row-card[tabindex="0"]',
    '.library-row-card.library-row-clickable',
    '.library-row-card[data-row-action]',
    '.library-pinned-card',
    '.library-track-row:not(.is-filtered-out)',
    '.open-file-dropzone',
    '.open-file-provider-item',
    '.theme-card'
].join(', ');

const DUPLICATE_ROW_ACTION_SELECTOR = [
    '.library-pinned-card button',
    '.play-default-tab-btn',
    '.open-recent-btn',
    '.explore-artist-btn',
    '.add-single-song-btn',
    '.explore-band-albums-btn',
    '.add-single-track-btn',
    '.setlist-search-add-btn',
    '#openFileBrowseBtn'
].join(', ');

const PRIMARY_CONTENT_SELECTOR = [
    '.library-pinned-card',
    '.library-card',
    '.library-song-row',
    '.library-row-card[tabindex="0"]',
    '.library-row-card.library-row-clickable',
    '.library-row-card[data-row-action]',
    '.library-track-row:not(.is-filtered-out)',
    '.open-file-dropzone',
    '.open-file-provider-item',
    '.theme-card',
    '#newSetlistBtn',
    '#recentsEmptyOpenBtn'
].join(', ');

import { isSteamDeck, setIsSteamDeck, applyPlatformDefaults } from './platformUtils.js';

export { isSteamDeck, setIsSteamDeck };

let customButtonX = null;
let customButtonY = null;

// Map standard buttons, adjusting X/Y for Steam Deck if hardware inversion occurs
export const GamepadButton = {
    A: 0,
    B: 1,
    get X() { return customButtonX !== null ? customButtonX : (isSteamDeck() ? 3 : 2); }, // Swapped on Steam Deck virtual mapping if needed
    set X(val) { customButtonX = val; },
    get Y() { return customButtonY !== null ? customButtonY : (isSteamDeck() ? 2 : 3); },
    set Y(val) { customButtonY = val; },
    LB: 4,
    RB: 5,
    LT: 6,
    RT: 7,
    VIEW: 8,       // Back / Select / Share
    MENU: 9,       // Start / Options / Hamburger
    L3: 10,        // Left Stick Click
    R3: 11,        // Right Stick Click
    DPAD_UP: 12,
    DPAD_DOWN: 13,
    DPAD_LEFT: 14,
    DPAD_RIGHT: 15,
    GUIDE: 16      // Xbox / Steam Guide
};

// Internal manager state
class GamepadManager {
    constructor() {
        this.connectedGamepads = new Map();
        this.activeGamepadIndex = null;
        this.isPolling = false;
        this.rafId = null;

        // Button tracking: { [index]: { isDown, pressedAt, nextRepeatAt } }
        this.buttonStates = new Map();
        this.leftStickState = { direction: null, pressedAt: 0, nextRepeatAt: 0 };
        this.viewButtonPressedAt = 0;
        this.lastZoomTime = 0;

        // Spatial navigation focus tracking
        this.currentNavElement = null;
        this.lastInputWasNavigation = false;

        // HUD / Top Bar state
        this.isHudHidden = false;
        this.hudTransientTimeout = null;

        // UI elements
        this.topBar = null;
        this.controllerPill = null;
        this.controllerModal = null;
    }

    /**
     * Initialize the controller system
     */
    init() {
        this.topBar = document.getElementById('topBar');
        this.controllerPill = document.getElementById('controllerPill');
        this.controllerModal = document.getElementById('controllerHelpModal');

        // Setup DOM event listeners for controller connections
        // The Controls page lists macOS shortcuts only on a Mac (see .mac-only in design.css)
        document.documentElement.classList.toggle('is-mac', /Mac/i.test(navigator.platform || ''));

        window.addEventListener('gamepadconnected', (e) => this.handleGamepadConnected(e.gamepad));
        window.addEventListener('gamepaddisconnected', (e) => this.handleGamepadDisconnected(e.gamepad));

        window.addEventListener('touchstart', () => {
            this.lastInputWasNavigation = false;
            this.clearNavFocus();
        }, { passive: true });
        window.addEventListener('pointerdown', (e) => {
            if (e.pointerType === 'mouse' || e.pointerType === 'touch' || e.pointerType === 'pen') {
                this.lastInputWasNavigation = false;
                this.clearNavFocus();
            }
        }, { passive: true });
        // Tab starts keyboard navigation; until then a focused button is only left over from a click (WebKitGTK
        // restores focus to the opener when a menu or panel closes) and must not hijack Space or the arrows.
        window.addEventListener('keydown', (e) => {
            if (e.key === 'Tab') this.lastInputWasNavigation = true;
        }, true);
        window.addEventListener('focusin', (e) => {
            if (this.lastInputWasNavigation && e.target && e.target !== document.body && e.target !== document.documentElement) {
                this.applyNavFocusClass(e.target);
            }
        });

        // Keyboard / Game Controller tab switcher
        document.querySelectorAll('input[name="controlsTabRadio"]').forEach(radio => {
            radio.addEventListener('change', () => {
                if (radio.checked) this.setControlsTab(radio.value);
            });
        });


        // Check if gamepads are already available (e.g. page refreshed with controller plugged in)
        this.scanExistingGamepads();

        // Start polling loop
        this.startPolling();
    }

    /**
     * Check navigator.getGamepads() for already-connected controllers
     */
    scanExistingGamepads() {
        if (!navigator.getGamepads) return;
        const gamepads = navigator.getGamepads();
        for (let i = 0; i < gamepads.length; i++) {
            const gp = gamepads[i];
            if (gp) {
                this.handleGamepadConnected(gp);
                break;
            }
        }
    }

    handleGamepadConnected(gamepad) {
        if (!gamepad) return;
        if (/steam/i.test(gamepad.id)) {
            setIsSteamDeck(true);
            applyPlatformDefaults();
        }
        this.connectedGamepads.set(gamepad.index, gamepad);
        if (this.activeGamepadIndex === null) {
            this.activeGamepadIndex = gamepad.index;
        }

        this.updatePillUI(true, gamepad.id);
        // Android TV reports the remote itself as a gamepad, so a toast there would announce the remote on every launch
        if (!isTvMode()) showToast(`Controller connected: ${this.cleanGamepadName(gamepad.id)} — Hold View to see controls`, 'info', 3500);
        this.startPolling();
    }

    handleGamepadDisconnected(gamepad) {
        if (!gamepad) return;
        this.connectedGamepads.delete(gamepad.index);
        if (this.activeGamepadIndex === gamepad.index) {
            const remaining = Array.from(this.connectedGamepads.keys());
            this.activeGamepadIndex = remaining.length > 0 ? remaining[0] : null;
        }

        if (this.connectedGamepads.size === 0) {
            this.updatePillUI(false);
            if (!isTvMode()) showToast('Controller disconnected', 'warning', 2000);
        }
    }

    cleanGamepadName(rawId) {
        if (!rawId) return 'Gamepad';
        if (/steam/i.test(rawId)) return 'Steam Deck / Controller';
        if (/xbox|x-box|xinput/i.test(rawId)) return 'Xbox Controller';
        if (/playstation|dualshock|dualsense/i.test(rawId)) return 'PlayStation Controller';
        return rawId.split('(')[0].trim() || 'Gamepad';
    }

    updatePillUI(isConnected, name = 'Gamepad') {
        if (!this.controllerPill) {
            this.controllerPill = document.getElementById('controllerPill');
        }
        if (this.controllerPill) {
            this.controllerPill.style.display = isConnected ? 'flex' : 'none';
        }
        const nameBadge = document.getElementById('controllerNameBadge');
        if (nameBadge) {
            nameBadge.textContent = this.cleanGamepadName(name);
        }
    }

    /**
     * Main polling animation frame loop
     */
    startPolling() {
        if (this.isPolling) return;
        this.isPolling = true;

        const poll = () => {
            this.pollGamepads();
            this.rafId = requestAnimationFrame(poll);
        };
        this.rafId = requestAnimationFrame(poll);
    }

    stopPolling() {
        this.isPolling = false;
        if (this.rafId) {
            cancelAnimationFrame(this.rafId);
            this.rafId = null;
        }
    }

    pollGamepads() {
        if (!navigator.getGamepads) return;
        const gamepads = navigator.getGamepads();
        let activeGp = null;

        if (this.activeGamepadIndex !== null && gamepads[this.activeGamepadIndex]) {
            activeGp = gamepads[this.activeGamepadIndex];
        } else {
            for (let i = 0; i < gamepads.length; i++) {
                if (gamepads[i]) {
                    activeGp = gamepads[i];
                    this.activeGamepadIndex = i;
                    break;
                }
            }
        }

        if (!activeGp) {
            if (this.connectedGamepads.size > 0) {
                this.connectedGamepads.clear();
                this.updatePillUI(false);
            }
            return;
        }

        if (!isSteamDeck() && activeGp && /steam/i.test(activeGp.id)) {
            setIsSteamDeck(true);
            applyPlatformDefaults();
        }

        // If pill was hidden but gamepad is active, reveal pill
        if (this.controllerPill && this.controllerPill.style.display === 'none') {
            this.updatePillUI(true, activeGp.id);
        }

        const now = performance.now();
        this.processButtons(activeGp, now);
        this.processAxes(activeGp, now);
    }

    processButtons(gp, now) {
        const buttons = gp.buttons;
        if (!buttons || !buttons.length) return;

        for (let i = 0; i < buttons.length; i++) {
            const btn = buttons[i];
            const isDown = typeof btn === 'object' ? (btn.pressed || (typeof btn.value === 'number' && btn.value > 0.3)) : btn > 0.5;
            const state = this.buttonStates.get(i) || { isDown: false, pressedAt: 0, nextRepeatAt: 0 };

            if (isDown) {
                if (!state.isDown) {
                    // Just pressed (Rising edge)
                    state.isDown = true;
                    state.pressedAt = now;
                    state.nextRepeatAt = now + BUTTON_REPEAT_DELAY_MS;
                    this.handleButtonPress(i, false, now);
                } else if (now >= state.nextRepeatAt) {
                    // Repeating hold
                    state.nextRepeatAt = now + BUTTON_REPEAT_INTERVAL_MS;
                    this.handleButtonPress(i, true, now);
                }
            } else {
                if (state.isDown) {
                    // Just released (Falling edge)
                    state.isDown = false;
                    this.handleButtonRelease(i, state.pressedAt, now);
                }
            }

            this.buttonStates.set(i, state);
        }
    }

    handleButtonPress(buttonIndex, isRepeat, now) {
        // Only allow repeats on D-Pad and Shoulder Triggers to prevent accidental re-triggers on action buttons
        if (isRepeat) {
            const repeatable = [
                GamepadButton.DPAD_UP,
                GamepadButton.DPAD_DOWN,
                GamepadButton.DPAD_LEFT,
                GamepadButton.DPAD_RIGHT,
                GamepadButton.LB,
                GamepadButton.RB,
                GamepadButton.LT,
                GamepadButton.RT
            ];
            if (!repeatable.includes(buttonIndex)) return;
        }

        const focusWasHidden = !this.lastInputWasNavigation;
        this.lastInputWasNavigation = true;

        const isModalOpen = this.isAnyModalOpen();
        const isLibOpen = this.isLibraryViewOpen();

        // After a click or on launch no ring is showing, so the first direction press only shows where focus is
        const isDirection = buttonIndex === GamepadButton.DPAD_UP || buttonIndex === GamepadButton.DPAD_DOWN
            || buttonIndex === GamepadButton.DPAD_LEFT || buttonIndex === GamepadButton.DPAD_RIGHT;
        if (isDirection && !isRepeat && focusWasHidden && this.revealFocus()) return;

        switch (buttonIndex) {
            case GamepadButton.Y:
                // Primary requested feature: Toggle Top Bar HUD in score mode
                if (!isLibOpen && !isModalOpen) {
                    this.toggleTopBar();
                } else if (isLibOpen) {
                    // In Library mode, Y toggles Top Bar
                    this.toggleTopBar();
                }
                break;

            case GamepadButton.A:
                this.handleButtonA(isLibOpen, isModalOpen);
                break;

            case GamepadButton.B:
                this.handleButtonB(isLibOpen, isModalOpen);
                break;

            case GamepadButton.X:
                this.handleButtonX(isLibOpen, isModalOpen);
                break;

            case GamepadButton.LB:
            case GamepadButton.LT:
                this.handleButtonLB(isLibOpen, isModalOpen);
                break;

            case GamepadButton.RB:
            case GamepadButton.RT:
                this.handleButtonRB(isLibOpen, isModalOpen);
                break;

            case GamepadButton.VIEW:
                // Track start time for tap vs hold
                this.viewButtonPressedAt = now;
                break;

            case GamepadButton.MENU:
                this.handleButtonMenu(isLibOpen, isModalOpen);
                break;

            case GamepadButton.L3:
                // Toggle Page Mode vs Continuous Scroll
                this.toggleViewMode();
                break;

            case GamepadButton.R3:
                // Reset zoom to 100%
                this.resetZoom();
                break;

            case GamepadButton.DPAD_LEFT:
                this.handleDpadLeft(isLibOpen, isModalOpen);
                break;

            case GamepadButton.DPAD_RIGHT:
                this.handleDpadRight(isLibOpen, isModalOpen);
                break;

            case GamepadButton.DPAD_UP:
                this.handleDpadUp(isLibOpen, isModalOpen);
                break;

            case GamepadButton.DPAD_DOWN:
                this.handleDpadDown(isLibOpen, isModalOpen);
                break;
        }
    }

    handleButtonRelease(buttonIndex, pressedAt, now) {
        const duration = now - pressedAt;

        // View (Back/Select): a tap cycles the audio source, a hold opens the controls guide
        if (buttonIndex === GamepadButton.VIEW) {
            if (duration >= VIEW_HOLD_MS) this.openControlsGuide();
            else this.cycleAudioSource();
        }
    }

    processAxes(gp, now) {
        const axes = gp.axes;
        if (!axes || axes.length < 2) return;

        const leftX = axes[0] || 0;
        const leftY = axes[1] || 0;
        const rightY = axes.length >= 4 ? axes[3] || 0 : 0;

        const isNavMode = this.isSpatialNavActive();

        if (isNavMode) {
            // In Library & Menu Mode: Left Stick performs 2D directional focus navigation (like D-Pad)
            const leftMag = Math.hypot(leftX, leftY);
            const threshold = this.leftStickState.direction ? STICK_NAV_RELEASE : STICK_NAV_THRESHOLD;

            let dir = null;
            if (leftMag >= threshold) {
                if (Math.abs(leftX) > Math.abs(leftY)) {
                    dir = leftX < 0 ? 'left' : 'right';
                } else {
                    dir = leftY < 0 ? 'up' : 'down';
                }
            }

            if (dir !== this.leftStickState.direction) {
                if (dir !== null) {
                    this.leftStickState.direction = dir;
                    this.leftStickState.pressedAt = now;
                    this.leftStickState.nextRepeatAt = now + BUTTON_REPEAT_DELAY_MS;
                    const focusWasHidden = !this.lastInputWasNavigation;
                    this.lastInputWasNavigation = true;
                    if (!(focusWasHidden && this.revealFocus())) this.navigateSpatial(dir);
                } else {
                    this.leftStickState.direction = null;
                    this.leftStickState.pressedAt = 0;
                    this.leftStickState.nextRepeatAt = 0;
                }
            } else if (dir !== null && now >= this.leftStickState.nextRepeatAt) {
                this.leftStickState.nextRepeatAt = now + BUTTON_REPEAT_INTERVAL_MS;
                this.lastInputWasNavigation = true;
                this.navigateSpatial(dir);
            }

            // In Library & Menu Mode: Right Stick Y scrolls the container smoothly
            if (Math.abs(rightY) > STICK_DEADZONE) {
                const normalizedY = (Math.abs(rightY) - STICK_DEADZONE) / (1 - STICK_DEADZONE);
                const signY = Math.sign(rightY);
                const triggerBoost = this.getTriggerScrollMultiplier(gp);
                const scrollDelta = signY * Math.pow(normalizedY, 1.8) * 18 * triggerBoost;
                this.scrollActiveContainer(scrollDelta);
            }
            return;
        }

        // Reset stick navigation state when in Score Mode
        this.leftStickState.direction = null;

        // Score Mode: Left Stick for continuous smooth scroll
        const leftMag = Math.hypot(leftX, leftY);
        if (leftMag > STICK_DEADZONE) {
            const normalizedY = (Math.abs(Math.abs(leftY) - STICK_DEADZONE)) / (1 - STICK_DEADZONE);
            const signY = Math.sign(leftY);
            const triggerBoost = this.getTriggerScrollMultiplier(gp);
            const scrollDelta = signY * Math.pow(normalizedY, 1.8) * 18 * triggerBoost;

            this.scrollActiveContainer(scrollDelta);
        }

        // Score Mode: Right Stick Y for score zoom in/out
        if (Math.abs(rightY) > STICK_DEADZONE + 0.08) {
            if (now - this.lastZoomTime >= ZOOM_REPEAT_INTERVAL_MS) {
                this.lastZoomTime = now;
                if (rightY < 0) {
                    // Pushing stick UP zooms IN
                    this.adjustZoom(true);
                } else {
                    // Pushing stick DOWN zooms OUT
                    this.adjustZoom(false);
                }
            }
        }
    }

    getTriggerScrollMultiplier(gp) {
        if (!gp.buttons || gp.buttons.length <= GamepadButton.RT) return 1;
        const ltVal = gp.buttons[GamepadButton.LT]?.value || 0;
        const rtVal = gp.buttons[GamepadButton.RT]?.value || 0;
        const maxTrigger = Math.max(ltVal, rtVal);
        return 1 + maxTrigger * 2.5; // Up to 3.5x speed boost
    }

    scrollActiveContainer(deltaY) {
        if (Math.abs(deltaY) < 0.2) return;

        const output = document.getElementById('output');
        const mainContent = document.getElementById('mainContent');
        const libraryPage = document.getElementById('libraryPage');

        if (this.isLibraryViewOpen() && libraryPage) {
            libraryPage.scrollBy({ top: deltaY, behavior: 'auto' });
            return;
        }

        // In continuous score mode, #output has overflow-y: auto
        if (output && output.classList.contains('continuous-mode')) {
            output.scrollBy({ top: deltaY, behavior: 'auto' });
        } else if (mainContent) {
            mainContent.scrollBy({ top: deltaY, behavior: 'auto' });
        }
    }

    // --- Focus State Helpers ---

    clearNavFocus() {
        document.querySelectorAll('.nav-focused').forEach(el => el.classList.remove('nav-focused'));
        this.currentNavElement = null;
    }

    applyNavFocusClass(target) {
        document.querySelectorAll('.nav-focused').forEach(el => {
            if (el !== target) el.classList.remove('nav-focused');
        });
        if (target) {
            target.classList.add('nav-focused');
            this.currentNavElement = target;
        }
    }

    /**
     * On TV the on-screen keyboard would open as soon as D-pad focus lands on a text field and then swallow the
     * D-pad. The field is held at inputmode="none" until Enter asks to type (see openTvKeyboard).
     */
    armTvTextField(el) {
        if (!isTvMode() || !el?.matches?.('input:not([type="checkbox"]):not([type="radio"]):not([type="range"]):not([type="button"]):not([type="submit"]), textarea')) return;
        if (!el.hasAttribute('data-tv-ime')) {
            el.setAttribute('data-tv-ime', '1');
            el.addEventListener('blur', () => {
                if (el.hasAttribute('data-tv-reopen')) {
                    el.removeAttribute('data-tv-reopen');
                    return;
                }
                el.setAttribute('inputmode', 'none');
            });
        }
        el.setAttribute('inputmode', 'none');
    }

    /** Whether Enter should open the keyboard for this field (it was reached by D-pad and is still held back). */
    openTvKeyboard(el) {
        if (!isTvMode() || el?.getAttribute?.('inputmode') !== 'none' || !el.hasAttribute('data-tv-ime')) return false;
        el.removeAttribute('inputmode');
        el.setAttribute('data-tv-reopen', '1');
        el.blur();
        el.focus();
        return true;
    }

    setNavFocus(target, scroll = true) {
        if (!target) return;
        this.lastInputWasNavigation = true;
        this.applyNavFocusClass(target);
        this.armTvTextField(target);
        try {
            target.focus({ preventScroll: true });
        } catch {}
        if (scroll && typeof target.scrollIntoView === 'function') {
            const rectTarget = target.classList?.contains('btn-check') && target.nextElementSibling
                ? target.nextElementSibling
                : target;
            rectTarget.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'smooth' });
        }
    }

    /** Puts focus back on the row you came from, for keyboard and controller only: after a tap it would read as selected. */
    restoreNavFocus(target) {
        if (this.lastInputWasNavigation) this.setNavFocus(target);
    }

    getCurrentFocusedElement(container = document) {
        const active = document.activeElement;
        if (active && active !== document.body && active !== document.documentElement && container.contains(active) && this.isElementVisible(active)) {
            return active;
        }
        if (this.currentNavElement && this.currentNavElement.isConnected && container.contains(this.currentNavElement) && this.isElementVisible(this.currentNavElement)) {
            return this.currentNavElement;
        }
        const navFocused = container.querySelector?.('.nav-focused');
        if (navFocused && this.isElementVisible(navFocused)) {
            return navFocused;
        }
        return null;
    }

    isElementVisible(el) {
        if (!el || !el.isConnected) return false;
        if (el.classList?.contains('btn-check') && el.nextElementSibling) {
            return this.isElementVisible(el.nextElementSibling);
        }
        // Contents of a closed <details> keep their layout box but cannot take focus
        if (el.checkVisibility && !el.checkVisibility({ contentVisibilityAuto: true, visibilityProperty: true })) return false;
        const style = window.getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden') return false;
        if (el.offsetParent === null && style.position !== 'fixed' && style.position !== 'sticky') return false;
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
    }

    getFocusRect(el) {
        if (!el) return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
        if (el.classList?.contains('btn-check') && el.nextElementSibling) {
            return el.nextElementSibling.getBoundingClientRect();
        }
        // When a song row has a bottom tab-options bar, use the song row's main header bar for vertical geometry
        // so the song row and its child tab chips have non-overlapping vertical rects.
        if (el.classList?.contains('library-song-row') && el.firstElementChild && el.querySelector('.tab-options-container')) {
            return el.firstElementChild.getBoundingClientRect();
        }
        return el.getBoundingClientRect();
    }

    getFirstPrimaryContentElement(container = this.getActiveFocusContainer()) {
        if (!container) return null;
        const candidates = Array.from(container.querySelectorAll(PRIMARY_CONTENT_SELECTOR));
        for (const el of candidates) {
            if (this.isElementVisible(el)) return el;
        }
        const allFocusable = this.getFocusableElements(container);
        return allFocusable[0] || null;
    }

    /**
     * Called after a library view or sub-view finishes rendering so keyboard/controller highlight
     * stays visible on the newly rendered content (or restores to the item backed out of).
     */
    onLibraryViewRendered(preferredSelector = null) {
        if (!this.lastInputWasNavigation) return;
        const container = this.getActiveFocusContainer();
        if (!container) return;

        const active = document.activeElement;
        if (active && container.contains(active) && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA') && this.isElementVisible(active)) {
            this.applyNavFocusClass(active);
            return;
        }

        if (preferredSelector) {
            try {
                const preferred = container.querySelector(preferredSelector);
                if (preferred && this.isElementVisible(preferred)) {
                    this.setNavFocus(preferred);
                    return;
                }
            } catch {}
        }

        const primary = this.getFirstPrimaryContentElement(container);
        if (primary) {
            this.setNavFocus(primary);
        }
    }

    // --- Action Implementations ---

    /**
     * Show the focus ring where focus already is, without moving it: on the focused control if there is one in the
     * active area (a rail button that was just clicked counts), otherwise on its first item. Returns whether it did.
     */
    revealFocus() {
        if (!this.isSpatialNavActive()) return false;
        const container = this.getActiveFocusContainer();
        const libNav = document.getElementById('libraryBottomNav');
        const active = document.activeElement;
        let target = this.getCurrentFocusedElement(container);
        if (!target && libNav && active && libNav.contains(active) && this.isElementVisible(active)) target = active;
        if (!target) target = this.getFirstPrimaryContentElement(container);
        if (!target) return false;
        this.setNavFocus(target);
        return true;
    }

    /**
     * Toggle Reading mode: the explicit way to reclaim the screen for the score.
     * The top leaves, and the bottom bar narrows to play, progress and the Reading mode button (CSS keys off
     * body.reading-mode), on every platform. The button in the bar is the way back; no pointer position or tap moves a bar.
     */
    toggleTopBar(forceState = null, { silent = false } = {}) {
        if (!this.topBar) {
            this.topBar = document.getElementById('topBar');
        }
        if (!this.topBar) return;

        const phone = isPhoneReader();
        const nextHidden = forceState !== null ? forceState : !this.isHudHidden;
        // While casting the tab is on the TV and this device is its controller: there is nothing to read here
        if (nextHidden && document.body.classList.contains('casting')) return;
        this.isHudHidden = nextHidden;
        const mobileDock = document.getElementById('mobilePlaybackDock');
        document.body.classList.toggle('reading-mode', nextHidden);
        for (const id of ['readingToggleBtn', 'readingDockBtn']) document.getElementById(id)?.setAttribute('aria-pressed', String(nextHidden));
        if (phone) {
            try { localStorage.setItem(READING_MODE_KEY, nextHidden ? '1' : '0'); } catch { /* storage blocked */ }
        }

        if (this.isHudHidden) {
            this.topBar.classList.add('hud-hidden');
            this.topBar.classList.remove('hud-transient');
            mobileDock?.classList.remove('hud-transient');
        } else {
            this.topBar.classList.remove('hud-hidden', 'hud-transient');
            clearTimeout(this.hudDockTimeout);
            mobileDock?.classList.remove('hud-hidden', 'hud-leaving', 'hud-transient');
            if (this.hudTransientTimeout) {
                clearTimeout(this.hudTransientTimeout);
                this.hudTransientTimeout = null;
            }
        }

        // One deliberate refit per change: AlphaTab and the page layouts recalculate for the new area once the slide has finished.
        if (silent) return;
        const settle = window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : (this.isHudHidden ? 170 : 270);
        setTimeout(() => window.dispatchEvent(new Event('resize')), settle);
    }

    /**
     * Whether the score is at its start, so Up has nowhere further to go and should reach the top bar.
     */
    isScoreScrolledToTop() {
        const output = document.getElementById('output');
        const scroller = output && output.classList.contains('continuous-mode') ? output : document.getElementById('mainContent');
        return !scroller || scroller.scrollTop <= 1;
    }

    isScoreScrolledToBottom() {
        const output = document.getElementById('output');
        const scroller = output && output.classList.contains('continuous-mode') ? output : document.getElementById('mainContent');
        return !scroller || (scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 2);
    }

    /**
     * Move focus from the score into the top bar (peeking it when Reading mode hides it), so D-pad, keyboard and
     * controller users can reach its buttons. Down at the bottom of the bar returns to the score.
     */
    enterTopBar() {
        if (!this.topBar) this.topBar = document.getElementById('topBar');
        if (!this.topBar) return false;
        if (this.isHudHidden) {
            this.topBar.classList.add('hud-transient');
            if (this.hudTransientTimeout) {
                clearTimeout(this.hudTransientTimeout);
                this.hudTransientTimeout = null;
            }
        }
        const target = this.getFocusableElements(this.topBar)[0];
        if (!target) return false;
        this.setNavFocus(target);
        return true;
    }

    /**
     * Move focus from the score into the playback dock (Play/Pause first), so TV remote users can reach transport,
     * bar ruler, sound switch, volume, fretboard, and reading mode.
     */
    enterPlaybackDock() {
        const dock = document.getElementById('mobilePlaybackDock');
        if (!dock || !this.isElementVisible(dock)) return false;
        const playBtn = dock.querySelector('#playPauseBtn');
        const target = (playBtn && this.isElementVisible(playBtn)) ? playBtn : this.getFocusableElements(dock)[0];
        if (!target) return false;
        this.setNavFocus(target);
        return true;
    }

    exitTopBar() {
        const active = document.activeElement;
        if (active && this.isTopBarFocused() && typeof active.blur === 'function') active.blur();
        this.clearNavFocus();
        if (this.isHudHidden) this.topBar?.classList.remove('hud-transient');
    }

    /** The top score chrome (top bar and its flex zone). */
    getChromeRoots() {
        return [this.topBar, document.getElementById('topFlexZone')].filter(Boolean);
    }

    isPlaybackDockFocused() {
        if (!this.lastInputWasNavigation) return false;
        const dock = document.getElementById('mobilePlaybackDock');
        return Boolean(dock && dock.contains(document.activeElement));
    }

    isTopBarFocused() {
        // Focus alone proves nothing: a mouse click or a closing menu leaves a button focused. Only count it while the
        // user is navigating with the keyboard or a controller.
        if (!this.lastInputWasNavigation) return false;
        return this.getChromeRoots().some(root => root.contains(document.activeElement));
    }

    activateElement(el) {
        if (!el) return false;
        if (this.openTvKeyboard(el)) return true;

        if (el.classList?.contains('btn-check') && el.nextElementSibling) {
            el.nextElementSibling.click();
            return true;
        }

        if (el.tagName === 'SELECT') {
            if (typeof el.showPicker === 'function') {
                try {
                    el.showPicker();
                    return true;
                } catch {}
            }
            el.click();
            return true;
        }

        if (el.matches?.('[data-dropdown-toggle]')) {
            el.click();
            setTimeout(() => {
                const parent = el.closest('.dropdown') || document;
                const firstItem = parent.querySelector('.dropdown-menu.show .dropdown-item:not(:disabled):not(.disabled)');
                if (firstItem) this.setNavFocus(firstItem);
            }, 30);
            return true;
        }

        if (el.classList?.contains('library-song-row')) {
            const playBtn = el.querySelector('.play-default-tab-btn');
            if (playBtn) {
                playBtn.click();
                return true;
            }
            // If the song has no tabs attached yet, open its "+ Tab" dropdown menu so the user can import one
            const dropdownToggle = el.querySelector('[data-dropdown-toggle]');
            if (dropdownToggle) {
                return this.activateElement(dropdownToggle);
            }
            el.click();
            return true;
        }

        if (el.classList?.contains('library-track-row')) {
            const addBtn = el.querySelector('.add-single-track-btn:not([disabled]):not(.disabled)');
            if (addBtn) {
                addBtn.click();
                return true;
            }
            el.click();
            return true;
        }

        if (el.dataset?.rowAction) {
            const actionBtn = el.querySelector(el.dataset.rowAction);
            if (actionBtn && !actionBtn.disabled && !actionBtn.classList.contains('disabled')) {
                actionBtn.click();
                return true;
            }
        }

        if (el.classList?.contains('library-row-card')) {
            const primaryBtn = el.querySelector('.open-recent-btn, .setlist-search-add-btn, .explore-artist-btn, .add-single-song-btn, .explore-band-albums-btn');
            if (primaryBtn && !primaryBtn.disabled && !primaryBtn.classList.contains('disabled')) {
                primaryBtn.click();
                return true;
            }
        }

        if (typeof el.click === 'function') {
            el.click();
            return true;
        }

        return false;
    }

    handleButtonA(isLibOpen, isModalOpen) {
        this.lastInputWasNavigation = true;
        const container = this.getActiveFocusContainer();

        if (isModalOpen || isLibOpen || this.isTopBarFocused() || this.isPlaybackDockFocused()) {
            const libNav = isLibOpen ? document.getElementById('libraryBottomNav') : null;
            const navActive = libNav && libNav.contains(document.activeElement) ? document.activeElement : null;
            const activeEl = navActive || this.getCurrentFocusedElement(container);
            if (activeEl) {
                this.activateElement(activeEl);
                return;
            }

            const firstPrimary = this.getFirstPrimaryContentElement(container);
            if (firstPrimary) {
                this.setNavFocus(firstPrimary);
                this.activateElement(firstPrimary);
            }
            return;
        }

        // Score Playback Mode: Play / Pause audio
        const globalPlayPauseBtn = document.getElementById('globalPlayPauseBtn');
        if (globalPlayPauseBtn && !globalPlayPauseBtn.disabled) {
            globalPlayPauseBtn.click();
        } else {
            // Fallback: If neither player active, advance page
            document.getElementById('nextPage')?.click();
        }
    }

    handleButtonB(isLibOpen, isModalOpen) {
        this.lastInputWasNavigation = true;
        // Unified app back handler
        const handled = performAppBack();
        if (!handled && !isLibOpen) {
            // Return to library if no modal was open
            document.getElementById('topBarBackToLibraryBtn')?.click();
        }
    }

    handleButtonX(isLibOpen, isModalOpen) {
        if (isLibOpen) {
            // Focus library search input in the active library view
            const libPage = document.getElementById('libraryPage') || document;
            const searchInputs = Array.from(libPage.querySelectorAll('#libFilterInput, #recentsFilterInput, #setlistsFilterInput, #setlistSongSearch, .search-input:not([disabled])'));
            const searchInput = searchInputs.find(el => this.isElementVisible(el));
            if (searchInput) {
                this.setNavFocus(searchInput);
                if (typeof searchInput.select === 'function') searchInput.select();
                // If SteamOS OSK is supported, invoke keyboard protocol
                if (window.__TAURI__ || navigator.userAgent.includes('Steam') || isSteamDeck()) {
                    try { window.open('steam://open/keyboard'); } catch {}
                }
            }
            return;
        }

        // Score Mode: Rewind 10 seconds / measure
        const rewindBtn = document.getElementById('globalRewindBtn');
        if (rewindBtn && !rewindBtn.disabled) {
            rewindBtn.click();
            showToast('Rewound 10s', 'info', 1200);
        }
    }

    cycleLibraryTab(delta) {
        const libPage = document.getElementById('libraryPage');
        if (!libPage) return;
        // The destinations are the rail (or the phone tab bar); the old header switcher no longer exists
        const nav = document.getElementById('libraryBottomNav');
        const tabs = Array.from((nav || libPage).querySelectorAll('[data-lib-tab]')).filter(el => this.isElementVisible(el));
        if (!tabs.length) return;
        const activeIdx = tabs.findIndex(t => t.classList.contains('active'));
        let nextIdx = 0;
        if (activeIdx !== -1) {
            nextIdx = (activeIdx + delta + tabs.length) % tabs.length;
        } else {
            nextIdx = delta > 0 ? 0 : tabs.length - 1;
        }
        tabs[nextIdx]?.click();
    }

    handleButtonLB(isLibOpen, isModalOpen) {
        if (this.isHelpModalOpen()) {
            this.setControlsTab('keyboard');
            return;
        }
        if (isLibOpen && !isModalOpen) {
            this.cycleLibraryTab(-1);
            return;
        }
        // Score Mode: Previous page
        document.getElementById('prevPage')?.click();
    }

    handleButtonRB(isLibOpen, isModalOpen) {
        if (this.isHelpModalOpen()) {
            this.setControlsTab('gamepad');
            return;
        }
        if (isLibOpen && !isModalOpen) {
            this.cycleLibraryTab(1);
            return;
        }
        // Score Mode: Next page
        document.getElementById('nextPage')?.click();
    }

    handleButtonMenu(isLibOpen, isModalOpen) {
        if (isLibOpen) {
            // Only return to the currently loaded song if a tab is actually loaded
            window.returnToOpenSong?.();
            return;
        }

        // Score Mode: Toggle notation / audio options dropdown
        const songTitleBtn = document.getElementById('topBarSongTitleBtn');
        if (songTitleBtn) {
            songTitleBtn.click();
        }
    }

    handleDpadLeft(isLibOpen, isModalOpen) {
        if (this.isSpatialNavActive()) {
            this.navigateSpatial('left');
            return;
        }
        document.getElementById('prevPage')?.click();
    }

    handleDpadRight(isLibOpen, isModalOpen) {
        if (this.isSpatialNavActive()) {
            this.navigateSpatial('right');
            return;
        }
        document.getElementById('nextPage')?.click();
    }

    handleDpadUp(isLibOpen, isModalOpen) {
        if (this.isSpatialNavActive()) {
            this.navigateSpatial('up');
            return;
        }
        if (this.isScoreScrolledToTop() && this.enterTopBar()) return;
        this.scrollActiveContainer(-140);
    }

    handleDpadDown(isLibOpen, isModalOpen) {
        if (this.isSpatialNavActive()) {
            this.navigateSpatial('down');
            return;
        }
        this.scrollActiveContainer(140);
    }

    isSpatialNavActive() {
        return this.isLibraryViewOpen() ||
               this.isAnyModalOpen() ||
               this.isTopBarFocused() ||
               this.isPlaybackDockFocused();
    }

    getActiveFocusContainer() {
        // 1. If a dropdown menu is open inside the page
        const openDropdown = Array.from(document.querySelectorAll('.dropdown-menu.show'))
            .find(el => this.isElementVisible(el));
        if (openDropdown) return openDropdown;

        // 1b. The library's tab picker (add, choose or manage a song's tabs)
        const tabPicker = document.querySelector('.tabpick:not(.is-closing)');
        if (tabPicker && this.isElementVisible(tabPicker)) return tabPicker;

        // 3. If a theme modal is open (e.g. Colorway finish picker, Controller guide, Tuner, etc.)
        // Embedded Tools panels (.tool-embedded) live inside #libraryPage and share navigation with the Tools sidebar.
        const openBackdrops = Array.from(document.querySelectorAll('.theme-modal-backdrop'))
            .filter(el => !el.classList.contains('tool-embedded') && (el.classList.contains('show') || el.style.display === 'flex' || el.style.display === 'block') && this.isElementVisible(el));
        if (openBackdrops.length > 0) {
            const topModal = openBackdrops[openBackdrops.length - 1];
            const modalCard = topModal.querySelector('.theme-modal-card');
            return modalCard || topModal;
        }

        // 4. If a top-bar popup panel (View, Practice, Guitar, Song, Recording, Tools) is open
        for (const panelId of ['viewMenu', 'practiceMenu', 'guitarMenu', 'synthDropdownPanel', 'scoreOptionsDropdownPanel', 'ytDropdownPanel', 'toolsMenu']) {
            const panel = document.getElementById(panelId);
            if (panel && panel.style.display !== 'none' && this.isElementVisible(panel)) {
                return panel;
            }
        }

        // 5. If Tab Library is open
        const libPage = document.getElementById('libraryPage');
        if (libPage && libPage.style.display !== 'none') {
            return libPage;
        }

        // 6. Score view with focus in the top bar or playback dock: keep navigation inside it
        if (this.isTopBarFocused()) return this.topBar;
        const dock = document.getElementById('mobilePlaybackDock');
        if (dock && this.isPlaybackDockFocused()) return dock;

        return document;
    }

    getFocusableElements(container = document, currentActive = null, direction = null) {
        const selector = [
            '.library-song-row',
            '.library-card',
            '.library-row-card[tabindex="0"]',
            '.library-row-card.library-row-clickable',
            '.library-row-card[data-row-action]',
            '.library-pinned-card',
            '.library-track-row:not(.is-filtered-out)',
            '.tab-row',
            '.open-file-dropzone',
            '.open-file-provider-item',
            '.theme-card',
            '.dropdown-menu.show .dropdown-item:not(:disabled):not(.disabled)',
            'button:not([disabled]):not([tabindex="-1"])',
            'summary',
            'a[href]:not([tabindex="-1"])',
            'input:not([type="hidden"]):not([disabled]):not([tabindex="-1"])',
            'select:not([disabled]):not([tabindex="-1"])',
            'textarea:not([disabled]):not([tabindex="-1"])',
            '[tabindex]:not([tabindex="-1"])'
        ].join(', ');

        const raw = Array.from(container.querySelectorAll(selector)).filter(el => this.isElementVisible(el));
        const activeParentRow = currentActive?.closest?.(COMPOSITE_ROW_SELECTOR) || null;
        const isHorizontal = direction === 'left' || direction === 'right';

        return raw.filter(el => {
            if (el === currentActive) return true;

            // Inside a .tab-row, keep focus on the chip itself rather than its inner star icon
            const parentChip = el.closest?.('.tab-row');
            if (parentChip && parentChip !== el) {
                return false;
            }

            // A .tab-row inside a .library-song-row is only needed as a separate focus stop
            // when the song row has multiple tab options (with a single tab, activating the row plays it).
            if (el.classList?.contains('tab-row')) {
                const parentSongRow = el.closest?.('.library-song-row');
                if (parentSongRow) {
                    const chips = parentSongRow.querySelectorAll('.tab-row');
                    if (chips.length <= 1) return false;
                }
                return true;
            }

            // Check if el is an inner control inside a composite card/row
            const parentRow = el.closest?.(COMPOSITE_ROW_SELECTOR);
            if (parentRow && parentRow !== el) {
                // Exclude duplicate primary buttons whose action is already triggered by activating parentRow
                if (el.matches?.(DUPLICATE_ROW_ACTION_SELECTOR)) {
                    return false;
                }
                // Secondary action buttons inside a row (e.g. Pin, Add to Setlist, + Tab, Edit, Delete)
                // are only reachable via Left/Right while inside that specific row, never during Up/Down list navigation
                if (!isHorizontal || activeParentRow !== parentRow) {
                    return false;
                }
            }

            return true;
        });
    }

    /**
     * 2D Spatial Navigation:
     * Moves focus in 2D space (up, down, left, right) based on screen geometry (bounding client rects).
     */
    navigateSpatial(direction) {
        this.lastInputWasNavigation = true;
        const container = this.getActiveFocusContainer();
        const libPage = document.getElementById('libraryPage');
        const libNav = document.getElementById('libraryBottomNav');
        // The library page sits below the top bar and beside #libraryBottomNav (appended to document.body)
        const topBar = this.topBar;
        let roots = [container];
        if (container === libPage) {
            const extra = [];
            if (topBar) extra.push(...this.getChromeRoots());
            if (libNav && this.isElementVisible(libNav)) extra.push(libNav);
            roots = [...new Set([container, ...extra])];
        } else if (topBar && container === topBar) {
            roots = [...new Set([container, ...this.getChromeRoots()])];
        }
        const scope = roots.length > 1
            ? { contains: (n) => roots.some(r => r.contains(n)), querySelector: (s) => { for (const r of roots) { const m = r.querySelector(s); if (m) return m; } return null; } }
            : container;
        const currentActive = this.getCurrentFocusedElement(scope);
        const focusable = [...new Set(roots.flatMap(r => this.getFocusableElements(r, currentActive, direction)))];

        if (!focusable.length) return;

        const hasValidFocus = currentActive && focusable.includes(currentActive);

        if (!hasValidFocus) {
            const target = this.getFirstPrimaryContentElement(container) || focusable[0];
            this.setNavFocus(target);
            return;
        }

        const activeParentRow = currentActive.closest?.(COMPOSITE_ROW_SELECTOR);
        const isChildOfRow = Boolean(activeParentRow && activeParentRow !== currentActive && !currentActive.classList?.contains('tab-row'));

        // Stepping Right from a full-width row (e.g. .library-song-row, .library-row-card) enters its secondary action buttons
        if (direction === 'right' && currentActive.matches?.('.library-song-row, .library-row-card')) {
            const innerButtons = focusable.filter(el => el !== currentActive && currentActive.contains(el) && !el.classList?.contains('tab-row'));
            if (innerButtons.length > 0) {
                innerButtons.sort((a, b) => this.getFocusRect(a).left - this.getFocusRect(b).left);
                this.setNavFocus(innerButtons[0]);
                return;
            }
        }

        // Stepping Left from a row's secondary action button steps to the previous button in that row, or back onto the row itself
        if (direction === 'left' && isChildOfRow) {
            const curRect = this.getFocusRect(currentActive);
            const siblingsLeft = focusable
                .filter(el => el !== currentActive && el !== activeParentRow && activeParentRow.contains(el) && !el.classList?.contains('tab-row'))
                .filter(el => this.getFocusRect(el).right <= curRect.left + 4)
                .sort((a, b) => this.getFocusRect(b).left - this.getFocusRect(a).left);
            if (siblingsLeft.length > 0) {
                this.setNavFocus(siblingsLeft[0]);
            } else {
                this.setNavFocus(activeParentRow);
            }
            return;
        }

        // When pressing Up or Down while focused on a secondary button inside a row, navigate from the row itself
        const referenceEl = ((direction === 'up' || direction === 'down') && isChildOfRow) ? activeParentRow : currentActive;
        const curRect = this.getFocusRect(referenceEl);
        const curCx = curRect.left + curRect.width / 2;
        const curCy = curRect.top + curRect.height / 2;

        let bestElement = null;
        let minScore = Infinity;
        // Up and Down prefer something in the same column (its horizontal span overlaps the current item). A neighbour
        // beside the current item, such as a rail button next to the search box, may be a short step away but is not
        // what "down" means, so it only wins when nothing in the column qualifies.
        let bestSameColumn = null;
        let minSameColumn = Infinity;

        const isInLibNav = Boolean(libNav && libNav.contains(currentActive));
        const navRectForAxis = libNav && this.isElementVisible(libNav) ? this.getFocusRect(libNav) : null;
        const railIsVertical = Boolean(navRectForAxis && navRectForAxis.height > navRectForAxis.width);

        for (const cand of focusable) {
            if (cand === currentActive || cand === referenceEl) continue;

            // Keep Up/Down inside the left navigation rail (#libraryBottomNav) so pressing Down from Tools
            // reaches Settings at the bottom instead of jumping sideways into main content.
            if ((direction === 'up' || direction === 'down') && isInLibNav && !libNav.contains(cand)) {
                continue;
            }

            // With a vertical rail, Up and Down stay out of it from the page; Left crosses into it.
            if ((direction === 'up' || direction === 'down') && railIsVertical && !isInLibNav && libNav.contains(cand)) {
                continue;
            }

            // When navigating Left/Right inside a row's secondary buttons, stay within that row
            if ((direction === 'left' || direction === 'right') && isChildOfRow && !activeParentRow.contains(cand)) {
                continue;
            }
            // Do not navigate from a parent card/row into its own inner buttons unless handled above
            if ((direction === 'left' || direction === 'right') && !isChildOfRow && referenceEl.contains?.(cand) && !cand.classList?.contains('tab-row')) {
                continue;
            }

            const r = this.getFocusRect(cand);
            if (r.width <= 0 || r.height <= 0) continue;

            const cx = r.left + r.width / 2;
            const cy = r.top + r.height / 2;

            let isCandidate = false;
            let primaryDist = 0;
            let crossDist = 0;
            let sameColumn = false;

            if (direction === 'down') {
                if (r.top >= curRect.top + 4 && cy > curCy + 4) {
                    isCandidate = true;
                    primaryDist = r.top >= curRect.bottom ? (r.top - curRect.bottom) : (cy - curCy);
                    const overlapX = Math.max(0, Math.min(curRect.right, r.right) - Math.max(curRect.left, r.left));
                    sameColumn = overlapX > 0;
                    if (overlapX > 0) {
                        // Weight vertical distance higher so narrow left-aligned buttons (e.g. Artists/Tunings)
                        // right below a wide input are not skipped in favor of a full-width row further down.
                        primaryDist *= 2.5;
                        crossDist = Math.min(24, Math.abs(cx - curCx) * 0.1);
                    } else {
                        const xGap = r.left >= curRect.right ? (r.left - curRect.right) : (curRect.left - r.right);
                        crossDist = xGap * 1.8 + Math.abs(cx - curCx) * 0.25;
                    }
                }
            } else if (direction === 'up') {
                if (r.bottom <= curRect.bottom - 4 && cy < curCy - 4) {
                    isCandidate = true;
                    primaryDist = curRect.top >= r.bottom ? (curRect.top - r.bottom) : (curCy - cy);
                    const overlapX = Math.max(0, Math.min(curRect.right, r.right) - Math.max(curRect.left, r.left));
                    sameColumn = overlapX > 0;
                    if (overlapX > 0) {
                        primaryDist *= 2.5;
                        crossDist = Math.min(24, Math.abs(cx - curCx) * 0.1);
                    } else {
                        const xGap = r.left >= curRect.right ? (r.left - curRect.right) : (curRect.left - r.right);
                        crossDist = xGap * 1.8 + Math.abs(cx - curCx) * 0.25;
                    }
                }
            } else if (direction === 'right') {
                const overlapY = Math.max(0, Math.min(curRect.bottom, r.bottom) - Math.max(curRect.top, r.top));
                const yGap = r.top >= curRect.bottom ? (r.top - curRect.bottom) : (curRect.top >= r.bottom ? (curRect.top - r.bottom) : 0);
                // Keep horizontal navigation within the same horizontal band so Left/Right never teleports to distant headers
                if (r.left >= curRect.left + 4 && cx > curCx && (overlapY > 0 || yGap <= 24)) {
                    isCandidate = true;
                    primaryDist = r.left >= curRect.right ? (r.left - curRect.right) : (cx - curCx);
                    crossDist = overlapY > 0 ? Math.abs(cy - curCy) * 0.4 : yGap * 2.5;
                }
            } else if (direction === 'left') {
                const overlapY = Math.max(0, Math.min(curRect.bottom, r.bottom) - Math.max(curRect.top, r.top));
                const yGap = r.top >= curRect.bottom ? (r.top - curRect.bottom) : (curRect.top >= r.bottom ? (curRect.top - r.bottom) : 0);
                if (r.right <= curRect.right - 4 && cx < curCx && (overlapY > 0 || yGap <= 24)) {
                    isCandidate = true;
                    primaryDist = curRect.left >= r.right ? (curRect.left - r.right) : (curCx - cx);
                    crossDist = overlapY > 0 ? Math.abs(cy - curCy) * 0.4 : yGap * 2.5;
                }
            }

            if (isCandidate) {
                const score = primaryDist + crossDist;
                if (score < minScore) {
                    minScore = score;
                    bestElement = cand;
                }
                if (sameColumn && score < minSameColumn) {
                    minSameColumn = score;
                    bestSameColumn = cand;
                }
            }
        }
        if (bestSameColumn) bestElement = bestSameColumn;

        // If pressing Right on a card (e.g. .library-pinned-card, .tuning-card) with no card to its right,
        // allow stepping into its secondary action button if it has one
        if (!bestElement && direction === 'right' && !isChildOfRow) {
            const innerButtons = focusable.filter(el => el !== currentActive && currentActive.contains(el) && !el.classList?.contains('tab-row'));
            if (innerButtons.length > 0) {
                innerButtons.sort((a, b) => this.getFocusRect(a).left - this.getFocusRect(b).left);
                bestElement = innerButtons[0];
            }
        }

        // Allow crossing between the main Library content and the left navigation rail (#libraryBottomNav)
        // even when there is a large vertical gap between the active rail item and the focused row.
        if (!bestElement && container === libPage && libNav && this.isElementVisible(libNav)) {
            const navRect = this.getFocusRect(libNav);
            const isVerticalRail = navRect.height > navRect.width;
            if (direction === 'left' && !isChildOfRow && !libNav.contains(currentActive) && isVerticalRail && curRect.left >= navRect.right - 4) {
                const navButtons = this.getFocusableElements(libNav, currentActive, direction);
                if (navButtons.length > 0) {
                    navButtons.sort((a, b) => {
                        const ar = this.getFocusRect(a);
                        const br = this.getFocusRect(b);
                        return Math.abs((ar.top + ar.height / 2) - curCy) - Math.abs((br.top + br.height / 2) - curCy);
                    });
                    bestElement = navButtons[0];
                }
            } else if (direction === 'right' && libNav.contains(currentActive) && isVerticalRail) {
                // Land on the item that is current in that pane (a settings section, a tool), otherwise on the first
                // one from the top, not on whichever sits level with the rail button (the last one, for Settings).
                const pageCandidates = this.getFocusableElements(libPage, currentActive, direction)
                    .filter(el => this.getFocusRect(el).left >= navRect.right - 4);
                if (pageCandidates.length > 0) {
                    const isCurrentItem = (el) => el.matches?.('[aria-current="true"], [aria-selected="true"], .active, .is-active');
                    const byTopThenLeft = (a, b) => {
                        const ar = this.getFocusRect(a);
                        const br = this.getFocusRect(b);
                        return (ar.top - br.top) || (ar.left - br.left);
                    };
                    const current = pageCandidates.filter(isCurrentItem).sort(byTopThenLeft);
                    bestElement = current[0] || pageCandidates.sort(byTopThenLeft)[0];
                }
            }
        }

        const dock = document.getElementById('mobilePlaybackDock');
        if (bestElement) {
            this.setNavFocus(bestElement);
        } else if ((direction === 'down' && container === this.topBar) || (direction === 'up' && dock && container === dock)) {
            this.exitTopBar();
        }
    }

    navigateFocus(direction) {
        const container = this.getActiveFocusContainer();
        const currentActive = this.getCurrentFocusedElement(container);
        const focusable = this.getFocusableElements(container, currentActive);

        if (!focusable.length) return;

        const currentIdx = focusable.indexOf(currentActive);
        let nextIdx = 0;
        if (currentIdx !== -1) {
            nextIdx = (currentIdx + direction + focusable.length) % focusable.length;
        } else {
            nextIdx = direction > 0 ? 0 : focusable.length - 1;
        }

        const targetEl = focusable[nextIdx];
        if (targetEl) {
            this.setNavFocus(targetEl);
        }
    }

    toggleViewMode() {
        const pageModeRadio = document.getElementById('pageModeRadio');
        const continuousModeRadio = document.getElementById('continuousModeRadio');
        if (!pageModeRadio || !continuousModeRadio) return;

        setSongLayout(pageModeRadio.checked ? 'continuous' : 'page'); // remembered for this song, as from View
        if (pageModeRadio.checked) {
            continuousModeRadio.click();
            showToast('Continuous Scroll Mode', 'info', 1500);
        } else {
            pageModeRadio.click();
            showToast('Page View Mode', 'info', 1500);
        }
    }

    adjustZoom(isZoomIn) {
        const plusBtn = document.getElementById('gpSheetScalePlus');
        const minusBtn = document.getElementById('gpSheetScaleMinus');
        const scaleVal = document.getElementById('gpSheetScaleValue');

        if (isZoomIn) {
            plusBtn?.click();
        } else {
            minusBtn?.click();
        }

        if (scaleVal) {
            showToast(`Scale: ${scaleVal.textContent}`, 'info', 900);
        }
    }

    resetZoom() {
        const scaleInput = document.getElementById('gpSheetScale');
        if (scaleInput) {
            const defaultScale = getDefaultGpDisplayScalePercent();
            scaleInput.value = String(defaultScale);
            scaleInput.dispatchEvent(new Event('input', { bubbles: true }));
            scaleInput.dispatchEvent(new Event('change', { bubbles: true }));
            showToast(`Zoom reset to ${defaultScale}%`, 'info', 1200);
        }
    }

    /** The controls guide is the Controls section of the Settings page: open the page, then that section. */
    openControlsGuide() {
        const settingsBtn = document.getElementById('libraryNavSettingsBtn');
        const openSection = () => {
            const section = document.querySelector('.setnav [data-section="controls"]');
            if (section && section.getAttribute('aria-current') !== 'true') section.click();
            this.setControlsTab('gamepad');
        };
        if (this.isLibraryViewOpen() && settingsBtn) {
            if (!document.querySelector('#libraryModalContent .setshell.settings-page')) settingsBtn.click();
            setTimeout(openSection, 450);
            return;
        }
        document.getElementById('topBarBackToLibraryBtn')?.click();
        setTimeout(() => {
            document.getElementById('libraryNavSettingsBtn')?.click();
            setTimeout(openSection, 450);
        }, 450);
    }

    cycleAudioSource() {
        const synthBtn = document.getElementById('synthToggleBtn');
        const ytBtn = document.getElementById('ytToggleBtn');

        const synthVisible = synthBtn && synthBtn.style.display !== 'none';
        const ytVisible = ytBtn && ytBtn.style.display !== 'none';

        if (synthVisible && ytVisible) {
            // Both available, toggle between them
            const isSynthActive = synthBtn.classList.contains('active');
            if (isSynthActive) {
                ytBtn.click();
                showToast('Switched to YouTube Audio', 'info', 1500);
            } else {
                synthBtn.click();
                showToast('Switched to MIDI Synth Audio', 'info', 1500);
            }
        } else if (synthVisible) {
            synthBtn.click();
        } else if (ytVisible) {
            ytBtn.click();
        }
    }

    // --- Modal Controls ---

    /** A dropdown menu, theme modal or drawer: something that blocks the score until dismissed. */
    isBlockingOverlayOpen() {
        const openDropdown = Array.from(document.querySelectorAll('.dropdown-menu.show'))
            .some(el => this.isElementVisible(el));
        if (openDropdown) return true;

        const openBackdrops = Array.from(document.querySelectorAll('.theme-modal-backdrop'))
            .some(el => (el.classList.contains('show') || el.style.display === 'flex' || el.style.display === 'block') && this.isElementVisible(el));
        if (openBackdrops) return true;

        return false;
    }

    isAnyModalOpen() {
        if (this.isBlockingOverlayOpen()) return true;

        for (const panelId of ['synthDropdownPanel', 'scoreOptionsDropdownPanel', 'ytDropdownPanel', 'toolsMenu']) {
            const panel = document.getElementById(panelId);
            if (panel && panel.style.display !== 'none' && this.isElementVisible(panel)) {
                return true;
            }
        }

        return false;
    }

    /** The controls reference is the Controls section of the Settings page. */
    isHelpModalOpen() {
        const wrap = document.querySelector('#libraryModalContent .setwrap');
        return Boolean(wrap && wrap.dataset.section === 'controls' && wrap.dataset.pane === 'page');
    }

    isLibraryViewOpen() {
        const libPage = document.getElementById('libraryPage');
        return Boolean(libPage && libPage.style.display !== 'none');
    }

    setControlsTab(tab) {
        if (!this.controllerModal) {
            this.controllerModal = document.getElementById('controllerHelpModal');
        }
        if (!this.controllerModal) return;
        const value = tab === 'gamepad' ? 'gamepad' : 'keyboard';
        this.controllerModal.dataset.controlsTab = value;
        const radio = document.getElementById(value === 'gamepad' ? 'controlsTabGamepad' : 'controlsTabKeyboard');
        if (radio) radio.checked = true;
    }

}

// Singleton instance
export const gamepadManager = new GamepadManager();

export function initGamepadManager() {
    gamepadManager.init();
    return gamepadManager;
}
