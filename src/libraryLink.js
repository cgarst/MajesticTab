// libraryLink.js
// The majestictab://connect-library?url=...&key=... link: connects this device to a library server and makes it the
// library in use. Any page can open such a link, so the person is asked first. The key is never logged or shown.

/** { url, key } of a connect-library link, or null for any other link. */
export function parseLibraryLink(link) {
    let parsed;
    try { parsed = new URL(String(link || '').trim()); } catch { return null; }
    if (parsed.protocol !== 'majestictab:') return null;
    const action = [parsed.hostname, parsed.pathname.replace(/^\/+/, '')].filter(Boolean).join('/').toLowerCase();
    if (action !== 'connect-library') return null;
    return { url: (parsed.searchParams.get('url') || '').trim(), key: (parsed.searchParams.get('key') || '').trim() };
}

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function confirmConnect(host) {
    const modal = document.createElement('div');
    modal.className = 'theme-modal-backdrop';
    modal.innerHTML = `
    <div class="theme-modal-card" role="alertdialog" aria-modal="true" aria-labelledby="libraryLinkTitle" aria-describedby="libraryLinkText" style="max-width: 440px; width: 90%;">
      <div class="theme-modal-header">
        <div class="theme-modal-titles">
          <h5 class="modal-title mb-0 fs-6 fw-bold text-white" id="libraryLinkTitle">Change library?</h5>
        </div>
      </div>
      <div class="theme-modal-body p-3">
        <p class="mb-0" id="libraryLinkText">A link wants to use the library on ${esc(host)}. Connect only if you trust where the link came from.</p>
      </div>
      <div class="d-flex justify-content-end gap-2 p-3 pt-0 border-0">
        <button type="button" class="btn btn-sm btn-theme-outline px-3" data-cancel>Cancel</button>
        <button type="button" class="btn btn-sm btn-theme-primary px-4" data-connect>Connect</button>
      </div>
    </div>`;
    return new Promise((resolve) => {
        const close = (answer) => {
            modal.remove();
            resolve(answer);
        };
        modal.querySelector('[data-cancel]').addEventListener('click', () => close(false));
        modal.querySelector('[data-connect]').addEventListener('click', () => close(true));
        document.body.appendChild(modal);
        modal.style.display = 'flex';
        modal.querySelector('[data-cancel]').focus({ preventScroll: true });
    });
}

let asking = false;

/** Handles a connect-library link. False when `link` is not one. */
export async function connectLibraryFromLink(link) {
    const wanted = parseLibraryLink(link);
    if (!wanted) return false;
    if (asking) return true;
    asking = true;
    const { connectLibraryServer, libraryServer } = await import('./libraryServer.js');
    const { showToast } = await import('./utils/toast.js');
    try {
        const now = libraryServer();
        // a link that launched the app can be handed over again after the restart
        if (now && now.url === wanted.url && now.key === wanted.key) return true;
        let host;
        try { host = new URL(wanted.url).host; } catch { throw new Error('The link has no server address'); }
        if (!await confirmConnect(host)) return true;
        const label = await connectLibraryServer(wanted);
        showToast(`MajesticTab restarts with the library on ${label}`, 'success', 3000);
        setTimeout(() => {
            globalThis.history?.replaceState?.(null, '', '#library');
            globalThis.location.reload();
        }, 1500);
    } catch (e) {
        showToast(e?.message || 'Could not connect to the library', 'error', 5000);
    } finally {
        asking = false;
    }
    return true;
}
