// openFileModal.js
// "Open tab file" library view: drop zone for local files, and a list of file providers.

import { getFileProviders, openFromProvider, openLocalFile, openTabFromUrl } from './fileProviders.js';
import { libraryViewSwitchHtml, libraryPageTitleHtml } from './libraryModal.js';
import { fileDropSupported } from './utils/fileHandlingUtils.js';

function escapeHtml(str) {
    if (!str) return '';
    return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** A typed web address rather than words to search for. */
const isAddress = (text) => /^(https?:\/\/|www\.)\S+$/i.test(text);

/**
 * Renders the Open Tab File view into the library page container.
 * @param {HTMLElement} container
 * @param {{onBack: function(): void}} handlers
 */
export function renderOpenFileView(container, { onBack }) {
    // The local device is covered by the drop zone above, a web address by the search field. Scan pages makes a tab to
    // keep, so it is offered where tabs are added, not here
    const allProviders = getFileProviders();
    const providers = allProviders.filter(p => !['local', 'web-search', 'url', 'scan'].includes(p.id));
    // The web search provider (where a library is kept) is a search bar rather than a card
    const hasWebSearch = allProviders.some(p => p.id === 'web-search');
    const canDrop = fileDropSupported();

    container.innerHTML = `
    <div class="library-page-container open-file-view">
      <div class="lib-view-switch-row">${libraryViewSwitchHtml(onBack ? null : 'library')}</div>
      ${onBack ? `<button type="button" class="btn btn-sm open-file-back" id="openFileBackBtn"><i class="bi-chevron-left" aria-hidden="true"></i> Library</button>` : ''}
      ${libraryPageTitleHtml({
        title: 'Open a tab file',
        // No onBack: a browser that keeps no library (libraryHere.js), where this is the home screen
        subtitle: onBack ? 'Play a file without adding it to your library.' : 'Play a file from your device.'
      })}
      <div class="open-file-body">
      <div class="open-file-dropzone" id="openFileDropzone" role="button" tabindex="0" aria-label="${canDrop ? 'Drop a tab file here or browse your device' : 'Browse your device for a tab file'}">
        <div class="open-file-dropzone-title">${canDrop ? 'Drop a tab file here' : 'Open a tab file'}</div>
        <div class="open-file-dropzone-sub">Guitar Pro (.gp, .gp3, .gp4, .gp5, .gpx), PDF, text or Music Pack (.mpak)</div>
        <button type="button" class="btn btn-sm btn-theme-primary" id="openFileBrowseBtn" tabindex="-1">Browse files</button>
      </div>

      ${hasWebSearch ? `
      <form class="library-search-box library-search-form open-file-web-search" id="openFileWebSearchForm">
        <div class="library-search-bar">
          <i class="bi-search search-icon" aria-hidden="true"></i>
          <input type="text" class="search-input" id="openFileWebSearchInput" placeholder="Search the web or paste a link\u2026" autocomplete="off" autocapitalize="off" spellcheck="false" aria-label="Search the web for a tab, or open a web address">
        </div>
        <button type="submit" class="btn btn-sm btn-theme-outline flex-shrink-0">Search</button>
      </form>` : ''}

      ${providers.length ? `
      <h6 class="open-file-section-label">Or open from</h6>
      <div class="open-file-provider-list" id="openFileProvidersList">
        ${providers.map(p => {
          const tint = String(p.icon).startsWith('icon-') ? '' : ` ${p.iconColorClass || ''}`;
          return `
          <div class="open-file-provider-item" data-provider-id="${escapeHtml(p.id)}" role="button" tabindex="0">
            <div class="open-file-provider-icon flex-shrink-0">
              <i class="${escapeHtml(p.icon || 'bi-file-earmark')}${tint}"></i>
            </div>
            <div class="open-file-provider-text">
              <span class="open-file-provider-name">${escapeHtml(p.name)}${p.badge ? ` <span class="open-file-provider-meta">\u00b7 ${escapeHtml(p.badge)}</span>` : ''}</span>
              <span class="open-file-provider-desc">${escapeHtml(p.description || 'Load tabs from this provider')}</span>
            </div>
          </div>
          `;
        }).join('')}
      </div>` : ''}
      </div>
    </div>
    `;

    if (onBack) container.querySelector('#openFileBackBtn')?.addEventListener('click', onBack);

    // Drop zone: click/keyboard opens the file picker, drop opens the file directly
    const dropzone = container.querySelector('#openFileDropzone');
    const browse = () => openFromProvider('local');
    dropzone.addEventListener('click', browse);
    dropzone.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            browse();
        }
    });
    if (canDrop) dropzone.addEventListener('dragover', (e) => {
        e.preventDefault();
        dropzone.classList.add('is-dragover');
    });
    if (canDrop) dropzone.addEventListener('dragleave', (e) => {
        if (!dropzone.contains(e.relatedTarget)) dropzone.classList.remove('is-dragover');
    });
    if (canDrop) dropzone.addEventListener('drop', (e) => {
        e.preventDefault();
        dropzone.classList.remove('is-dragover');
        const file = e.dataTransfer?.files?.[0];
        if (file) openLocalFile(file);
    });

    // One field: a web address is opened, anything else is searched for in the system browser
    const form = container.querySelector('#openFileWebSearchForm');
    const input = form?.querySelector('#openFileWebSearchInput');
    input?.addEventListener('input', () => {
        form.querySelector('button[type="submit"]').textContent = isAddress(input.value.trim()) ? 'Open' : 'Search';
    });
    form?.addEventListener('submit', (e) => {
        e.preventDefault();
        const text = input.value.trim();
        if (isAddress(text)) openTabFromUrl(/^www\./i.test(text) ? `https://${text}` : text);
        else openFromProvider('web-search', text ? { query: text } : {});
    });

    // Providers
    container.querySelectorAll('.open-file-provider-item').forEach(item => {
        const handleOpen = () => openFromProvider(item.dataset.providerId);
        item.addEventListener('click', handleOpen);
        item.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                handleOpen();
            }
        });
    });
}
