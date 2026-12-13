// Screenshots only. The demo tab is two guitars, so the app rightly hides the dock's Full band | Backing | Guitars switch: there is
// nothing to leave out. A song with other instruments shows all three, so the screenshot tools evaluate this to keep them on
// Guitar Pro tabs. Nothing in the app loads it.
(() => {
    if (window.__demoParts) return 1;
    window.__demoParts = true;
    const show = () => {
        if (!document.body?.classList.contains('gp-file-active')) return;
        for (const id of ['dockFullBandBtn', 'dockBackingBtn', 'dockSoloBtn']) {
            const button = document.getElementById(id);
            if (button?.hidden) button.hidden = false;
        }
    };
    new MutationObserver(show).observe(document.documentElement, { subtree: true, attributes: true, attributeFilter: ['hidden', 'class'] });
    show();
    return 1;
})()
