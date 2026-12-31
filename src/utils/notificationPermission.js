// notificationPermission.js
// Pre-permission notice for Android 13+ POST_NOTIFICATIONS, shown only when a user-initiated
// background task starts and notification permission has not yet been granted or prompted.

const PROMPTED_KEY = 'majestictab_notif_prompted';
let inFlight = false;

function hasBeenPrompted() {
    try {
        return globalThis.localStorage?.getItem(PROMPTED_KEY) === '1';
    } catch {
        return false;
    }
}

function markPrompted() {
    try {
        globalThis.localStorage?.setItem(PROMPTED_KEY, '1');
    } catch {
        /* ignore */
    }
}

/**
 * Checks whether the Android bridge needs notification permission and, if we have not
 * already shown the notice on this device, explains what notifications are used for
 * before triggering the system permission prompt.
 * @param {object|null} api - window.AndroidBackgroundTasks bridge
 * @returns {boolean} true if a notice modal was opened
 */
export function maybePromptNotificationPermission(api) {
    if (inFlight || !api) return false;
    if (typeof api.canRequestNotificationPermission !== 'function') return false;
    let needsPermission = false;
    try {
        needsPermission = Boolean(api.canRequestNotificationPermission());
    } catch {
        return false;
    }
    if (!needsPermission || hasBeenPrompted()) return false;

    const doc = globalThis.document;
    if (!doc?.createElement || !doc.body) return false;

    inFlight = true;
    const opener = doc.activeElement;
    const existing = doc.getElementById('notifPermissionNoticeModal');
    existing?.remove?.();

    const modal = doc.createElement('div');
    modal.id = 'notifPermissionNoticeModal';
    modal.className = 'theme-modal-backdrop';
    modal.innerHTML = `
    <div class="theme-modal-card" role="dialog" aria-modal="true" aria-labelledby="notifNoticeTitle" style="max-width: 440px; width: 90%;">
      <div class="theme-modal-header">
        <div class="theme-modal-titles">
          <h5 class="modal-title mb-0 fs-6 fw-bold" id="notifNoticeTitle">Allow task notifications</h5>
        </div>
        <div class="theme-modal-actions">
          <button type="button" class="brand-btn theme-modal-close-btn p-1 px-2" data-notif-dismiss aria-label="Close">
            <i class="bi-x-lg" aria-hidden="true"></i>
          </button>
        </div>
      </div>
      <div class="theme-modal-body p-3">
        <p class="mb-2">MajesticTab can show a notification with play and pause buttons while a song plays, and with progress while your library or a slow song loads, or while backups, instrument separation, or tab mapping run in the background.</p>
        <p class="mb-0 text-muted small">You can change this anytime in your device settings.</p>
      </div>
      <div class="d-flex justify-content-end gap-2 p-3 pt-0 border-0">
        <button type="button" class="btn btn-sm btn-theme-outline px-3" data-notif-dismiss>Not now</button>
        <button type="button" class="btn btn-sm btn-theme-primary px-4" data-notif-continue>Continue</button>
      </div>
    </div>`;

    let closed = false;
    const close = (requestSystem) => {
        if (closed) return;
        closed = true;
        inFlight = false;
        markPrompted();
        doc.removeEventListener?.('keydown', onKey, true);
        const reduced = globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
        if (reduced) {
            modal.remove();
        } else {
            modal.classList.add('is-closing');
            setTimeout(() => modal.remove(), 160);
        }
        if (opener?.isConnected) opener.focus?.({ preventScroll: true });
        if (requestSystem && typeof api.requestNotificationPermission === 'function') {
            try {
                api.requestNotificationPermission();
            } catch {
                /* ignore */
            }
        }
    };

    function onKey(e) {
        if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            close(false);
        }
    }

    doc.addEventListener?.('keydown', onKey, true);
    modal.querySelectorAll('[data-notif-dismiss]').forEach((btn) => {
        btn.addEventListener('click', () => close(false));
    });
    modal.querySelector('[data-notif-continue]')?.addEventListener('click', () => close(true));
    modal.addEventListener('mousedown', (e) => {
        if (e.target === modal) close(false);
    });

    doc.body.appendChild(modal);
    modal.style.display = 'flex';
    modal.querySelector('[data-notif-continue]')?.focus?.({ preventScroll: true });
    return true;
}
