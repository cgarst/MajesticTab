// updater.js - checks GitHub Releases for newer native builds (Tauri only)
import { hasFeature } from './channel.js';

const REPO = 'cgarst/MajesticTab';
const CHANNEL_KEY = 'updateChannel';
const LAST_CHECK_KEY = 'updateLastCheck';
const DISMISSED_KEY = 'updateDismissed';
const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
const CHANNELS = ['none', 'alpha', 'stable'];
let defaultChannel = 'stable';

// A dismissal hides one release's banner for one throttle interval, then it shows again.
function isDismissed(label) {
    try {
        const saved = JSON.parse(localStorage.getItem(DISMISSED_KEY) || 'null');
        return saved?.label === label && Date.now() - saved.at < CHECK_INTERVAL_MS;
    } catch {
        return false;
    }
}

export function getUpdateChannel() {
    let saved = localStorage.getItem(CHANNEL_KEY);
    if (saved === 'nightly' || saved === 'canary') saved = 'alpha';
    return CHANNELS.includes(saved) ? saved : defaultChannel;
}

function parseVersion(tag) {
    const match = /(\d+)\.(\d+)\.(\d+)/.exec(tag || '');
    return match ? match.slice(1).map(Number) : null;
}

function isNewerVersion(candidate, current) {
    const a = parseVersion(candidate);
    const b = parseVersion(current);
    if (!a || !b) return false;
    for (let i = 0; i < 3; i++) {
        if (a[i] !== b[i]) return a[i] > b[i];
    }
    return false;
}

function platformAssetPattern() {
    const ua = navigator.userAgent;
    if (/android/i.test(ua)) return /\.apk$/i;
    if (/Win/i.test(navigator.platform)) return /\.exe$/i;
    if (/Mac/i.test(navigator.platform)) return /\.dmg$/i;
    return /\.flatpak$/i;
}

// Desktop builds read a token from the GitHub CLI login (or MAJESTICTAB_UPDATE_TOKEN) so a private repo works.
async function getAuthToken() {
    try {
        return (await window.__TAURI__?.core?.invoke('update_auth_token')) || null;
    } catch {
        return null;
    }
}

async function fetchRelease(channel) {
    // Every alpha has its own tag, so the alpha channel looks for it in the release list.
    const path = channel === 'alpha' ? 'releases?per_page=30' : 'releases/latest';
    const headers = { Accept: 'application/vnd.github+json' };
    const token = await getAuthToken();
    if (token) headers.Authorization = `Bearer ${token}`;
    const response = await fetch(`https://api.github.com/repos/${REPO}/${path}`, { headers, cache: 'no-store' });
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`GitHub returned ${response.status}`);
    const body = await response.json();
    if (channel !== 'alpha') return body;
    return body
        .filter((r) => !r.draft && r.prerelease && /^alpha(-|$)/.test(r.tag_name))
        .sort((a, b) => Date.parse(b.published_at) - Date.parse(a.published_at))[0] || null;
}

// The CPU the app runs on. Builds without the command have it in build-info.js, on the Mac only.
async function cpuArch(buildInfo) {
    try {
        return await window.__TAURI__.core.invoke('cpu_arch');
    } catch {
        return buildInfo.arch;
    }
}

// Returns { label, tag, url, releaseUrl } when a newer build exists on the selected channel, otherwise null.
export async function checkForUpdate(buildInfo, channel = getUpdateChannel()) {
    if (channel === 'none' || !hasFeature('selfUpdate')) return null;
    const release = await fetchRelease(channel);
    if (!release) return null;

    let label;
    if (channel === 'alpha') {
        // Alpha releases are named "Alpha <buildId>".
        const id = (release.name || '').replace(/^Alpha\s+/i, '').trim();
        if (!id || id === buildInfo.buildId) return null;
        if (buildInfo.channel === 'dev') {
            // Local builds have no alpha id: compare the release time to the build's commit time instead.
            if (!buildInfo.commit || !buildInfo.commitDate) return null;
            if (id.endsWith(buildInfo.commit)) return null;
            if (!(Date.parse(release.published_at) > Date.parse(buildInfo.commitDate))) return null;
        }
        label = `Alpha ${id}`;
    } else {
        if (!isNewerVersion(release.tag_name, buildInfo.version)) return null;
        label = release.tag_name;
    }
    const pattern = platformAssetPattern();
    // The release also carries the no-GMS, no-update APK; a build that can update stays on the normal one.
    const matches = (release.assets || []).filter((a) => pattern.test(a.name) && !/-no-update\.apk$/i.test(a.name));
    // Intel macOS files are named "intel" (or "x64"), Apple Silicon ones "apple-silicon" (or "aarch64").
    const arch = await cpuArch(buildInfo);
    const android = /android/i.test(navigator.userAgent);
    // The APK's name carries no CPU: the alpha one is arm64 only (build.yml), the stable one runs on all.
    if (android && channel === 'alpha' && arch && arch !== 'aarch64') return null;
    const archPattern = android ? null : arch === 'x86_64' ? /x64|x86_64|intel/i : arch === 'aarch64' ? /aarch64|arm64|apple-silicon/i : null;
    const forArch = archPattern && matches.find((a) => archPattern.test(a.name));
    // Alpha leaves some CPUs out (build.yml): offer them nothing instead of another CPU's download.
    if (channel === 'alpha' && archPattern && !forArch) return null;
    const asset = forArch || matches[0];
    return { label, tag: release.tag_name, url: asset?.browser_download_url || release.html_url, releaseUrl: release.html_url };
}

async function openExternal(url) {
    const opener = window.__TAURI__?.opener;
    if (opener?.openUrl) await opener.openUrl(url);
    else window.open(url, '_blank', 'noopener');
}

// 'native' (Tauri updater replaces the app and relaunches), 'android' (download the APK and open the
// system installer) or 'manual' (open the download page).
let installModePromise;
function getInstallMode() {
    installModePromise ??= (async () => {
        if (window.AndroidUpdater) return 'android';
        try {
            return await window.__TAURI__.core.invoke('update_install_mode');
        } catch {
            return 'manual';
        }
    })();
    return installModePromise;
}

async function installNatively(update, button, status) {
    const setLabel = (label) => {
        button.textContent = label;
        if (status) status.textContent = label;
    };
    button.disabled = true;
    setLabel('Downloading...');
    let unlisten;
    try {
        unlisten = await window.__TAURI__.event.listen('update-progress', ({ payload }) => {
            if (payload.total) setLabel(`Downloading ${Math.min(100, Math.round((payload.downloaded / payload.total) * 100))}%`);
        });
        // Resolves only if the app fails to restart; on success the process is replaced.
        await window.__TAURI__.core.invoke('install_update', { channel: getUpdateChannel(), tag: update.tag });
    } catch (error) {
        console.warn('[Updater] In-app install failed:', error);
        button.disabled = false;
        button.textContent = 'Download';
        if (status) status.textContent = `Could not install automatically (${error?.message || error}). Opening the download page.`;
        openExternal(update.url);
    } finally {
        unlisten?.();
    }
}

function installOnAndroid(update, button, status) {
    // Only a direct APK asset can be installed; a release page URL means no APK was attached.
    if (!/\.apk$/i.test(update.url)) {
        openExternal(update.url);
        return;
    }
    const setLabel = (label) => {
        button.textContent = label;
        if (status) status.textContent = label;
    };
    button.disabled = true;
    setLabel('Downloading...');
    window.__onAndroidUpdate = (state, percent) => {
        if (state === 'downloading') {
            setLabel(`Downloading ${percent}%`);
        } else if (state === 'installing') {
            button.disabled = false;
            button.textContent = 'Install';
            if (status) status.textContent = 'Confirm the install when Android asks.';
        } else if (state === 'permission') {
            button.disabled = false;
            button.textContent = 'Install';
            if (status) status.textContent = 'Allow installs from MajesticTab in Settings, then tap Install again.';
        } else {
            button.disabled = false;
            button.textContent = 'Download';
            if (status) status.textContent = 'Could not install automatically. Opening the download page.';
            openExternal(update.url);
        }
    };
    window.AndroidUpdater.install(update.url);
}

function wireInstallButton(button, update, mode, status) {
    button.disabled = false;
    button.textContent = mode === 'native' ? 'Install and restart' : mode === 'android' ? 'Install' : 'Download';
    button.onclick = () => {
        if (mode === 'native') installNatively(update, button, status);
        else if (mode === 'android') installOnAndroid(update, button, status);
        else openExternal(update.url);
    };
}

function removeInlineInstall() {
    document.getElementById('updateInstallBtn')?.remove();
    const checkBtn = document.getElementById('updateCheckBtn');
    if (checkBtn) checkBtn.hidden = false;
}

/** A manual check answers in the Settings row it was started from: the install button takes the Check button's place. */
async function showInlineUpdate(update, status) {
    status.textContent = `Update available: ${update.label}`;
    const checkBtn = document.getElementById('updateCheckBtn');
    if (!checkBtn) return;
    const mode = await getInstallMode();
    removeInlineInstall();
    const button = document.createElement('button');
    button.type = 'button';
    button.id = 'updateInstallBtn';
    button.className = checkBtn.className;
    wireInstallButton(button, update, mode, status);
    button.setAttribute('aria-label', `${button.textContent} ${update.label}`);
    checkBtn.insertAdjacentElement('beforebegin', button);
    checkBtn.hidden = true;
}

async function showUpdateBanner(update) {
    const banner = document.getElementById('updateBanner');
    const text = document.getElementById('updateBannerText');
    if (!banner || !text) return;
    text.textContent = update.label;
    banner.hidden = false;
    const button = document.getElementById('updateDownloadBtn');
    const status = document.getElementById('updateStatus');
    const mode = await getInstallMode();
    wireInstallButton(button, update, mode, status);
    document.getElementById('updateDismissBtn').onclick = () => {
        localStorage.setItem(DISMISSED_KEY, JSON.stringify({ label: update.label, at: Date.now() }));
        banner.hidden = true;
    };
}

async function runCheck(buildInfo, { manual }) {
    const status = document.getElementById('updateStatus');
    const banner = document.getElementById('updateBanner');
    if (manual && status) status.textContent = 'Checking...';
    if (manual) removeInlineInstall();
    try {
        const update = await checkForUpdate(buildInfo);
        localStorage.setItem(LAST_CHECK_KEY, String(Date.now()));
        if (update && manual && status) {
            // The answer lives in the check row; the banner is only for unprompted notices.
            if (banner) banner.hidden = true;
            showInlineUpdate(update, status);
        } else if (update && !isDismissed(update.label)) {
            showUpdateBanner(update);
            if (status) status.textContent = `Update available: ${update.label}`;
        } else {
            if (banner) banner.hidden = true;
            if (status) status.textContent = getUpdateChannel() === 'none' ? 'Updates are off.' : 'You are up to date.';
        }
    } catch (error) {
        console.warn('[Updater] Check failed:', error);
        if (manual && status) status.textContent = 'Could not check for updates.';
    }
}

/** "1.0.19", with the alpha build or local commit when there is one. */
export function formatBuildVersion(buildInfo) {
    return buildInfo.channel === 'alpha'
        ? `${buildInfo.version} (alpha ${buildInfo.buildId})`
        : buildInfo.channel === 'dev' && buildInfo.commit
            ? `${buildInfo.version} (local ${buildInfo.commit})`
            : buildInfo.version;
}

export async function initUpdater() {
    if (!window.__TAURI__) return;
    if (!hasFeature('selfUpdate')) {
        // Store channels have no in-app updates: drop the UI so nothing can show or trigger a check.
        document.getElementById('updateSettingsCard')?.remove();
        document.getElementById('updateBanner')?.remove();
        return;
    }
    let buildInfo;
    try {
        buildInfo = (await import('./build-info.js')).default;
    } catch {
        return;
    }

    // Alpha builds follow alpha until the user picks otherwise.
    if (buildInfo.channel === 'alpha') defaultChannel = 'alpha';

    const section = document.getElementById('updateSettingsCard');
    if (section) section.hidden = false;
    const channel = getUpdateChannel();
    document.querySelectorAll('input[name="updateChannelRadio"]').forEach((radio) => {
        radio.checked = radio.value === channel;
        radio.addEventListener('change', () => {
            if (!radio.checked) return;
            localStorage.setItem(CHANNEL_KEY, radio.value);
            localStorage.removeItem(DISMISSED_KEY);
            runCheck(buildInfo, { manual: true });
        });
    });
    document.getElementById('updateCheckBtn')?.addEventListener('click', () => runCheck(buildInfo, { manual: true }));

    const last = Number(localStorage.getItem(LAST_CHECK_KEY)) || 0;
    if (getUpdateChannel() !== 'none' && Date.now() - last > CHECK_INTERVAL_MS) {
        runCheck(buildInfo, { manual: false });
    }
}
