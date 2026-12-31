// toolsMenu.js
// The "Tools" menu: Chord library, Scales, Circle of fifths, Tuner, Metronome and Jam. The rows keep their original
// element ids, so the modules that bind to them work unchanged. This file adds:
//   - open / close / placement of the menu
//   - a live Jam session pill and a status dot on the Tools button
//   - keyboard shortcuts for Tuner (T), Chord library (C), Scales (S), Circle of fifths (O), Jam (J) and Guitar rig (A, for amp)
// The playback dock is always on, and there is no pinned tool: the bar has fixed labelled buttons.

import { updateGlobalAudioControls } from './navigationUtils.js';

const LEGACY_KEYS = ['majestictab.pinnedTool', 'majestictab.playbackDock'];

import { showPanel, hidePanel, isShown, placePanel, outsideTapCloses } from './readerPanels.js';

const $ = (id) => document.getElementById(id);

function writeStorage(key, value) {
    try {
        if (value === null) localStorage.removeItem(key);
        else localStorage.setItem(key, value);
    } catch (_) { /* storage can be blocked; the setting just won't persist */ }
}

let _closeMenu = null;

export function closeToolsMenu() {
    if (_closeMenu) _closeMenu();
}

export function initToolsMenu() {
    const toggleBtn = $('toolsToggleBtn');
    const menu = $('toolsMenu');
    if (!toggleBtn || !menu) return;

    let activeTriggerBtn = null;

    // ---- Open / close ------------------------------------------------------

    const isOpen = () => isShown(menu);

    // Dividers only show between two groups that each have a visible row
    function updateDividers() {
        let divider = null;
        let anyBefore = false;
        let anyAfter = false;
        const flush = () => { if (divider) divider.style.display = anyBefore && anyAfter ? '' : 'none'; };
        Array.from(menu.children).forEach((child) => {
            if (child.classList.contains('tools-menu-divider')) {
                flush();
                divider = child;
                anyBefore = anyBefore || anyAfter;
                anyAfter = false;
            } else if (child.classList.contains('tools-row')) {
                if (getComputedStyle(child).display !== 'none') anyAfter = true;
            }
        });
        flush();
    }

    function placeMenu(trigger = activeTriggerBtn || toggleBtn) {
        placePanel(menu, trigger);
    }

    function openMenu(trigger = toggleBtn) {
        activeTriggerBtn = trigger;
        showPanel(menu, 'block');
        updateDividers();
        placeMenu(trigger);
        trigger?.setAttribute('aria-expanded', 'true');
        trigger?.classList.add('active');
        if (trigger !== toggleBtn) {
            toggleBtn?.setAttribute('aria-expanded', 'true');
        }
    }

    function closeMenu() {
        if (!isOpen()) return;
        hidePanel(menu);
        activeTriggerBtn?.setAttribute('aria-expanded', 'false');
        activeTriggerBtn?.classList.remove('active');
        toggleBtn?.setAttribute('aria-expanded', 'false');
        toggleBtn?.classList.remove('active');
        activeTriggerBtn = null;
    }

    function toggleMenu(trigger = toggleBtn) {
        if (isOpen()) closeMenu();
        else openMenu(trigger);
    }

    _closeMenu = closeMenu;

    toggleBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        toggleMenu(toggleBtn);
    });

    document.addEventListener('pointerdown', (e) => {
        if (!isOpen() || !outsideTapCloses()) return;
        if (menu.contains(e.target)) return;
        if (toggleBtn?.contains(e.target)) return;
        if (activeTriggerBtn?.contains(e.target)) return;
        closeMenu();
    });
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && isOpen()) {
            closeMenu();
            (activeTriggerBtn || toggleBtn)?.focus();
        }
    });
    window.addEventListener('resize', () => {
        if (isOpen()) { updateDividers(); placeMenu(); }
    });

    // Choosing a tool closes the menu. The dock switch stays open so the change is visible.
    menu.addEventListener('click', (e) => {
        const item = e.target.closest('.tools-item');
        if (item) closeMenu();
    });

    // ---- Reference library -------------------------------------------------

    // Chords, Scales and Circle of fifths are three tools that share one screen. Each opens as a modal over
    // whatever is on screen: a song, the library, or the start screen.
    menu.querySelectorAll('.tools-ref-item').forEach((item) => {
        item.addEventListener('click', async () => {
            const ref = await import('../referenceLibrary.js');
            ref.openReferenceModal(item.dataset.refTab);
        });
    });

    // ---- Keyboard shortcuts (T: Tuner, C: Chords, S: Scales, O: Circle, J: Jam, A: Rig)  -----

    const isTypingTarget = (el) => Boolean(el) && (
        (el.tagName === 'INPUT' && !['radio', 'checkbox', 'button', 'submit', 'range'].includes(el.type)) ||
        el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable
    );

    const REF_KEY_MAP = { c: 'chords', s: 'scales', o: 'circle' };

    // Pressing the key again closes the tool; any other open modal blocks it
    window.addEventListener('keydown', async (e) => {
        if (e.ctrlKey || e.metaKey || e.altKey || e.repeat || isTypingTarget(document.activeElement)) return;
        // The tool keys belong to the player; in the library they must not open anything
        if (document.body.classList.contains('library-view-active')) return;
        const key = e.key.toLowerCase();

        if (key === 't') {
            if ($('metronomeModal') && $('metronomeModal').style.display !== 'none') return; // T taps the tempo there
            e.preventDefault();
            if (isOpen()) closeMenu();
            const tunerOpen = $('tunerToggleBtn')?.classList.contains('active');
            if (tunerOpen) (await import('../tuner/tuner.js')).closeTunerModal();
            else if (!document.body.classList.contains('modal-open')) $('tunerToggleBtn')?.click();
            return;
        }

        if (key === 'j' || key === 'a') {
            const [row, button, modal] = key === 'j' ? ['jamPill', 'jamToggleBtn', 'jamModal'] : ['rigPill', 'rigToggleBtn', 'rigModal'];
            // Not where the tool does not exist, and not while tapping out a recording's sync
            if (!$(row) || $(row).style.display === 'none' || document.body.classList.contains('sync-mode')) return;
            const open = $(modal) && $(modal).style.display === 'flex';
            if (!open && document.body.classList.contains('modal-open')) return;
            e.preventDefault();
            if (isOpen()) closeMenu();
            if (key === 'a' && open) (await import('../rig/rig.js')).closeRigModal();
            else $(button)?.click(); // Jam's own button also closes it
            return;
        }

        if (key in REF_KEY_MAP) {
            const targetTab = REF_KEY_MAP[key];
            const ref = await import('../referenceLibrary.js');
            if (ref.isReferenceOpen()) {
                e.preventDefault();
                if (isOpen()) closeMenu();
                if (ref.getActiveReferenceTab() === targetTab) {
                    ref.closeReferenceModal();
                } else {
                    ref.openReferenceModal(targetTab);
                }
                return;
            }
            const modalOpen = document.body.classList.contains('modal-open');
            const tunerOpen = $('tunerToggleBtn')?.classList.contains('active');
            const metroOpen = $('metronomeModal') && $('metronomeModal').style.display !== 'none';
            if (!modalOpen && !tunerOpen && !metroOpen) {
                e.preventDefault();
                if (isOpen()) closeMenu();
                ref.openReferenceModal(targetTab);
            }
        }
    });

    forward('jamLiveBtn', 'jamToggleBtn');
    function forward(itemId, targetId) {
        $(itemId)?.addEventListener('click', () => $(targetId)?.click());
    }

    // ---- Status: live Jam pill and Tools dot -------------------------------

    function syncStatus() {
        const jamBtn = $('jamToggleBtn');
        const jamLive = Boolean(jamBtn?.classList.contains('jam-active'));
        const jamPill = $('jamLivePill');
        if (jamPill) {
            jamPill.style.display = jamLive ? '' : 'none';
            const full = ($('jamStatusLabel')?.textContent || '').trim();
            const short = full.startsWith('Hosting') ? full.replace('Hosting', 'Host') : full.split(' · ')[0];
            const label = $('jamLiveLabel');
            if (label) label.textContent = short;
            const btn = $('jamLiveBtn');
            if (btn) btn.title = full ? `Jam mode: ${full}` : 'Jam session';
        }
        toggleBtn.classList.toggle('has-jam', jamLive);
    }

    // The dock is always on. Older builds stored a switch; clear it so it cannot linger.
    LEGACY_KEYS.forEach((k) => writeStorage(k, null));
    document.body.classList.remove('dock-off');
    updateGlobalAudioControls();

    // ---- Keep everything in sync with the modules that own the real controls ---

    const observer = new MutationObserver(() => {
        syncStatus();
        if (isOpen()) updateDividers();
    });
    ['jamPill', 'tunerToggleBtn', 'metronomeToggleBtn', 'jamToggleBtn']
        .forEach((id) => {
            const el = $(id);
            if (el) observer.observe(el, { attributes: true, attributeFilter: ['style', 'class'] });
        });
    const jamLabel = $('jamStatusLabel');
    if (jamLabel) observer.observe(jamLabel, { childList: true, characterData: true, subtree: true });

    syncStatus();
}
