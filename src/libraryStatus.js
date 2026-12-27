// libraryStatus.js
// How far a library read is, shown in one place that moves nothing: above the tab bar on a phone, above Settings in the
// sidebar on wider windows (design.css, "Library status"). A first read that already lists songs shows it (before that the
// library page draws its own full-page progress), and so does a library on a server being checked again (folderLibrary.js).

const CHECK_SHOWS_AFTER = 1000;   // a check shorter than this says nothing

export const readingPct = (p) => (p.total ? Math.min(100, Math.floor((p.current / p.total) * 100)) : 0);
export const readingPhaseLabel = (p) => (p?.scanPhase === 'hashing' ? 'Reading scores…' : p?.scanPhase === 'fetching' ? (p.unit === 'bytes' ? 'Getting large files…' : 'Getting your library…') : 'Indexing your library…');
export const readingCountsText = (p) => {
    if (!p?.total) return p?.listed ? `${p.listed.toLocaleString()} files found` : '';
    if (p.scanPhase === 'fetching' && p.unit === 'bytes') return `${Math.floor(p.current / 1e6).toLocaleString()} of ${Math.ceil(p.total / 1e6).toLocaleString()} MB`;
    return `${p.current.toLocaleString()} of ${p.total.toLocaleString()} ${p.scanPhase === 'hashing' ? 'scores' : p.scanPhase === 'fetching' ? 'files' : 'songs'}`;
};

let shown = null, timer = null;

function element() {
    let el = document.getElementById('libraryStatus');
    if (el) return el;
    el = document.createElement('div');
    el.id = 'libraryStatus';
    el.className = 'lib-status';
    el.setAttribute('role', 'status');
    el.innerHTML = `<div class="lib-status-head"><span class="lib-status-title"></span><span class="lib-status-pct"></span></div>
      <div class="task-progress-track" role="progressbar" aria-label="Library update" aria-valuemin="0" aria-valuemax="100"><div class="task-progress-fill"></div></div>
      <div class="lib-status-count"></div>`;
    document.body.appendChild(el);
    return el;
}

// `large` is the titled strip; otherwise only the thin line
function draw({ large, title = '', count = '', pct = null }) {
    const el = element();
    el.hidden = false;
    el.classList.toggle('is-large', large);
    document.body.classList.toggle('lib-status-strip', large);
    el.querySelector('.lib-status-title').textContent = title;
    el.querySelector('.lib-status-count').textContent = count;
    el.querySelector('.lib-status-pct').textContent = pct === null ? '' : `${pct}%`;
    const track = el.querySelector('.task-progress-track');
    track.classList.toggle('is-indeterminate', pct === null);
    if (pct === null) track.removeAttribute('aria-valuenow'); else track.setAttribute('aria-valuenow', String(pct));
    el.querySelector('.task-progress-fill').style.transform = pct === null ? '' : `scaleX(${pct / 100})`;
}

function hide() {
    clearTimeout(timer); timer = null; shown = null;
    const el = globalThis.document?.getElementById('libraryStatus');
    if (el) el.hidden = true;
    globalThis.document?.body.classList.remove('lib-status-strip');
}

// The first read: `folderLibrary:reading`
globalThis.addEventListener?.('folderLibrary:reading', (e) => {
    const p = e.detail;
    if (!p || p.phase === 'done' || document.getElementById('libReadingHero')) return hide();
    draw({ large: true, title: readingPhaseLabel(p), count: readingCountsText(p), pct: p.total ? readingPct(p) : null });
});

// A later check of a server library: `folderLibrary:updating` { phase: 'checking' | 'fetching' | 'done', current, total, unit, large }
globalThis.addEventListener?.('folderLibrary:updating', (e) => {
    const p = e.detail;
    if (!p || p.phase === 'done') return hide();
    const pct = p.phase === 'fetching' && p.total ? readingPct(p) : null;
    const now = p.large
        ? { large: true, title: 'Updating your library', count: readingCountsText({ ...p, scanPhase: 'fetching' }), pct }
        : { large: false, pct };
    if (p.large || shown) { clearTimeout(timer); timer = null; shown = now; draw(now); return; }
    shown = null;
    if (!timer) timer = setTimeout(() => { timer = null; shown = latest; draw(latest); }, CHECK_SHOWS_AFTER);
    latest = now;
});
let latest = null;
