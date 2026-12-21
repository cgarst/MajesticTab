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
    servesAudio,
    listedSources,
    supportsKind,
    defaultSourceFor
} from '../webSearch.js';
import { askProvider, isApiTemplate, canReachProviders, resolveProvider } from '../urlImport/providerApi.js';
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

/** The line under an API provider's name: what it is asked for. */
function apiLine(src) {
    const gets = [src.forTab !== false && 'Tabs', src.forAudio !== false && 'Audio'].filter(Boolean).join(' and ') || 'No searches';
    return `${src.urlTemplate} • API • ${canReachProviders() ? gets : 'Needs the desktop or mobile app'}`;
}

/** One real search for tabs and one for audio, saying what came back. */
async function testSearch(source) {
    if (!canReachProviders()) return 'API providers work in the desktop and mobile apps.';
    const found = [];
    for (const [name, audio, query] of [['tabs', false, 'Carulli Duo No 2 In G Major'], ['audio', true, 'music']]) {
        if ((audio ? source.forAudio : source.forTab) === false) continue;
        try {
            const result = await askProvider(source, query, { audio });
            found.push(`${name} ${result?.choose ? result.choose.options.length : 0}`);
        } catch (error) {
            return error?.message || 'The provider didn’t answer.';
        }
    }
    return found.length ? `Results found: ${found.join(', ')}.` : 'Turn on tab or audio searches first.';
}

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
                name: '',
                urlTemplate: '',
                defaultUrl: '',
                isSeed: false,
                forTab: true,
                forAudio: true,
                tabWords: '',
                audioWords: ''
            };
            renderList(pending.id);
        });
        customHead.appendChild(addBtn);
        customGroup.appendChild(customHead);
        customGroup.appendChild(note('Enter the address of a compatible API, or a website’s search address with %s where the search words go.'));
        const customRows = el('div', 'srows');
        customGroup.appendChild(customRows);

        // Individual provider rows
        const renderProvider = (src, rowsEl, isNew = false) => {
            // Each kind a provider searches, with the extra words it adds after the artist and song
            const kindText = (on, label, words) => on && `${label}${String(words || '').trim() ? ` + “${String(words).trim()}”` : ''}`;
            const kinds = isApiSource(src) ? '' : [kindText(src.forTab !== false, 'Tabs', src.tabWords), kindText(src.forAudio !== false, 'Audio', src.audioWords)].filter(Boolean).join(' • ') || 'No searches';
            const helpText = isApiSource(src) && src.urlTemplate
                ? apiLine(src)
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

            const itemRow = row(src.name || 'New provider', isNew ? '' : helpText, editBtn);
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
                urlLabelRow.appendChild(el('label', 'small text-white-50 mb-0', 'Address'));
                if (!src.isSeed && src.defaultUrl) {
                    const resetUrlBtn = el('button', 'btn btn-sm srow-ghost', 'Reset address');
                    resetUrlBtn.type = 'button';
                    resetUrlBtn.addEventListener('click', () => {
                        urlInput.value = src.defaultUrl;
                        urlInput.dispatchEvent(new Event('input'));
                    });
                    urlLabelRow.appendChild(resetUrlBtn);
                }
                const urlInput = el('input', 'form-control form-control-sm font-monospace');
                urlInput.type = 'text';
                urlInput.value = src.urlTemplate || '';
                urlInput.placeholder = 'example.com';
                urlInput.disabled = Boolean(src.isSeed);
                const urlWrap = el('div');
                urlWrap.appendChild(urlLabelRow);
                urlWrap.appendChild(urlInput);
                editorSlot.appendChild(urlWrap);
                // An API provider may ask for a user name and password (HTTP Basic). They are part of the provider, so they sync with it.
                const makeField = (id, label, type, value) => {
                    const input = el('input', 'form-control form-control-sm');
                    input.type = type;
                    input.id = `${id}_${src.id}`;
                    input.value = value || '';
                    input.autocomplete = 'off';
                    const fieldLabel = el('label', 'small text-white-50 mb-1', label);
                    fieldLabel.htmlFor = input.id;
                    const wrap = el('div');
                    wrap.appendChild(fieldLabel);
                    wrap.appendChild(input);
                    return { wrap, input };
                };
                const userField = makeField('providerUser', 'User name (optional)', 'text', src.username);
                const passField = makeField('providerPassword', 'Password', 'password', src.password);
                const loginWrap = el('div');
                const login = el('div', 'd-flex flex-column gap-2');
                loginWrap.appendChild(login);
                login.appendChild(userField.wrap);
                login.appendChild(passField.wrap);
                login.appendChild(el('div', 'form-text small text-white-50', 'Saved with the provider in your library folder and backups.'));
                editorSlot.appendChild(loginWrap);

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
                let needsLogin = false;
                const isApiDraft = () => isApiTemplate(urlInput.value);
                function syncKinds() {
                    for (const k of kindBlocks) {
                        k.wordsWrap.hidden = isApiDraft() || !k.sw.checked;   // no words are added to an API's search
                    }
                    // Asked for only when the server wants it; web access cannot check, so it offers the fields for any API
                    const cannotCheck = !window.__TAURI__ && isApiDraft();
                    loginWrap.hidden = !(needsLogin || cannotCheck || userField.input.value || passField.input.value);
                }
                makeKind('tab', 'Use for tab searches', 'forTab', 'tabWords', 'Helps a web search find tabs.');
                makeKind('audio', 'Use for audio searches', 'forAudio', 'audioWords', 'Helps a web search find audio files.');
                urlInput.addEventListener('input', syncKinds);
                syncKinds();
                const readKinds = () => {
                    const out = {};
                    for (const k of kindBlocks) {
                        out[k.flagKey] = k.sw.checked;
                        out[k.wordsKey] = k.words.value.trim();
                    }
                    out.username = userField.input.value.trim();
                    out.password = passField.input.value;
                    return out;
                };
                const askForLogin = () => {
                    needsLogin = true;
                    syncKinds();
                    passField.input.focus();
                };
                // What to save for the typed address and login. A new or changed one is checked first; null means do not save.
                const resolveDraft = async (button) => {
                    const typed = { address: urlInput.value.trim() || src.urlTemplate, ...readKinds() };
                    const same = !isNew && typed.address === src.urlTemplate && typed.username === (src.username || '') && typed.password === (src.password || '');
                    let found = { urlTemplate: typed.address, api: isApiTemplate(typed.address) };
                    if (!same) {
                        const label = button.textContent;
                        button.disabled = true;
                        button.textContent = 'Checking';
                        try {
                            found = await resolveProvider(typed);
                        } catch (error) {
                            found = { error: error?.message || String(error) };
                        } finally {
                            button.disabled = false;
                            button.textContent = label;
                        }
                        if (!editorSlot.isConnected || editorSlot.hidden) return null;   // closed meanwhile
                    }
                    if (found.error) {
                        showToast(found.error, 'error');
                        if (found.needsLogin) askForLogin();
                        return null;
                    }
                    urlInput.value = found.urlTemplate;
                    const kinds = readKinds();
                    if (!found.api) Object.assign(kinds, { username: '', password: '' });
                    for (const flag of ['forTab', 'forAudio']) if (found[flag] === false) kinds[flag] = false;
                    let host = '';
                    try { host = new URL(found.urlTemplate.replace(/%s/g, '')).hostname.replace(/^www\./i, ''); } catch { /* keeps the old name */ }
                    const name = nameInput.value.trim() || src.name || host || 'Custom source';
                    return { fields: { ...kinds, name, urlTemplate: found.urlTemplate }, warning: found.warning };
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
                        const uVal = urlInput.value.trim();
                        if (!uVal) {
                            showToast('Enter an address first', 'error');
                            urlInput.focus();
                            return;
                        }
                        if (!uVal.includes('%s') || isApiDraft()) {
                            showToast('Save the provider first to test it', 'error');
                            return;
                        }
                        const trial = { ...src, ...readKinds(), urlTemplate: uVal };
                        await openInBrowser(buildSearchUrl(trial, searchQueryFor(trial, 'Carulli Duo No 2 In G Major', 'tab')));
                        return;
                    }
                    const resolved = await resolveDraft(openTestSearchBtn);
                    if (!resolved) return;
                    const all = getSources();
                    const idx = all.findIndex((s) => s.id === src.id);
                    const draft = { ...src, ...resolved.fields };
                    if (idx !== -1) all[idx] = draft;
                    else all.push(draft);
                    stampSourceChanges(all);
                    saveSources(all);
                    Object.assign(src, draft);
                    targetId = draft.id;
                    const saved = getSources().find((s) => s.id === targetId);
                    if (isApiSource(saved)) {
                        openTestSearchBtn.disabled = true;
                        try {
                            const said = await testSearch(saved);
                            if (/password/i.test(said)) askForLogin();
                            showToast(said, 'info', 6000);
                        } finally {
                            openTestSearchBtn.disabled = false;
                        }
                        return;
                    }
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
                saveBtn.addEventListener('click', async () => {
                    if (!urlInput.value.trim() && !src.urlTemplate) {
                        showToast('Enter an address first', 'error');
                        urlInput.focus();
                        return;
                    }
                    const resolved = await resolveDraft(saveBtn);
                    if (!resolved) return;
                    const all = getSources();
                    const target = isNew ? src : all.find((s) => s.id === src.id);
                    if (!target) return;
                    Object.assign(target, resolved.fields);
                    if (!target.defaultUrl) target.defaultUrl = target.urlTemplate;
                    if (isNew) {
                        all.push(target);
                        pending = null;
                    }
                    stampSourceChanges(all);
                    saveSources(all);
                    showToast(resolved.warning || (isNew ? 'Search provider added' : 'Search provider updated'), resolved.warning ? 6000 : 2500);
                    renderList();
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
