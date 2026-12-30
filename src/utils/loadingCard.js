// In-view loading card shown over #output while a score loads (see .loading-card in style.css).
// Each show() returns a token; a stale load can't hide or update the card of a newer one.
// Shown immediately (a timer-based delay would fire late: score rendering keeps the main thread busy), and once
// shown it stays at least MIN_VISIBLE_MS to avoid a flash. #output is faded out for the whole load so no blank
// paper ever shows.
import { getSynchronousCachedArtUrl, getCachedArtUrl } from '../musicbrainz.js';
import { hasArtInstance } from '../instances.js';

const MIN_VISIBLE_MS = 400;
const BLANK_PIXEL = 'data:image/svg+xml,%3Csvg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"%3E%3C/svg%3E';

let currentToken = 0;
let hideTimer = 0;
let shownAt = 0;
let activeCoverUrl = null;
let holdCount = 0;
let rangeMin = 0;
let rangeMax = 100;
let lastPct = 0;

const byId = (id) => (typeof document !== 'undefined' ? document.getElementById(id) : null);

function applyCover(token, coverEl, rawCoverUrl) {
    if (!rawCoverUrl) {
        activeCoverUrl = null;
        coverEl.removeAttribute('src');
        coverEl.hidden = true;
        return;
    }

    const coverUrl = (typeof getSynchronousCachedArtUrl === 'function' ? getSynchronousCachedArtUrl(rawCoverUrl) : null) || rawCoverUrl;

    // If the exact same cover is already active and decoded in the element, keep it visible
    if (activeCoverUrl === coverUrl && coverEl.src && !coverEl.hidden && coverEl.complete && coverEl.naturalWidth > 0) {
        return;
    }

    activeCoverUrl = coverUrl;

    // Immediately clear stale artwork from any previous tab so it does not linger
    // while the new image fetches or decodes. The blank pixel maintains the 56x56 footprint
    // and themed background (var(--s3)) to prevent layout shift.
    coverEl.src = BLANK_PIXEL;
    coverEl.hidden = false;

    if (typeof Image === 'undefined') {
        coverEl.src = coverUrl;
        return;
    }

    const img = new Image();
    let source = coverUrl;

    const commit = () => {
        if (token !== currentToken || activeCoverUrl !== coverUrl) return;
        coverEl.src = source;
        coverEl.hidden = false;
    };

    const fail = () => {
        if (token !== currentToken || activeCoverUrl !== coverUrl) return;
        coverEl.removeAttribute('src');
        coverEl.hidden = true;
        activeCoverUrl = null;
    };

    const load = () => {
        img.src = source;
        if (typeof img.decode === 'function') {
            img.decode().then(commit).catch(() => {
                if (img.complete && img.naturalWidth > 0) {
                    commit();
                } else {
                    fail();
                }
            });
            return;
        }
        img.onload = commit;
        img.onerror = fail;
    };

    // A cover from an instance not in memory yet is read into the art cache first: the webview may not be allowed to load it itself
    if (hasArtInstance() && coverUrl !== rawCoverUrl && !coverUrl.startsWith('blob:')) {
        getCachedArtUrl(rawCoverUrl).then((url) => { source = url; load(); }).catch(fail);
    } else load();
}

function setIdentity(token, { title, subtitle, coverUrl }) {
    const titleEl = byId('loadingCardTitle');
    const subtitleEl = byId('loadingCardSubtitle');
    const coverEl = byId('loadingCardCover');
    if (titleEl && title !== undefined) titleEl.textContent = title || 'Loading';
    if (subtitleEl && subtitle !== undefined) subtitleEl.textContent = subtitle || '';
    if (coverEl && coverUrl !== undefined) {
        applyCover(token, coverEl, coverUrl);
    }
}

function reveal() {
    const card = byId('loadingCard');
    if (!card) return;
    shownAt = performance.now();
    card.classList.add('is-visible');
    card.setAttribute('aria-hidden', 'false');
    window.dispatchEvent(new Event('majestictab:loading-card-shown'));
}

/**
 * @param {HTMLElement} output the #output element, faded out until the load ends
 * @param {{title?: string, subtitle?: string, coverUrl?: string, stage?: string}} identity
 */
export function showLoadingCard(output, { title, subtitle, coverUrl, stage = '' } = {}) {
    const token = ++currentToken;
    clearTimeout(hideTimer);
    output?.classList.add('is-loading');
    document.body.classList.add('reader-loading');
    lastPct = 0;
    // Start from an empty bar with no transition. The old fill is still 100% from the last load, and while the main thread
    // parses the file it stays on screen and then visibly drops back to the first stage.
    const fill = byId('loadingCardFill');
    if (fill) {
        fill.style.transition = 'none';
        fill.style.width = '0%';
        void fill.offsetWidth;
        fill.style.transition = '';
    }
    setIdentity(token, { title, subtitle, coverUrl: coverUrl || '' });
    setLoadingProgress(token, 0, stage);
    reveal();
    return token;
}

/** Update the identity shown (e.g. once the score has parsed and its real title is known). */
export function setLoadingIdentity(token, identity) {
    if (token !== currentToken) return;
    setIdentity(token, identity);
}

export function setLoadingProgress(token, percent, stage) {
    if (token !== currentToken) return;
    const fill = byId('loadingCardFill');
    if (!fill) return;
    const raw = Math.max(0, Math.min(100, Number(percent) || 0));
    // The bar only moves forward within one load: stages report their own range and a later stage that starts
    // lower (or a range change) must not pull it back.
    const pct = Math.max(lastPct, Math.round(rangeMin + (raw / 100) * (rangeMax - rangeMin)));
    lastPct = pct;
    fill.style.width = `${pct}%`;
    byId('loadingCardTrack')?.setAttribute('aria-valuenow', String(pct));
    const stageEl = byId('loadingCardStage');
    if (stage !== undefined && stageEl && !(rangeMax < 100 && stage === 'Ready')) {
        stageEl.textContent = stage;
    }
}

/** Says `text` on the card's status line until the next stage. False when no card is showing. */
export function setLoadingNote(text) {
    if (!byId('loadingCard')?.classList.contains('is-visible')) return false;
    const stageEl = byId('loadingCardStage');
    if (stageEl) stageEl.textContent = text;
    return true;
}

export function setLoadingProgressRange(min = 0, max = 100) {
    rangeMin = Math.max(0, Math.min(100, min));
    rangeMax = Math.max(rangeMin, Math.min(100, max));
}

export function setCurrentLoadingProgress(percent, stage) {
    setLoadingProgress(currentToken, percent, stage);
}

/**
 * Keeps the loading card visible across multi-step loads (e.g. a score followed by its .mpak audio stems)
 * until the matching `endLoadingHold` is called.
 */
export function beginLoadingHold(output, identity = {}) {
    holdCount++;
    const card = byId('loadingCard');
    if (!card || !card.classList.contains('is-visible')) {
        return showLoadingCard(output, identity);
    }
    return currentToken;
}

export function endLoadingHold(output) {
    holdCount = Math.max(0, holdCount - 1);
    if (holdCount === 0) {
        rangeMin = 0;
        rangeMax = 100;
        hideLoadingCard(currentToken, output);
    }
}

export function hideLoadingCard(token, output) {
    if (holdCount > 0 || token !== currentToken) return;
    const card = byId('loadingCard');
    const finish = () => {
        if (token !== currentToken) return;
        card?.classList.remove('is-visible');
        card?.setAttribute('aria-hidden', 'true');
        output?.classList.remove('is-loading');
        document.body.classList.remove('reader-loading');
        window.dispatchEvent(new Event('majestictab:reader-loaded'));
        const coverEl = byId('loadingCardCover');
        if (coverEl) {
            coverEl.removeAttribute('src');
            coverEl.hidden = true;
        }
        activeCoverUrl = null;
    };
    const visibleFor = performance.now() - shownAt;
    if (card?.classList.contains('is-visible') && visibleFor < MIN_VISIBLE_MS) {
        hideTimer = setTimeout(finish, MIN_VISIBLE_MS - visibleFor);
    } else {
        finish();
    }
}
