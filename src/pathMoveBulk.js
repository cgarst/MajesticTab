// pathMoveBulk.js
// Move one or many path songs to a Custom Music folder (or root) or to an Artist and Album.
import { getFolderLibrary } from './folderLibraryPath.js';
import { folderLibrarySong, sliceOf } from './folderLibrarySongs.js';
import { refreshFolderPins } from './folderLibraryPins.js';
import { followDeviceLocal } from './folderLibraryRename.js';
import { targetPath } from './storage/pathMove.js';
import { foldName } from './storage/layoutNames.js';
import { esc } from './pathFilesModel.js';
import { showToast } from './utils/toast.js';
import { mountDialog, customFoldersList } from './pathMoveDialog.js';

const CUSTOM = 'Custom Music';

function artistNamesList(lib) {
    const out = new Set();
    for (const v of lib?.listSongs?.() || []) {
        if (v.kind === 'book' || String(v.path).startsWith(`${CUSTOM}/`)) continue;
        const top = v.artist || v.path.split('/')[0];
        if (top && top !== CUSTOM) out.add(top);
    }
    return [...out].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
}

/** Move one or many songs to a Custom Music folder (or root) or to an Artist and Album. */
export async function openPathMoveSongs(songIds, { currentFolder = '', onMoved = () => {}, lib = getFolderLibrary() } = {}) {
    if (!lib?.enabled) return false;
    const ids = [...new Set((songIds || []).filter(Boolean))];
    const songs = ids.map((id) => folderLibrarySong(id, lib)).filter((s) => s && !sliceOf(s.id));
    if (!songs.length) { showToast('These songs cannot be moved.', 'info'); return false; }
    const folders = customFoldersList(lib);
    const artists = artistNamesList(lib);
    const subtitle = songs.length === 1 ? songs[0].title : `${songs.length} songs`;
    const ui = mountDialog({ title: 'Move songs', subtitle });
    let destMode = 'custom';
    const show = (error = '') => {
        const folderVal = ui.values?.folder ?? '';
        const artistVal = ui.values?.artist ?? '';
        const albumVal = ui.values?.album ?? '';
        ui.body.innerHTML = `
        <form data-form novalidate>
          <div class="theme-modal-body cm-body">
            <div class="d-flex gap-2" role="radiogroup" aria-label="Destination">
              <button type="button" class="btn btn-sm ${destMode === 'custom' ? 'btn-theme-primary' : 'btn-theme-outline'}" data-mode="custom">Custom Music folder</button>
              <button type="button" class="btn btn-sm ${destMode === 'artist' ? 'btn-theme-primary' : 'btn-theme-outline'}" data-mode="artist">Artist and album</button>
            </div>
            ${destMode === 'custom' ? `
              <div class="cm-field">
                <label class="form-label" for="pm_move_folder">Folder</label>
                <input type="text" class="form-control" id="pm_move_folder" value="${esc(folderVal)}" list="pmMoveFolderList" autocomplete="off" placeholder="Leave empty for Custom Music root">
                <datalist id="pmMoveFolderList">${folders.filter((f) => f !== currentFolder).map((f) => `<option value="${esc(f)}">`).join('')}</datalist>
              </div>
            ` : `
              <div class="cm-field">
                <label class="form-label" for="pm_move_artist">Artist</label>
                <input type="text" class="form-control" id="pm_move_artist" value="${esc(artistVal)}" list="pmMoveArtistList" autocomplete="off" required>
                <datalist id="pmMoveArtistList">${artists.map((a) => `<option value="${esc(a)}">`).join('')}</datalist>
              </div>
              <div class="cm-field">
                <label class="form-label" for="pm_move_album">Album</label>
                <input type="text" class="form-control" id="pm_move_album" value="${esc(albumVal)}" autocomplete="off" placeholder="Unknown Album">
              </div>
            `}
            <div class="small text-muted" id="pmMoveProgress" hidden></div>
            ${error ? `<p class="small text-danger mb-0" role="alert">${esc(error)}</p>` : ''}
          </div>
          <div class="theme-modal-footer cm-footer">
            <button type="button" class="btn btn-sm btn-theme-outline px-3" data-close>Cancel</button>
            <button type="submit" class="btn btn-sm btn-theme-primary px-4">Move</button>
          </div>
        </form>`;
        ui.body.querySelector('[data-close]').addEventListener('click', ui.close);
        ui.body.querySelectorAll('[data-mode]').forEach((btn) => {
            btn.addEventListener('click', () => { destMode = btn.dataset.mode; show(''); });
        });
        ui.body.querySelector('input')?.focus();
        ui.body.querySelector('[data-form]').addEventListener('submit', async (e) => {
            e.preventDefault();
            const submitBtn = ui.body.querySelector('[type="submit"]');
            const progressEl = ui.body.querySelector('#pmMoveProgress');
            let targetFolder = '';
            let targetArtist = '';
            let targetAlbum = '';
            if (destMode === 'custom') {
                targetFolder = ui.body.querySelector('#pm_move_folder').value.trim().replace(/^\/+|\/+$/g, '');
                ui.values = { folder: targetFolder };
            } else {
                targetArtist = ui.body.querySelector('#pm_move_artist').value.trim();
                targetAlbum = ui.body.querySelector('#pm_move_album').value.trim();
                ui.values = { artist: targetArtist, album: targetAlbum };
                if (!targetArtist) { show('Enter an artist name.'); return; }
            }
            submitBtn.disabled = true;
            if (progressEl) { progressEl.hidden = false; progressEl.textContent = `Moving 0 of ${songs.length}…`; }
            let moved = 0;
            let skipped = 0;
            for (let i = 0; i < songs.length; i++) {
                const s = songs[i];
                if (progressEl) progressEl.textContent = `Moving ${i + 1} of ${songs.length}…`;
                const to = destMode === 'custom'
                    ? targetPath({ artist: CUSTOM, title: s.title, folder: targetFolder || null })
                    : targetPath({ artist: targetArtist, album: targetAlbum, title: s.title });
                if (foldName(to) === foldName(s.id)) { skipped++; continue; }
                const plan = await lib.planMove(s.id, to);
                if (!plan?.ok) { skipped++; continue; }
                try {
                    const out = await lib.applyMove(plan, { confirmed: true });
                    if (out?.ok) {
                        moved++;
                        try { followDeviceLocal(plan.from, plan.to, plan.songs); } catch { /* ignore */ }
                    } else {
                        skipped++;
                    }
                } catch { skipped++; }
            }
            if (moved > 0) { try { await refreshFolderPins(lib); } catch { /* ignore */ } }
            ui.close();
            if (moved > 0) {
                const destLabel = destMode === 'custom' ? (targetFolder || CUSTOM) : (targetAlbum ? `${targetArtist} / ${targetAlbum}` : targetArtist);
                showToast(`Moved ${moved} ${moved === 1 ? 'song' : 'songs'} to "${destLabel}"${skipped ? ` (${skipped} skipped)` : ''}.`, 'success');
                onMoved();
            } else {
                showToast('No songs were moved (already there or a song with the same name exists).', 'info');
            }
        });
    };
    show();
    return true;
}
