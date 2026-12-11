// utils/webSearchSettings.js
// Web search settings for native clients (desktop and mobile): the search provider list.

import {
    getSources,
    saveSources,
    stampSourceChanges,
    DEFAULT_SOURCES,
    openWebSearch,
    getSearchWords,
    setSearchWords,
    isApiSource
} from '../webSearch.js';
import { SOURCES_SAVED_EVENT } from '../recordSync.js';
import { showToast } from './toast.js';

// The search opens over the library, not over Settings: step back out of the Settings view first
async function hideSettings() {
    const { handleBack, getActiveLibraryView } = await import('../libraryModal.js');
    if (getActiveLibraryView() === 'settings') await handleBack();
}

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

/** The words a search that opens a web page carries after the artist and song. */
function wordsRow(kind, title, help) {
    const input = el('input', 'form-control form-control-sm');
    input.type = 'text';
    input.value = getSearchWords(kind);
    input.setAttribute('aria-label', title);
    input.style.width = '180px';
    input.addEventListener('change', () => setSearchWords(kind, input.value));
    return row(title, help, input);
}

function makeProvidersGroup() {
    const container = el('div', 'sgroup');
    const heading = el('h3', '', 'Search providers');
    container.appendChild(heading);
    container.appendChild(note('Search using a website on your browser or with an API. <a href="https://majestictab.zathu.net/guide/settings.html#api-providers" target="_blank" rel="noopener noreferrer">API requirements</a>'));

    const listWrap = el('div', 'mt-2');
    container.appendChild(listWrap);

    function renderList(openEditorForId = null) {
        listWrap.innerHTML = '';
        const sources = getSources();

        // Default provider row (dropdown)
        const defaultSelect = el('select', 'form-select form-select-sm');
        defaultSelect.setAttribute('aria-label', 'Default search provider');
        defaultSelect.style.width = 'auto';
        defaultSelect.style.minWidth = '140px';

        sources.forEach((src) => {
            const opt = el('option');
            opt.value = src.id;
            opt.textContent = src.name;
            if (sources[0]?.id === src.id) {
                opt.selected = true;
            }
            defaultSelect.appendChild(opt);
        });

        defaultSelect.addEventListener('change', () => {
            const selectedId = defaultSelect.value;
            if (sources[0]?.id === selectedId) return;
            const idx = sources.findIndex((s) => s.id === selectedId);
            if (idx > 0) {
                const [item] = sources.splice(idx, 1);
                sources.unshift(item);
                stampSourceChanges(sources);
                saveSources(sources);
                renderList();
            }
        });

        const defaultRow = row('Default search provider', 'Used to search for tabs and audio.', defaultSelect);
        const defaultGroup = el('div', 'sgroup');
        const defaultRows = el('div', 'srows');
        defaultRows.appendChild(defaultRow);
        defaultRows.appendChild(wordsRow('tab', 'Words added to tab searches', 'Helps a web search find tabs.'));
        defaultRows.appendChild(wordsRow('audio', 'Words added to audio searches', 'Helps a web search find audio files.'));
        defaultGroup.appendChild(defaultRows);
        listWrap.appendChild(defaultGroup);

        const builtInGroup = el('div', 'sgroup');
        builtInGroup.appendChild(el('h3', '', 'Built-in providers'));
        const builtInRows = el('div', 'srows');
        builtInGroup.appendChild(builtInRows);
        const customGroup = el('div', 'sgroup');
        customGroup.appendChild(el('h3', '', 'Custom providers'));
        const customRows = el('div', 'srows');
        customGroup.appendChild(customRows);

        // Individual provider rows
        const renderProvider = (src, rowsEl) => {
            const helpText = `${src.urlTemplate || 'No URL template'}${isApiSource(src) ? ' • API' : ''}${!src.isSeed && !isApiSource(src) && src.includeSearchWords === false ? ' • No default search words' : ''}${src.isSeed ? ' • Built-in' : ''}`;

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
                    const resetUrlBtn = el('button', 'btn btn-link btn-sm text-info text-decoration-none p-0', 'Reset URL');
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

                let typeSelect = null;
                let wordsSwitch = null;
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
                    const typeWrap = el('div');
                    typeWrap.appendChild(typeLabel);
                    typeWrap.appendChild(typeSelect);
                    editorSlot.appendChild(typeWrap);

                    wordsSwitch = el('input', 'form-check-input theme-switch');
                    wordsSwitch.type = 'checkbox';
                    wordsSwitch.role = 'switch';
                    wordsSwitch.id = `providerIncludeWords_${src.id}`;
                    wordsSwitch.checked = src.includeSearchWords !== false;
                    wordsSwitch.setAttribute('aria-label', 'Include default search words');

                    const wordsLabel = el('label', 'small d-block mb-0', 'Include default search words');
                    wordsLabel.htmlFor = wordsSwitch.id;
                    wordsLabel.style.cursor = 'pointer';
                    const wordsHint = el('div', 'form-text small text-white-50 mt-0', 'Adds the default search words when opening a web search.');
                    const wordsText = el('div');
                    wordsText.appendChild(wordsLabel);
                    wordsText.appendChild(wordsHint);

                    const switchWrap = el('div', 'form-check form-switch mb-0 flex-shrink-0');
                    switchWrap.appendChild(wordsSwitch);

                    const wordsRow = el('div', 'd-flex align-items-center justify-content-between gap-3');
                    wordsRow.appendChild(wordsText);
                    wordsRow.appendChild(switchWrap);
                    wordsRow.hidden = typeSelect.value === 'api';
                    typeSelect.addEventListener('change', () => {
                        wordsRow.hidden = typeSelect.value === 'api';
                    });
                    editorSlot.appendChild(wordsRow);
                }

                // Action buttons footer
                const footer = el('div', 'd-flex align-items-center justify-content-between pt-2 mt-1');
                if (!src.isSeed) {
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

                const btnGroup = el('div', 'd-flex align-items-center gap-2');
                const testProviderBtn = el('button', 'btn btn-theme-outline btn-sm', 'Test');
                testProviderBtn.type = 'button';
                testProviderBtn.title = 'Test this provider in your web browser, or check an API service';
                testProviderBtn.addEventListener('click', async () => {
                    const fetches = !src.isSeed && (typeSelect ? typeSelect.value === 'api' : Boolean(src.isApi));
                    if (fetches) {
                        // Reads the service's description only; it starts no job.
                        testProviderBtn.disabled = true;
                        try {
                            const { checkApiSource } = await import('../urlImport/sourceCheck.js');
                            const found = await checkApiSource(urlInput.value.trim() || src.urlTemplate);
                            showToast(`Found ${found.title}${found.needsToken ? '. It needs an access token' : ''}`, 'success', 4000);
                        } catch (err) {
                            showToast(err?.message || 'Could not read that service.', 'error');
                        } finally {
                            testProviderBtn.disabled = false;
                        }
                        return;
                    }
                    let uVal = urlInput.value.trim() || src.urlTemplate;
                    if (!uVal) { showToast('Enter a search URL first', 'error'); return; }
                    if (uVal && !/^https?:\/\//i.test(uVal)) uVal = 'https://' + uVal;
                    const draft = {
                        ...src,
                        name: nameInput.value.trim() || src.name,
                        urlTemplate: uVal,
                        ...(src.isSeed ? {} : {
                            isApi: false,
                            includeSearchWords: wordsSwitch ? wordsSwitch.checked : src.includeSearchWords !== false
                        })
                    };
                    const all = getSources();
                    const idx = all.findIndex((s) => s.id === src.id);
                    if (idx !== -1) all[idx] = draft;
                    else all.push(draft);
                    stampSourceChanges(all);
                    saveSources(all);
                    await hideSettings();
                    openWebSearch({ targetSourceId: draft.id, query: 'Carulli Duo No 2 In G Major' });
                });

                const cancelBtn = el('button', 'btn btn-theme-outline btn-sm', 'Cancel');
                cancelBtn.type = 'button';
                cancelBtn.addEventListener('click', () => {
                    editorSlot.hidden = true;
                    editBtn.textContent = 'Edit';
                    editBtn.setAttribute('aria-expanded', 'false');
                });

                const saveBtn = el('button', 'btn btn-theme-primary btn-sm', 'Save');
                saveBtn.type = 'button';
                saveBtn.addEventListener('click', () => {
                    const all = getSources();
                    const target = all.find((s) => s.id === src.id);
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
                            if (wordsSwitch) {
                                target.includeSearchWords = wordsSwitch.checked;
                            }
                        }
                        stampSourceChanges(all);
                        saveSources(all);
                            showToast('Search provider updated', 2500);
                        renderList();
                    }
                });

                btnGroup.appendChild(cancelBtn);
                // A built-in has nothing to change
                if (!src.isSeed) btnGroup.appendChild(saveBtn);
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

        sources.filter((s) => s.isSeed).forEach((src) => renderProvider(src, builtInRows));
        sources.filter((s) => !s.isSeed)
            .sort((a, b) => (a.name || '').localeCompare(b.name || '', undefined, { sensitivity: 'base' }))
            .forEach((src) => renderProvider(src, customRows));

        // Add custom provider row
        const addBtn = el('button', 'btn btn-sm srow-ghost srow-hit', 'Add');
        addBtn.type = 'button';
        addBtn.setAttribute('aria-label', 'Add custom search provider');
        addBtn.addEventListener('click', () => {
            const all = getSources();
            const newId = 'source_' + Date.now();
            const newSrc = {
                id: newId,
                name: 'Custom Source',
                urlTemplate: '',
                defaultUrl: '',
                isSeed: false,
                isApi: false,
                includeSearchWords: true
            };
            all.push(newSrc);
            stampSourceChanges(all);
            saveSources(all);
            renderList(newId);
        });
        const addRow = row('Add custom search provider', 'Enter a website or API address. Put %s where the search words go.', addBtn);
        addRow.classList.add('srow-task');
        customRows.appendChild(addRow);

        // Reset to defaults row (requires confirmation; no srow-hit overlay)
        const resetBtn = el('button', 'btn btn-sm srow-ghost', 'Reset');
        resetBtn.type = 'button';
        resetBtn.setAttribute('aria-label', 'Reset built-in search providers to defaults');
        let armTimer = null;
        resetBtn.addEventListener('click', () => {
            if (resetBtn.dataset.confirming === 'true') {
                clearTimeout(armTimer);
                resetBtn.dataset.confirming = 'false';
                resetBtn.textContent = 'Reset';
                const all = getSources().map((s) => {
                    const seed = DEFAULT_SOURCES.find((d) => d.id === s.id);
                    return s.isSeed && seed ? JSON.parse(JSON.stringify(seed)) : s;
                });
                stampSourceChanges(all);
                saveSources(all);
                showToast('Built-in providers restored to defaults', 2500);
                renderList();
                return;
            }
            resetBtn.dataset.confirming = 'true';
            resetBtn.textContent = 'Confirm?';
            armTimer = setTimeout(() => {
                if (resetBtn.isConnected && resetBtn.dataset.confirming === 'true') {
                    resetBtn.dataset.confirming = 'false';
                    resetBtn.textContent = 'Reset';
                }
            }, 4000);
        });
        const resetRow = row('Reset built-in providers', 'Restore the built-in DuckDuckGo and Google providers. Custom providers are kept.', resetBtn);
        builtInRows.appendChild(resetRow);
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
