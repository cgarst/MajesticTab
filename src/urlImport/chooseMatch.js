// urlImport/chooseMatch.js
// The dialog shown when a service found several matches for the search text and wants one picked: a list of rows
// (title, then the artist as plain grey text) and Cancel (plus Skip when picking through a batch). Resolves with the
// picked value, SKIP_MATCH when skipped, or null when cancelled. A match that has a page (pageLink) can be opened there
// in the browser first; the dialog stays.
// Styles: design.css (.match-row).

import { openInBrowser } from '../webSearch.js';

const ID = 'chooseMatchModal';
const CLOSE_MS = 150;

export const SKIP_MATCH = Symbol('skip');
export const MATCH_HANDLED = Symbol('handled');

const clock = (seconds) => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`;

/** The line under a match's title: its artist, and how long it is when known. */
export function matchDetail({ detail, seconds }) {
    return [detail, seconds > 0 ? clock(seconds) : ''].filter(Boolean).join(' • ');
}

/** How long the song's tabs play, as a sentence to compare the matches with; empty when no length is known. */
export function tabLengthLine(lengths) {
    const times = [...new Set((lengths || []).filter((s) => s > 0).map(clock))];
    if (!times.length) return '';
    if (times.length === 1) return `The tab plays for ${times[0]}.`;
    return `The tabs play for ${times.slice(0, -1).join(', ')} and ${times.at(-1)}.`;
}

/**
 * @param {{title: string, query: string, options: {label: string, detail: string, value: string}[], canSkip?: boolean, tabLengths?: number[], onSearch?: (query: string) => Promise<{options?: Array, title?: string, query?: string, added?: boolean}>, pageLink?: (value: string) => string}} choose from probeAddress;
 *   pageLink gives a match's page on its website, or '' when it has none
 * @returns {Promise<string|typeof SKIP_MATCH|typeof MATCH_HANDLED|null>}
 */
export function chooseMatch({ title, query, options, canSkip = false, onSearch = null, tabLengths = [], pageLink = null }) {
    return new Promise((resolve) => {
        let modal = document.getElementById(ID);
        if (!modal) {
            modal = document.createElement('div');
            modal.id = ID;
            modal.className = 'theme-modal-backdrop';
            document.body.appendChild(modal);
        }
        modal.classList.remove('is-closing');
        modal.innerHTML = `
    <div class="theme-modal-card match-card" role="dialog" aria-modal="true" aria-labelledby="chooseMatchTitle">
      <div class="p-3 pb-2">
        <h5 class="modal-title fs-6 fw-bold mb-1" id="chooseMatchTitle">Pick a song</h5>
        <div class="small match-sub" id="chooseMatchSub"></div>
        <div class="small match-sub mt-1" id="chooseMatchLength"></div>
      </div>
      ${onSearch ? `
      <form class="match-search" id="chooseMatchSearchForm">
        <input type="text" class="form-control form-control-sm" id="chooseMatchQuery" placeholder="Search artist and song" aria-label="Search query" autocomplete="off">
        <button type="submit" class="btn btn-sm btn-theme-outline" id="chooseMatchSearchBtn">Search</button>
      </form>` : ''}
      <div class="match-list" role="list"></div>
      <div class="d-flex justify-content-end gap-2 p-3">
        ${canSkip ? '<button type="button" class="btn btn-sm btn-theme-outline px-3" id="chooseMatchSkip">Skip</button>' : ''}
        <button type="button" class="btn btn-sm btn-theme-outline px-3" id="chooseMatchCancel">Cancel</button>
      </div>
    </div>`;
        const subEl = modal.querySelector('#chooseMatchSub');
        const list = modal.querySelector('.match-list');
        let done = false;
        let searchSeq = 0;
        modal.querySelector('#chooseMatchLength').textContent = tabLengthLine(tabLengths);

        const setSub = (curTitle, curQuery, count, emptyText = '') => {
            if (emptyText) { subEl.textContent = emptyText; return; }
            if (count === 0) {
                subEl.textContent = curQuery ? `No matches found for “${curQuery}”.` : 'No matches found.';
                return;
            }
            subEl.textContent = curQuery
                ? `${curTitle ? curTitle + ' found' : 'Found'} several matches for “${curQuery}”.`
                : `${curTitle ? curTitle + ' found' : 'Found'} several matches.`;
        };

        const finish = (value) => {
            if (done) return;
            done = true;
            document.removeEventListener('keydown', onKey);
            modal.classList.add('is-closing');
            setTimeout(() => {
                if (!modal.classList.contains('is-closing')) return;
                modal.classList.remove('show', 'is-closing');
                modal.style.display = 'none';
            }, CLOSE_MS);
            resolve(value);
        };
        const onKey = (e) => { if (e.key === 'Escape') finish(null); };

        const renderOptions = (opts) => {
            list.innerHTML = '';
            for (const option of opts || []) {
                const item = document.createElement('div');
                item.className = 'match-item';
                item.setAttribute('role', 'listitem');
                const row = document.createElement('button');
                row.type = 'button';
                row.className = 'match-row';
                const name = document.createElement('span');
                name.className = 'match-title';
                name.textContent = option.label;
                row.appendChild(name);
                const under = matchDetail(option);
                if (under) {
                    const detail = document.createElement('span');
                    detail.className = 'match-detail';
                    detail.textContent = under;
                    row.appendChild(detail);
                }
                row.addEventListener('click', () => finish(option.value));
                item.appendChild(row);
                const page = pageLink?.(option.value);
                if (page) {
                    const open = document.createElement('button');
                    open.type = 'button';
                    open.className = 'match-open';
                    open.textContent = 'Preview';
                    open.setAttribute('aria-label', `Preview: ${[option.label, under].filter(Boolean).join(', ')}`);
                    open.addEventListener('click', () => openInBrowser(page));
                    item.appendChild(open);
                }
                list.appendChild(item);
            }
        };

        setSub(title, query, options?.length ?? 0);
        renderOptions(options);

        if (onSearch) {
            const form = modal.querySelector('#chooseMatchSearchForm');
            const input = modal.querySelector('#chooseMatchQuery');
            const searchBtn = modal.querySelector('#chooseMatchSearchBtn');
            input.value = query || '';
            form.addEventListener('submit', async (e) => {
                e.preventDefault();
                const nextQuery = input.value.trim();
                if (!nextQuery || done) return;
                const seq = ++searchSeq;
                input.disabled = true;
                searchBtn.disabled = true;
                searchBtn.textContent = 'Searching…';
                try {
                    const res = await onSearch(nextQuery);
                    if (done || seq !== searchSeq) return;
                    if (res?.added) { finish(MATCH_HANDLED); return; }
                    const nextOpts = res?.options || [];
                    setSub(res?.title ?? title, res?.query ?? nextQuery, nextOpts.length);
                    renderOptions(nextOpts);
                    if (nextOpts.length) list.querySelector('.match-row')?.focus();
                    else input.focus();
                } catch (err) {
                    if (done || seq !== searchSeq) return;
                    setSub(title, nextQuery, 0, err?.message || 'Could not search right now.');
                } finally {
                    if (!done && seq === searchSeq) {
                        input.disabled = false;
                        searchBtn.disabled = false;
                        searchBtn.textContent = 'Search';
                    }
                }
            });
        }

        if (canSkip) {
            modal.querySelector('#chooseMatchSkip').addEventListener('click', () => finish(SKIP_MATCH));
        }
        modal.querySelector('#chooseMatchCancel').addEventListener('click', () => finish(null));
        document.addEventListener('keydown', onKey);
        modal.style.display = 'flex';
        modal.classList.add('show');
        (list.querySelector('.match-row') || modal.querySelector('#chooseMatchQuery'))?.focus();
    });
}
