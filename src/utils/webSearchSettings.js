// utils/webSearchSettings.js
// Web search settings for native clients (desktop and mobile): the search provider list.

import {
    getSources,
    saveSources,
    stampSourceChanges,
    openWebSearch,
    openInBrowser,
    buildSearchUrl,
    searchQueryFor,
    isApiSource,
    isAudioApi,
    servesAudio,
    listedSources,
    supportsKind,
    defaultSourceFor
} from '../webSearch.js';
import { describeProvider } from '../urlImport/sourceKind.js';
import { audioApiBase, detectAudioApi } from '../urlImport/audioApi.js';
import { httpFetch } from '../urlImport/openFromUrl.js';
import { SOURCES_SAVED_EVENT } from '../recordSync.js';
import { showToast } from './toast.js';

function el(tag, className, html) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (html !== undefined) node.innerHTML = html;
    return node;
}

function row(title, help, ...controls) {
    const r = el('div', 'srow');
    const text = el('div', 'st');
    text.appendChild(el('b', '', title));
    if (help) text.appendChild(el('span', '', help));
    r.appendChild(text);
    const sc = el('div', 'sc');
    controls.filter(Boolean).forEach((c) => sc.appendChild(c));
    r.appendChild(sc);
    return r;
}

function group(title, ...children) {
    const g = el('div', 'sgroup');
    if (title) g.appendChild(el('h3', '', title));
    const rows = el('div', 'srows');
    children.filter(Boolean).forEach((c) => rows.appendChild(c));
    g.appendChild(rows);
    return g;
}

function note(text) {
    return el('p', 'snote', text);
}

const KINDS = {
    search: { name: 'Audio search server', gets: 'Audio', added: 'This audio search server gets audio.' },
    'download-audio': { name: 'Download service', gets: 'Tabs and audio', added: 'This download service gets tabs and audio.' },
    download: { name: 'Download service', gets: 'Tabs', added: 'This download service gets tabs.' },
    other: { name: 'API', gets: 'Tabs', added: '' }
};
const CHECKED_KEY = 'majestictab_source_kind';   // what each address turned out to be, on this device

function recalled() {
    try { return JSON.parse(localStorage.getItem(CHECKED_KEY)) || {}; } catch { return {}; }
}

/** Asks what kind of API an address is, once a person saves or tests it. Null when it cannot be reached. */
async function checkApi(address) {
    let kind = null;
    try { kind = await describeProvider(address); } catch { /* unreachable */ }
    const checked = recalled();
    if (kind) checked[address] = kind;
    else delete checked[address];
    try { localStorage.setItem(CHECKED_KEY, JSON.stringify(checked)); } catch { /* shown as not checked */ }
    return kind && KINDS[kind];
}

/** The line under an API provider's name. */
const apiLine = (src, kind) => `${src.urlTemplate} • ${kind ? `${kind.name} • ${kind.gets}` : 'API • Not checked'}`;

function makeProvidersGroup() {
    const container = el('div', 'sgroup');
    const heading = el('h3', '', 'Search providers');
    container.appendChild(heading);
    container.appendChild(note('Search using a website on your browser or with <a href="https://majestictab.zathu.net/guide/settings.html#api-providers" target="_blank" rel="noopener noreferrer">a compatible API</a>.'));

    const listWrap = el('div', 'mt-2');
    container.appendChild(listWrap);

    // A provider being added is only a draft: it joins the list, and the library folder's copy, when it is saved
    let pending = null;

    function renderList(openEditorForId = null) {
        listWrap.innerHTML = '';
        const sources = getSources();

        // Default providers (dropdowns): tabs and audio are picked apart, each from the providers that take that kind of search
        const makeDefaultSelect = (kind, label) => {
            const select = el('select', 'form-select form-select-sm');
            select.setAttribute('aria-label', label);
            select.style.width = 'auto';
            select.style.minWidth = '140px';
            const options = listedSources(sources).filter((src) => supportsKind(src, kind) || (kind === 'audio' && servesAudio(src)));
            const picked = kind === 'audio' ? [...options].filter((s) => s.audioDefaultAt).sort((a, b) => b.audioDefaultAt - a.audioDefaultAt)[0] : null;
            const current = picked || defaultSourceFor(kind);
            options.forEach((src) => {
                const opt = el('option');
                opt.value = src.id;
                opt.textContent = src.name;
                if (current?.id === src.id) opt.selected = true;
                select.appendChild(opt);
            });
            select.addEventListener('change', () => {
                const selectedId = select.value;
                if (current?.id === selectedId) return;
                const idx = sources.findIndex((s) => s.id === selectedId);
                if (idx < 0) return;
                if (kind === 'audio') {
                    // The pick is stamped with its time, so it syncs and the newest pick wins
                    sources[idx].audioDefaultAt = Math.max(Date.now(), ...sources.map((s) => (s.audioDefaultAt || 0) + 1));
                } else if (idx > 0) {
                    const [item] = sources.splice(idx, 1);
                    sources.unshift(item);
                }
                stampSourceChanges(sources);
                saveSources(sources);
                renderList();
            });
            return select;
        };

        const defaultGroup = el('div', 'sgroup');
        const defaultRows = el('div', 'srows');
        defaultRows.appendChild(row('Default tab provider', 'Used first to search for tabs.', makeDefaultSelect('tab', 'Default tab provider')));
        defaultRows.appendChild(row('Default audio provider', 'Used first to search for audio.', makeDefaultSelect('audio', 'Default audio provider')));
        defaultGroup.appendChild(defaultRows);
        listWrap.appendChild(defaultGroup);

        const builtInGroup = el('div', 'sgroup');
        builtInGroup.appendChild(el('h3', '', 'Built-in providers'));
        const builtInRows = el('div', 'srows');
        builtInGroup.appendChild(builtInRows);
        const customGroup = el('div', 'sgroup');
        const customHead = el('div', 'd-flex align-items-center justify-content-between gap-2');
        customHead.appendChild(el('h3', '', 'Custom providers'));
        const addBtn = el('button', 'btn btn-sm srow-ghost', 'Add');
        addBtn.type = 'button';
        addBtn.setAttribute('aria-label', 'Add custom search provider');
        addBtn.addEventListener('click', () => {
            pending = {
                id: 'source_' + Date.now(),
                name: 'Custom Source',
                urlTemplate: '',
                defaultUrl: '',
                isSeed: false,
                isApi: false,
                forTab: true,
                forAudio: true,
                tabWords: '',
                audioWords: ''
            };
            renderList(pending.id);
        });
        customHead.appendChild(addBtn);
        customGroup.appendChild(customHead);
        customGroup.appendChild(note('Enter a website or API address. Put %s where the search words go.'));
        const customRows = el('div', 'srows');
        customGroup.appendChild(customRows);

        // Individual provider rows
        const renderProvider = (src, rowsEl, isNew = false) => {
            // Each kind a provider searches, with the extra words it adds after the artist and song
            const kindText = (on, label, words) => on && `${label}${String(words || '').trim() ? ` + “${String(words).trim()}”` : ''}`;
            const kinds = isApiSource(src) ? '' : [kindText(src.forTab !== false, 'Tabs', src.tabWords), kindText(src.forAudio !== false, 'Audio', src.audioWords)].filter(Boolean).join(' • ') || 'No searches';
            const helpText = isApiSource(src) && src.urlTemplate
                ? apiLine(src, isAudioApi(src) ? KINDS.search : KINDS[recalled()[src.urlTemplate]])
                : `${src.urlTemplate || 'No URL template'} • ${kinds}`;

            // A built-in has nothing to change: its row only says what it is
            if (src.isSeed) {
                const plain = row(src.name, helpText);
                plain.classList.add('srow-task');
                rowsEl.appendChild(plain);
                return;
            }

            const editBtn = el('button', 'btn btn-sm srow-ghost', 'Edit');
            editBtn.type = 'button';
            editBtn.setAttribute('aria-expanded', 'false');

            const itemRow = row(src.name, helpText, editBtn);
            itemRow.classList.add('srow-task');

            const editorSlot = el('div', 'srow-editor-slot');
            editorSlot.hidden = true;

            const buildEditor = () => {
                editorSlot.innerHTML = '';

                // Provider name
                const nameLabel = el('label', 'small text-white-50 mb-1', 'Provider name');
                const nameInput = el('input', 'form-control form-control-sm');
                nameInput.type = 'text';
                nameInput.value = src.name || '';
                nameInput.disabled = Boolean(src.isSeed);
                const nameWrap = el('div');
                nameWrap.appendChild(nameLabel);
                nameWrap.appendChild(nameInput);
                editorSlot.appendChild(nameWrap);

                // URL template
                const urlLabelRow = el('div', 'd-flex align-items-center justify-content-between mb-1');
                urlLabelRow.appendChild(el('label', 'small text-white-50 mb-0', 'Search URL template'));
                if (!src.isSeed && src.defaultUrl) {
                    const resetUrlBtn = el('button', 'btn btn-sm srow-ghost', 'Reset URL');
                    resetUrlBtn.type = 'button';
                    resetUrlBtn.addEventListener('click', () => {
                        urlInput.value = src.defaultUrl;
                    });
                    urlLabelRow.appendChild(resetUrlBtn);
                }
                const urlInput = el('input', 'form-control form-control-sm font-monospace');
                urlInput.type = 'text';
                urlInput.value = src.urlTemplate || '';
                urlInput.placeholder = 'https://example.com/search?q=%s';
                urlInput.disabled = Boolean(src.isSeed);
                const urlHint = el('div', 'form-text small text-white-50 mt-1', 'Use <code>%s</code> where search keywords should be inserted.');
                const urlWrap = el('div');
                urlWrap.appendChild(urlLabelRow);
                urlWrap.appendChild(urlInput);
                urlWrap.appendChild(urlHint);
                editorSlot.appendChild(urlWrap);
                const webHint = urlHint.innerHTML;
                const syncHint = () => { urlHint.innerHTML = typeSelect?.value === 'api' ? 'A download service or an audio search server.' : webHint; };

                let typeSelect = null;
                if (!src.isSeed) {
                    const typeLabel = el('label', 'small text-white-50 mb-1', 'Provider type');
                    typeSelect = el('select', 'form-select form-select-sm');
                    typeSelect.id = `providerType_${src.id}`;
                    typeLabel.htmlFor = typeSelect.id;
                    const webOpt = el('option', '', 'Website (opens in browser)');
                    webOpt.value = 'web';
                    const apiOpt = el('option', '', 'API (downloads files)');
                    apiOpt.value = 'api';
                    typeSelect.appendChild(webOpt);
                    typeSelect.appendChild(apiOpt);
                    typeSelect.value = src.isApi ? 'api' : 'web';
                    typeSelect.addEventListener('change', syncHint);
                    syncHint();
                    const typeWrap = el('div');
                    typeWrap.appendChild(typeLabel);
                    typeWrap.appendChild(typeSelect);
                    editorSlot.appendChild(typeWrap);

                }

                // Which searches the provider takes, and the words each adds after the artist and song (a web page only; an API fetches a file)
                const kindBlocks = [];
                const makeKind = (kind, label, flagKey, wordsKey, hint) => {
                    const sw = el('input', 'form-check-input theme-switch');
                    sw.type = 'checkbox';
                    sw.role = 'switch';
                    sw.id = `providerFor${kind}_${src.id}`;
                    sw.checked = src[flagKey] !== false;
                    const swLabel = el('label', 'small d-block mb-0', label);
                    swLabel.htmlFor = sw.id;
                    swLabel.style.cursor = 'pointer';
                    const swText = el('div');
                    swText.appendChild(swLabel);
                    const swWrap = el('div', 'form-check form-switch mb-0 flex-shrink-0');
                    swWrap.appendChild(sw);
                    const head = el('div', 'd-flex align-items-center justify-content-between gap-3');
                    head.appendChild(swText);
                    head.appendChild(swWrap);

                    const wordsLabel = el('label', 'small text-white-50 mb-1', `Words added to ${kind} searches`);
                    const words = el('input', 'form-control form-control-sm');
                    words.type = 'text';
                    words.id = `provider${kind}Words_${src.id}`;
                    wordsLabel.htmlFor = words.id;
                    words.value = src[wordsKey] || '';
                    const wordsHint = el('div', 'form-text small text-white-50 mt-1', hint);
                    const wordsWrap = el('div');
                    wordsWrap.appendChild(wordsLabel);
                    wordsWrap.appendChild(words);
                    wordsWrap.appendChild(wordsHint);

                    const block = el('div', 'd-flex flex-column gap-2');
                    block.appendChild(head);
                    block.appendChild(wordsWrap);
                    block.dataset.kind = kind;
                    sw.addEventListener('change', syncKinds);
                    kindBlocks.push({ kind, block, sw, words, wordsWrap, flagKey, wordsKey });
                    editorSlot.appendChild(block);
                };
                const isApiDraft = () => (typeSelect ? typeSelect.value === 'api' : false);
                function syncKinds() {
                    for (const k of kindBlocks) {
                        const api = isApiDraft();
                        k.block.hidden = api && audioApiBase(urlInput.value) !== null;   // an audio search server is told by its address: nothing to choose
                        k.wordsWrap.hidden = api || !k.sw.checked;
                    }
                }
                makeKind('tab', 'Use for tab searches', 'forTab', 'tabWords', 'Helps a web search find tabs.');
                makeKind('audio', 'Use for audio searches', 'forAudio', 'audioWords', 'Helps a web search find audio files.');
                typeSelect?.addEventListener('change', syncKinds);
                syncKinds();
                const readKinds = () => {
                    const out = {};
                    for (const k of kindBlocks) {
                        out[k.flagKey] = k.sw.checked;
                        out[k.wordsKey] = k.words.value.trim();
                    }
                    if (isApiDraft() && audioApiBase(urlInput.value) !== null) out.forAudio = true;   // an audio search server gets audio, by its address
                    return out;
                };
                // Action buttons footer
                const footer = el('div', 'd-flex align-items-center justify-content-between flex-wrap gap-2 pt-2 mt-1');
                if (!src.isSeed && !isNew) {
                    const delBtn = el('button', 'btn btn-theme-danger btn-sm', '<i class="bi-trash me-1"></i>Delete');
                    delBtn.type = 'button';
                    delBtn.addEventListener('click', () => {
                        const all = getSources().filter((s) => s.id !== src.id);
                        stampSourceChanges(all);
                        saveSources(all);
                            showToast(`Deleted ${src.name}`, 2500);
                        renderList();
                    });
                    footer.appendChild(delBtn);
                } else {
                    footer.appendChild(el('div'));
                }

                const btnGroup = el('div', 'd-flex align-items-center flex-wrap gap-2');
                const openTestSearchBtn = el('button', 'btn btn-theme-outline btn-sm', 'Open test search');
                openTestSearchBtn.type = 'button';
                openTestSearchBtn.title = 'Run a test search with this provider';
                openTestSearchBtn.addEventListener('click', async () => {
                    let targetId = src.id;
                    if (isNew) {
                        let uVal = urlInput.value.trim();
                        if (!uVal) {
                            showToast('Enter a search URL first', 'error');
                            urlInput.focus();
                            return;
                        }
                        if (!/^https?:\/\//i.test(uVal)) uVal = 'https://' + uVal;
                        if (isApiDraft()) {
                            showToast('Save the provider first to test an API', 'error');
                            return;
                        }
                        const trial = { ...src, urlTemplate: uVal, ...readKinds() };
                        await openInBrowser(buildSearchUrl(trial, searchQueryFor(trial, 'Carulli Duo No 2 In G Major', 'tab')));
                        return;
                    }
                    if (!src.isSeed) {
                        let uVal = urlInput.value.trim() || src.urlTemplate;
                        if (!uVal) {
                            showToast('Enter a search URL first', 'error');
                            urlInput.focus();
                            return;
                        }
                        if (!/^https?:\/\//i.test(uVal)) uVal = 'https://' + uVal;
                        const draft = {
                            ...src,
                            name: nameInput.value.trim() || src.name,
                            urlTemplate: uVal,
                            isApi: typeSelect ? typeSelect.value === 'api' : Boolean(src.isApi),
                            ...readKinds()
                        };
                        const all = getSources();
                        const idx = all.findIndex((s) => s.id === src.id);
                        if (idx !== -1) all[idx] = draft;
                        else all.push(draft);
                        stampSourceChanges(all);
                        saveSources(all);
                        targetId = draft.id;
                    }
                    const saved = getSources().find((s) => s.id === targetId);
                    if (isAudioApi(saved)) {
                        // It has no tabs to fetch: one real search says whether it works
                        let answers = false;
                        try { answers = await detectAudioApi(audioApiBase(saved.urlTemplate), httpFetch()); } catch { /* unreachable */ }
                        showToast(answers ? 'This audio search server answers. Use it from a song to get audio.' : 'This audio search server didn’t answer a search.', answers ? 'success' : 'error', 4000);
                        return;
                    }
                    if (saved?.isApi) checkApi(saved.urlTemplate);
                    openTestSearchBtn.disabled = true;
                    try {
                        await openWebSearch({ targetSourceId: targetId, query: 'Carulli Duo No 2 In G Major' });
                    } finally {
                        openTestSearchBtn.disabled = false;
                    }
                });

                const cancelBtn = el('button', 'btn btn-theme-outline btn-sm', 'Cancel');
                cancelBtn.type = 'button';
                cancelBtn.addEventListener('click', () => {
                    if (isNew) {
                        pending = null;
                        renderList();
                        return;
                    }
                    editorSlot.hidden = true;
                    editBtn.textContent = 'Edit';
                    editBtn.setAttribute('aria-expanded', 'false');
                });

                const saveBtn = el('button', 'btn btn-theme-primary btn-sm', 'Save');
                saveBtn.type = 'button';
                saveBtn.addEventListener('click', () => {
                    const all = getSources();
                    const target = isNew ? src : all.find((s) => s.id === src.id);
                    if (target) {
                        if (!target.isSeed && !urlInput.value.trim() && !target.urlTemplate) {
                            showToast('Enter a search URL first', 'error');
                            urlInput.focus();
                            return;
                        }
                        if (!target.isSeed) {
                            const trimmedName = nameInput.value.trim();
                            if (trimmedName) target.name = trimmedName;

                            let uVal = urlInput.value.trim();
                            if (uVal && !/^https?:\/\//i.test(uVal)) uVal = 'https://' + uVal;
                            if (uVal) {
                                target.urlTemplate = uVal;
                                if (!target.defaultUrl) target.defaultUrl = uVal;
                            }
                            if (typeSelect) {
                                target.isApi = typeSelect.value === 'api';
                            }
                        }
                        Object.assign(target, readKinds());
                        if (isNew) {
                            all.push(target);
                            pending = null;
                        }
                        stampSourceChanges(all);
                        saveSources(all);
                        const done = isNew ? 'Search provider added' : 'Search provider updated';
                        showToast(done, 2500);
                        renderList();
                        if (target.isApi) {
                            checkApi(target.urlTemplate).then((kind) => {
                                if (!kind) showToast('Couldn’t check that address. Select Edit, and then select Open test search.', 'error', 5000);
                                else if (kind.added) showToast(`${done}. ${kind.added}`, 'success', 4000);
                                renderList();
                            });
                        }
                    }
                });

                btnGroup.appendChild(openTestSearchBtn);
                btnGroup.appendChild(cancelBtn);
                btnGroup.appendChild(saveBtn);
                footer.appendChild(btnGroup);
                editorSlot.appendChild(footer);
            };

            editBtn.addEventListener('click', () => {
                const isOpen = !editorSlot.hidden;
                if (isOpen) {
                    editorSlot.hidden = true;
                    editBtn.textContent = 'Edit';
                    editBtn.setAttribute('aria-expanded', 'false');
                } else {
                    buildEditor();
                    editorSlot.hidden = false;
                    editBtn.textContent = 'Close';
                    editBtn.setAttribute('aria-expanded', 'true');
                }
            });

            if (openEditorForId && src.id === openEditorForId) {
                buildEditor();
                editorSlot.hidden = false;
                editBtn.textContent = 'Close';
                editBtn.setAttribute('aria-expanded', 'true');
                setTimeout(() => {
                    const input = editorSlot.querySelector('input');
                    input?.focus();
                    input?.select();
                }, 50);
            }

            rowsEl.appendChild(itemRow);
            rowsEl.appendChild(editorSlot);
        };

        if (pending) renderProvider(pending, customRows, true);
        listedSources(sources).forEach((src) => renderProvider(src, src.isSeed ? builtInRows : customRows));

        listWrap.appendChild(builtInGroup);
        listWrap.appendChild(customGroup);
    }

    renderList();

    let renderingFromEvent = false;
    const onExternalSourcesChange = () => {
        if (!listWrap.isConnected) {
            globalThis.removeEventListener?.(SOURCES_SAVED_EVENT, onExternalSourcesChange);
            globalThis.removeEventListener?.('majestictab:tab-sources-changed', onExternalSourcesChange);
            return;
        }
        if (renderingFromEvent) return;
        // A list drawn again would close the editor being used
        if (listWrap.querySelector('.srow-editor-slot:not([hidden])')) return;
        renderingFromEvent = true;
        try {
            renderList();
        } finally {
            renderingFromEvent = false;
        }
    };
    globalThis.addEventListener?.(SOURCES_SAVED_EVENT, onExternalSourcesChange);
    globalThis.addEventListener?.('majestictab:tab-sources-changed', onExternalSourcesChange);

    return container;
}

export function initWebSearchSettings(container) {
    if (!container) return;
    container.innerHTML = '';
    container.appendChild(makeProvidersGroup());
}
