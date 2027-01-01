#!/usr/bin/env node
// Captures the landing page's pictures from the real app: docs/img/app/*.webp and the hero loop (webm, mp4, poster).
//
// Needs: a dev server that sends CORS headers serving the repo root, a browser from tests/debug_browser.py --port 9344 (and --force-device-scale-factor=2 for the hero loop),
// Node 22+, python3 (the recording and stem pictures), `npm install` in build/tauri (stem picture only) and ffmpeg (hero loop only). See "Local dev server and debug browser" in tests/AGENTS.md.
//   node support/tools/landing/capture.mjs [--port 9344] [--base http://localhost:8765] [--only reader,practice] [--no-video]
// The stills show only the repo's own fixture, `Duo No 2 In G Major.gp5`; the hero loop also shows tests/Prelude.mpak and tests/Equinox.mpak.
import { writeFileSync, mkdirSync, mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, '../../../docs/img/app');
const arg = (n, d) => { const i = process.argv.indexOf('--' + n); return i > 0 ? process.argv[i + 1] : d; };
const PORT = arg('port', '9344');
const BASE = arg('base', 'http://localhost:8765');
const ONLY = arg('only', '') ? arg('only').split(',') : null;
const FIXTURE = 'Duo No 2 In G Major.gp5';
const DEMO_PARTS = readFileSync(join(here, '../demo_parts.js'), 'utf8');
const URL_ = `${BASE}/src/?test=${encodeURIComponent(FIXTURE)}`;
mkdirSync(out, { recursive: true });

const targets = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
const page = targets.find(t => t.type === 'page' && t.url.includes(new URL(BASE).host));
if (!page) throw new Error('No page target; start Edge with --remote-debugging-port=' + PORT);
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise(r => ws.addEventListener('open', r, { once: true }));
let id = 0; const pending = new Map(); const listeners = [];
ws.addEventListener('message', e => {
  const m = JSON.parse(e.data);
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m.result ?? {}); pending.delete(m.id); }
  else listeners.forEach(l => l(m));
});
const cdp = (method, params = {}) => new Promise(r => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
const ev = async (expression) => (await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: true })).result?.value;
const sleep = ms => new Promise(r => setTimeout(r, ms));
// A window the OS considers hidden throttles the app's timers and loading stalls; keep the page in front and focused
await cdp('Page.bringToFront'); await cdp('Emulation.setFocusEmulationEnabled', { enabled: true });
// Windows draws scrollbars over the page; the pictures show none
await cdp('Emulation.setScrollbarsHidden', { hidden: true });

async function open({ w, h, theme, dsf = 2, mobile = false, url = URL_, lib = false, ready = 'Artists' }) {
  await cdp('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: dsf, mobile });
  await cdp('Page.navigate', { url });
  await sleep(1500);
  await ev(`localStorage.setItem('majestictab_theme', ${JSON.stringify(theme)})`);
  // wait until the app has started and the score has finished loading and laying out (splash and loading card gone, pages drawn).
  // A dev server can drop one of the app's many module requests, which leaves the splash up for good: load again.
  const loaded = lib
    ? `document.body.innerText.includes(${JSON.stringify(ready)})`
    : `!/Loading score|Laying out|Rendering|Parsing/i.test(document.body.innerText) && document.querySelectorAll('.at-surface svg').length > 10 && !!document.querySelector('#viewToggleBtn')?.offsetParent`;
  let ok = false;
  for (let attempt = 1; !ok && attempt <= 3; attempt++) {
    await cdp('Page.navigate', { url });
    await sleep(1000);
    for (let i = 0; !ok && i < 120; i++) {
      ok = await ev(`!document.getElementById('bootSplash') && ${loaded}`);
      if (!ok) await sleep(500);
    }
    if (!ok) console.warn(`the app did not finish loading (attempt ${attempt} of 3): ${url}`);
  }
  if (!ok) throw new Error('the app did not finish loading; check the dev server');
  await sleep(1500);
  await ev(DEMO_PARTS);
}
const click = (sel) => ev(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return false; el.click(); return true; })()`);
async function shot(name, clip) {
  // The browser-storage banner is for the web app only; the site's pictures show the app without it
  await ev(`document.getElementById('webCtaBanner')?.remove()`); await sleep(300);
  const r = await cdp('Page.captureScreenshot', { format: 'webp', quality: 86, ...(clip && { clip: { ...clip, scale: 1 } }) });
  writeFileSync(join(out, name + '.webp'), Buffer.from(r.data, 'base64'));
  console.log('wrote', name + '.webp');
}
const want = n => !ONLY || ONLY.includes(n);

// The Guitar panel picture: the tab (D Standard) rewritten for 7-string standard with a capo
async function guitarFit() {
  const wait = async (js) => { for (let i = 0; i < 30 && !(await ev(js)); i++) await sleep(300); };
  await click('label[for="synthStringCount7"]'); await sleep(2500);
  await ev(`(() => { const s = document.querySelector('#adaptTuningSelect'); s.value = '7-String Standard'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await sleep(1500);
  await click('label[for="adaptMethodCapo"]'); await sleep(800);
  await ev(`(() => { const s = document.querySelector('#adaptCapoSelect'); s.value = '2'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await wait(`/Capo \\d/.test(document.querySelector('#adaptSummary')?.textContent || '')`);
  await sleep(1500);
}

// ---- stills: desktop 1440x900 and phone 390x844, Slate Blue (the site's own finish) and Snow White
const PANELS = { view: '#viewToggleBtn', practice: '#practiceToggleBtn', sound: '#soundToggleBtn', tracks: '#viewTracksBtn', tools: '#toolsToggleBtn', guitar: '#guitarToggleBtn' }; // Guitar last: it rewrites the tab
for (const [suffix, size] of [['', { w: 1440, h: 900 }], ['-phone', { w: 390, h: 844, mobile: true }]]) {
  for (const theme of ['Slate Blue', 'Snow White']) {
    const tag = theme === 'Slate Blue' ? '' : '-snow';
    if (theme === 'Snow White' && !want('snow')) continue;
    // nothing wanted from this loop: leave the saved fretboard state alone for the captures below
    if (!['reader', 'snow', ...Object.keys(PANELS)].some(want)) continue;
    await open({ ...size, theme });
    // every reader picture (the score alone and the five button panels) is shot without the fretboard
    await click('#fretboardDockBtn[aria-pressed="true"]'); await sleep(700);
    if (want('reader')) await shot(`reader${suffix}${tag}`);
    if (theme !== 'Slate Blue') continue;
    for (const [name, sel] of Object.entries(PANELS)) {
      if (!want(name)) continue;
      if (name === 'tracks') { await click('#viewToggleBtn'); await sleep(900); } // Tracks opens from the View menu
      if (!(await click(sel))) throw new Error(`${name}: no ${sel} to click`);
      await sleep(900);
      if (name === 'guitar') await guitarFit();
      await shot(`${name}${suffix}`);
      // the reader section of the landing page shows the desktop panel on its own, large enough to read
      if (!suffix && name !== 'tracks') {
        const box = await ev(`(() => { const el = [...document.querySelectorAll('.tools-menu, #synthDropdownPanel, #ytDropdownPanel')].find(e => e.offsetParent || e.getClientRects().length); if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; })()`);
        if (!box) throw new Error(`${name}: no open panel to crop`);
        await shot(`panel-${name}`, box);
      }
      if (name !== 'tracks') { await click(sel); await sleep(500); } // close again; Escape closes Tracks
      await ev(`document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'}))`); await sleep(300);
    }
  }
}

// ---- library: the seeded demo library (invented artists from support/tools/demo_library.json), artists and tunings views.
// A browser keeps no library, so these pages get the mock app shell the store screenshots use.
const MOCK_SHELL = readFileSync(join(here, '../mock_library_shell.js'), 'utf8');
const SEED_DEMO = readFileSync(join(here, '../seed_demo_library.js'), 'utf8').replace(/^\/\/.*\n/gm, '');
async function seedLibrary() {
  const demo = JSON.parse(readFileSync(join(here, '../demo_library.json'), 'utf8'));
  const covers = {};
  for (const [artist, albums] of Object.entries(demo.library)) {
    for (const album of Object.keys(albums)) {
      const slug = `${artist}_${album}`.replace(/[^\p{L}\p{N}_]/gu, '_').toLowerCase();
      covers[`${artist}|${album}`] = 'data:image/jpeg;base64,' + readFileSync(join(here, '../../store/.cover-cache', slug + '.jpg'), 'base64');
    }
  }
  await ev(`(${SEED_DEMO})(${JSON.stringify([demo, covers])}).then(() => window.__seeded = true)`);
  if (!(await ev('window.__seeded'))) throw new Error('could not seed the demo library');
}
// Waits for the library itself, so a picture of the Open screen can never be saved in its place
async function libraryReady() {
  for (let i = 0; i < 60; i++) {
    if (await ev(`!document.getElementById('bootSplash') && /Artists/.test(document.body.innerText)`)) return sleep(1500);
    await sleep(500);
  }
  throw new Error('the library did not appear');
}
if (want('library') || want('tunings')) {
  await cdp('Page.enable');
  const { identifier } = await cdp('Page.addScriptToEvaluateOnNewDocument', { source: MOCK_SHELL });
  let seeded = false;
  for (const [suffix, size] of [['', { w: 1440, h: 900 }], ['-phone', { w: 390, h: 844, mobile: true }]]) {
    // before the demo library is seeded there is no Artists tab to wait for, only the splash going away
    await open({ ...size, theme: 'Slate Blue', url: BASE + '/src/', lib: true, ready: seeded ? 'Artists' : '' });
    if (!seeded) { await seedLibrary(); seeded = true; await cdp('Page.navigate', { url: BASE + '/src/' }); await sleep(1500); }
    await libraryReady();
    // the mock shell makes the page think it is the macOS app; drop the window-chrome spacing that goes with it
    await ev(`document.documentElement.classList.remove('tauri-macos')`);
    if (want('library')) await shot(`library${suffix}`);
    if (want('tunings')) {
      await ev(`(() => { const b = [...document.querySelectorAll('button,a')].find(e => /^\\s*Tunings\\s*$/.test(e.textContent) && e.offsetParent); b?.click(); })()`);
      await sleep(1200); await shot(`tunings${suffix}`);
    }
  }
  await cdp('Page.removeScriptToEvaluateOnNewDocument', { identifier });
  await ev(`localStorage.removeItem('__mock_tauri_fs_v1')`);
}
// ---- the Sound panel with a recording and a backing track on the fixture score.
// No real recording may be used: support/tools/demo_recording.py packs the fixture with two silent, synced ones (needs python3).
if (want('original')) {
  const built = spawnSync('python3', [join(here, '../demo_recording.py')], { encoding: 'utf8', maxBuffer: 1 << 26 });
  if (built.status) throw new Error('could not build the demo recording pack: ' + built.stderr);
  const pack = built.stdout.trim();
  for (const [suffix, size] of [['', { w: 1440, h: 900 }], ['-phone', { w: 390, h: 844, mobile: true }]]) {
    await open({ ...size, theme: 'Slate Blue', url: BASE + '/src/', lib: true, ready: 'Open file' });
    const opened = await ev(`(async () => { const m = await import('/src/mpak.js');
      await m.openMpak(new File([Uint8Array.from(atob('${pack}'), c => c.charCodeAt(0))], 'Rondo and minore.mpak')); return true; })()`);
    if (!opened) throw new Error('could not open the demo recording pack');
    await sleep(4000); // let the score finish laying out so the panel can count its bars
    await ev(DEMO_PARTS);
    await ev(`document.getElementById('webCtaBanner')?.remove()`);
    await click('#fretboardDockBtn[aria-pressed="true"]'); await sleep(700);
    if (!(await click('#soundToggleBtn'))) throw new Error('original: no Sound button');
    await sleep(2000);
    if (!(await ev(`/Studio take/.test(document.body.innerText) && /Backing track/.test(document.body.innerText)`))) throw new Error('original: the Sound panel does not list the demo recordings');
    await shot(`original${suffix}`);
  }
}

// ---- the stem Mixer with the guitar muted, on a pack of five silent stems
if (want('stems')) {
  const built = spawnSync('python3', [join(here, '../demo_recording.py'), '--stems'], { encoding: 'utf8', maxBuffer: 1 << 27 });
  if (built.status) throw new Error('could not build the demo stem pack: ' + built.stderr);
  // The app asks for its time-stretch library from /vendor/, which only a built app has; answer from the installed package
  const lib = join(here, '../../../build/tauri/node_modules/@soundtouchjs/audio-worklet/.dist');
  listeners.push(m => {
    if (m.method !== 'Fetch.requestPaused') return;
    const file = new URL(m.params.request.url).pathname.split('/').pop();
    cdp('Fetch.fulfillRequest', { requestId: m.params.requestId, responseCode: 200,
      responseHeaders: [{ name: 'Content-Type', value: 'text/javascript' }], body: readFileSync(join(lib, file)).toString('base64') });
  });
  await cdp('Fetch.enable', { patterns: [{ urlPattern: '*/vendor/soundtouch/*' }] });
  for (const [suffix, size] of [['', { w: 1440, h: 900 }], ['-phone', { w: 390, h: 844, mobile: true }]]) {
    await open({ ...size, theme: 'Slate Blue', url: BASE + '/src/', lib: true, ready: 'Open file' });
    await ev(`(async () => { const m = await import('/src/mpak.js');
      await m.openMpak(new File([Uint8Array.from(atob('${built.stdout.trim()}'), c => c.charCodeAt(0))], 'Rondo and minore.mpak')); })()`);
    await sleep(4000);
    await ev(DEMO_PARTS);
    await ev(`document.getElementById('webCtaBanner')?.remove()`);
    await click('#fretboardDockBtn[aria-pressed="true"]'); await sleep(700);
    await click('#soundToggleBtn'); await sleep(2000);
    if (!(await click('#soundMixerBtn'))) throw new Error('stems: the Sound panel has no Mixer');
    await sleep(1200);
    // Guitar is the first stem, so the first M on screen is its mute
    if (!(await ev(`(() => { const b = [...document.querySelectorAll('.modal.show button, [role=dialog] button')].find(e => e.textContent.trim() === 'M' && e.offsetParent); b?.click(); return !!b; })()`))) throw new Error('stems: no mute button');
    await sleep(800);
    await shot(`stems${suffix}`);
  }
  await cdp('Fetch.disable');
}

// ---- NAM Rig over the fixture score, switched on with a sample rig. A browser has no rig, so the mock app shell stands in.
if (want('rig')) {
  await cdp('Page.enable');
  const { identifier } = await cdp('Page.addScriptToEvaluateOnNewDocument', { source: MOCK_SHELL });
  const until = async (js, what) => { for (let i = 0; i < 40; i++) { if (await ev(js)) return; await sleep(500); } throw new Error('rig: ' + what); };
  for (const [suffix, size] of [['', { w: 1440, h: 900 }], ['-phone', { w: 390, h: 844, mobile: true }]]) {
    await ev(`localStorage.removeItem('__mock_tauri_fs_v1')`);
    await open({ ...size, theme: 'Slate Blue' });
    await ev(`document.documentElement.classList.remove('tauri-macos')`);
    await click('#fretboardDockBtn[aria-pressed="true"]'); await sleep(700);
    await until(`!!document.getElementById('rigPill') && document.getElementById('rigPill').style.display !== 'none'`, 'NAM Rig is not offered');
    await click('#rigToggleBtn');
    await until(`document.querySelectorAll('#rigChoice option').length > 1`, 'the sample rigs did not appear');
    await ev(`(() => { const s = document.querySelector('#rigChoice'); s.value = [...s.options].find(o => o.textContent === 'Modern').value; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    await sleep(700);
    await click('#rigModal [data-power]');
    await until(`document.querySelector('#rigModal [data-power]')?.getAttribute('aria-pressed') === 'true'`, 'it did not switch on');
    await sleep(1500);
    await shot(`rig${suffix}`);
  }
  await cdp('Page.removeScriptToEvaluateOnNewDocument', { identifier });
  await ev(`localStorage.removeItem('__mock_tauri_fs_v1')`);
}
// ---- the link preview (og:image), 1200x630
if (want('og')) {
  await open({ w: 1200, h: 630, theme: 'Slate Blue', dsf: 1 });
  await ev(`document.getElementById('webCtaBanner')?.remove()`); await sleep(500);
  const r = await cdp('Page.captureScreenshot', { format: 'jpeg', quality: 88 });
  writeFileSync(join(out, 'og.jpg'), Buffer.from(r.data, 'base64'));
  console.log('wrote og.jpg');
}

// ---- hero loop: tablet portrait, Slate Blue, three parts in turn: Guitar Pro (the fixture), a text tab (tests/Prelude.mpak)
// and a PDF chart (tests/Equinox.mpak). The parts are joined with a slide, and the page's Guitar Pro / Text / PDF row follows them through data-segments on the video (written below).
// The two packs are the repo's own test files; they are opened from BASE/tests/ and never copied anywhere.
if (want('hero') && !process.argv.includes('--no-video')) {
  // Rendered at 2x like a real tablet (a real tablet's screen); the screencast scales the frames down to W x H
  const W = 820, H = 1100, FADE = 0.6;
  await cdp('Emulation.clearDeviceMetricsOverride');
  if ((await ev('devicePixelRatio')) !== 2) throw new Error('start the browser with --force-device-scale-factor=2 to record the hero loop');
  const dir = mkdtempSync(join(tmpdir(), 'mt-hero-'));
  const run = (...a) => { const r = spawnSync('ffmpeg', ['-y', '-loglevel', 'error', ...a], { stdio: 'inherit' }); if (r.status) throw new Error('ffmpeg failed'); };
  const frames = [];
  listeners.push(m => {
    if (m.method !== 'Page.screencastFrame' || !frames.rec) return;
    const f = join(dir, `${frames.rec}-${String(frames.length).padStart(6, '0')}.jpg`);
    writeFileSync(f, Buffer.from(m.params.data, 'base64'));
    frames.push({ f, t: m.params.metadata.timestamp, part: frames.rec });
    cdp('Page.screencastFrameAck', { sessionId: m.params.sessionId });
  });
  const openPack = async (name) => {
    // a browser keeps no library, so the start screen here is Open, not the library
    await open({ w: W, h: H, theme: 'Slate Blue', dsf: 2, url: BASE + '/src/', lib: true, ready: 'Open file' });
    await ev(`window.__r = 'pending'; (async () => { try {
      const b = await (await fetch(${JSON.stringify(`${BASE}/tests/${name}`)})).blob();
      const m = await import('/src/mpak.js');
      await m.openMpak(new File([b], ${JSON.stringify(name)}));
      window.__r = 'opened'; } catch (e) { window.__r = 'ERR ' + e.message } })(); 1`);
    for (let i = 0; i < 60 && (await ev('window.__r')) === 'pending'; i++) await sleep(500);
    if ((await ev('window.__r')) !== 'opened') throw new Error(`could not open ${name}: ${await ev('window.__r')}`);
    await sleep(3000);
    await ev(`document.getElementById('webCtaBanner')?.remove()`);
  };
  const record = async (part, seconds, during) => {
    frames.rec = part;
    await cdp('Page.startScreencast', { format: 'jpeg', quality: 92, maxWidth: W, maxHeight: H, everyNthFrame: 1 });
    await during();
    await sleep(seconds * 1000);
    await cdp('Page.stopScreencast');
    frames.rec = null;
    const mine = frames.filter(fr => fr.part === part).sort((a, b) => a.t - b.t); // frames can arrive out of order
    if (mine.length < 20) {
      const state = await ev(`JSON.stringify({ play: document.querySelector('#globalPlayPauseBtn')?.title, disabled: document.querySelector('#globalPlayPauseBtn')?.disabled, page: document.visibilityState })`);
      throw new Error(`${part}: screencast gave only ${mine.length} frames ${state}`);
    }
    const list = mine.map((fr, i) => `file '${fr.f}'\nduration ${((mine[i + 1]?.t ?? fr.t + 0.04) - fr.t).toFixed(4)}`).join('\n');
    writeFileSync(join(dir, part + '.txt'), list + `\nfile '${mine.at(-1).f}'\n`);
    run('-f', 'concat', '-safe', '0', '-i', join(dir, part + '.txt'), '-vf', 'fps=30,format=yuv420p', '-an', '-c:v', 'libx264', '-crf', '16', join(dir, part + '-raw.mp4'));
  };
  const play = () => ev(`document.querySelector('#globalPlayPauseBtn')?.click()`);

  // 1. Guitar Pro: the fixture with the fretboard open, a few bars playing
  await open({ w: W, h: H, theme: 'Slate Blue', dsf: 2 });
  if (await ev(`document.querySelector('#fretboardDockBtn')?.getAttribute('aria-pressed') !== 'true'`)) await click('#fretboardDockBtn');
  await sleep(900);
  if (!(await ev(`document.querySelector('#fretboardDockBtn')?.getAttribute('aria-pressed') === 'true'`))) throw new Error('fretboard did not open');
  await shot('hero-poster');
  await record('gp', 6, async () => { await play(); setTimeout(play, 5800); });

  // 2. Text: Prelude, played so the page turns by itself
  await openPack('Prelude.mpak');
  // the file's own header credits the site and its author with links and an address; the picture starts at the tuning line
  await ev(`document.querySelectorAll('.text-line').forEach(l => { if (/classtab|wussu|MIDI:|video:/i.test(l.textContent)) l.style.display = 'none'; })`);
  await sleep(500);
  await record('txt', 6, async () => { await play(); setTimeout(play, 5800); });

  // 3. PDF: Equinox (its pack lists a video, which is only a link now), then the Tools menu and the Chord library
  await openPack('Equinox.mpak');
  await sleep(1500);
  // halfway through, the Tools menu opens and the Chord library is chosen from it
  await record('pdf', 9, async () => {
    await play();
    setTimeout(() => click('#toolsToggleBtn'), 3500);
    setTimeout(() => click('#toolsMenu [data-ref-tab="chords"]'), 5200);
    setTimeout(play, 8800);
  });

  // Frame each part in a thin tablet bezel on the page's ground colour, then join them: each device pushes the next in from the
  // right, so the bezel travels with the screen. The page shows the video with no frame of its own (docs/site.css .hero-video).
  const B = 12, M = 12, RO = 20, RI = 8;            // bezel, margin to the video edge, outer and screen corner radius
  const SW = W + 2 * (B + M), SH = H + 2 * (B + M);
  const round = (w, h, r) => `if(gt(min(X,${w - 1}-X),${r})+gt(min(Y,${h - 1}-Y),${r}),255,if(lte(hypot(${r}-min(X,${w - 1}-X),${r}-min(Y,${h - 1}-Y)),${r}),255,0))`;
  const parts = ['gp', 'txt', 'pdf'];
  const len = p => { const r = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', join(dir, p + '.mp4')]); return parseFloat(r.stdout); };
  for (const p of parts) {
    const raw = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', join(dir, p + '-raw.mp4')]);
    const dur = parseFloat(raw.stdout);
    run('-i', join(dir, p + '-raw.mp4'),
      '-f', 'lavfi', '-i', `color=c=0x05070c:s=${W + 2 * B}x${H + 2 * B}:r=30`,
      '-f', 'lavfi', '-i', `color=c=0x1e2636:s=${SW}x${SH}:r=30`,
      '-filter_complex', `[0:v]format=yuva420p,geq=lum='lum(X,Y)':cb='cb(X,Y)':cr='cr(X,Y)':a='${round(W, H, RI)}'[scr];` +
        `[1:v]format=yuva420p,geq=lum='lum(X,Y)':cb='cb(X,Y)':cr='cr(X,Y)':a='${round(W + 2 * B, H + 2 * B, RO)}'[bz];` +
        `[2:v][bz]overlay=${M}:${M}[x];[x][scr]overlay=${M + B}:${M + B},format=yuv420p[v]`,
      '-map', '[v]', '-t', String(dur), '-an', '-c:v', 'libx264', '-crf', '16', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', join(dir, p + '.mp4'));
  }
  const d = parts.map(len);
  const starts = [0, d[0] - FADE, d[0] + d[1] - 2 * FADE];
  const f1 = `[0][1]xfade=transition=slideleft:duration=${FADE}:offset=${starts[1]}[a];[a][2]xfade=transition=slideleft:duration=${FADE}:offset=${starts[2]}`;
  const joined = join(dir, 'hero-all.mp4');
  run(...parts.flatMap(p => ['-i', join(dir, p + '.mp4')]), '-filter_complex', f1, '-an', '-c:v', 'libx264', '-crf', '14', joined);
  const total = len('hero-all');
  run('-i', joined, '-an', '-c:v', 'libvpx-vp9', '-crf', '34', '-b:v', '0', '-row-mt', '1', join(out, 'hero.webm'));
  run('-i', joined, '-an', '-c:v', 'libx264', '-crf', '30', '-preset', 'slow', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', join(out, 'hero.mp4'));
  // the row under the loop switches in the middle of each push
  const seg = [0, starts[1] + FADE / 2, starts[2] + FADE / 2, total].map(n => +n.toFixed(2)).join(',');
  const idx = join(here, '../../../docs/index.html');
  writeFileSync(idx, readFileSync(idx, 'utf8').replace(/data-segments="[^"]*"/, `data-segments="${seg}"`));
  // the poster is the framed first frame (the browser encodes the webp, so no extra tool is needed)
  run('-i', joined, '-frames:v', '1', join(dir, 'poster.png'));
  const png = readFileSync(join(dir, 'poster.png')).toString('base64');
  const webp = await ev(`(async () => { const i = new Image(); i.src = 'data:image/png;base64,${png}'; await i.decode();
    const c = document.createElement('canvas'); c.width = i.width; c.height = i.height; c.getContext('2d').drawImage(i, 0, 0);
    return c.toDataURL('image/webp', 0.86); })()`);
  if (!webp?.startsWith('data:image/webp')) throw new Error('could not encode the poster');
  writeFileSync(join(out, 'hero-poster.webp'), Buffer.from(webp.split(',')[1], 'base64'));
  console.log(`video is ${SW}x${SH}`);
  rmSync(dir, { recursive: true, force: true });
  console.log('wrote hero.webm, hero.mp4 and data-segments', seg);
}
ws.close();
