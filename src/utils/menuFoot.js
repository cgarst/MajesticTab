// menuFoot.js
// The last row of the reader menus that have Settings defaults (View, Practice, Guitar): the way to the defaults in
// Settings, and Reset, which puts the song's choices back on those defaults. One shape, so the three read alike.

/**
 * @param {{ section: string, onDefaults?: () => void, onReset: () => void }} options
 *   section: the Settings section that holds this menu's defaults ('reading', 'player').
 *   onDefaults: called first, to close the menu.
 * @returns {{ el: HTMLElement, setResetEnabled: (on: boolean) => void }}
 */
export function makeMenuFoot({ section, onDefaults, onReset }) {
    const el = document.createElement('div');
    el.className = 'reader-menu-foot';
    const defaults = document.createElement('button');
    defaults.type = 'button';
    defaults.className = 'btn btn-sm reader-menu-foot-btn';
    defaults.textContent = 'Defaults';
    defaults.title = 'Open the defaults in Settings';
    defaults.dataset.defaults = '';
    defaults.addEventListener('click', async () => {
        onDefaults?.();
        const { openSettingsSectionOnNextMount } = await import('./settingsPage.js');
        const { openLibraryModal } = await import('../libraryModal.js');
        openSettingsSectionOnNextMount(section);
        await openLibraryModal('settings');
    });
    const reset = document.createElement('button');
    reset.type = 'button';
    reset.className = 'btn btn-sm reader-menu-foot-btn';
    reset.textContent = 'Reset';
    reset.title = 'Back to the defaults';
    reset.disabled = true;
    reset.addEventListener('click', () => onReset());
    el.append(defaults, reset);
    return { el, setResetEnabled: (on) => { reset.disabled = !on; } };
}
