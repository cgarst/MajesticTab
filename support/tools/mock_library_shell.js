// A stand-in for the app's shell and file system, kept in localStorage, so a plain browser page has a library
// (src/libraryHere.js). Injected before the page's own scripts by store_screenshots.py and landing/capture.mjs.
(() => {
  if (!window.__TAURI__?.fs) {
    const KEY = '__mock_tauri_fs_v1';
    let mem = {};
    const load = () => { try { const d = JSON.parse(localStorage.getItem(KEY) || '{}'); if (!d['/mock-library']) d['/mock-library'] = { d: 1, m: Date.now() }; return d; } catch { return { '/mock-library': { d: 1, m: Date.now() }, ...mem }; } };
    const save = (db) => { mem = db; try { localStorage.setItem(KEY, JSON.stringify(db)); } catch {} };
    const norm = (p) => String(p || '').replace(/\\/g, '/').replace(/\/+/g, '/').replace(/\/$/, '') || '/';
    const enc = (u8) => { let s = ''; for (let i = 0; i < u8.length; i++) s += String.fromCharCode(u8[i]); return btoa(s); };
    const dec = (b64) => { const s = atob(b64), u = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i); return u; };
    const enoent = (p) => Object.assign(new Error('ENOENT: ' + p), { code: 'ENOENT' });
    const fs = {
      async readFile(p) { const k = norm(p), e = load()[k]; if (!e || e.d) throw enoent(k); return dec(e.v || ''); },
      async writeFile(p, data) {
        const k = norm(p), db = load(), u = data instanceof Uint8Array ? data : new Uint8Array(data);
        const parts = k.split('/').filter(Boolean);
        for (let i = 1; i < parts.length; i++) { const d = '/' + parts.slice(0, i).join('/'); if (!db[d]) db[d] = { d: 1, m: Date.now() }; }
        db[k] = { d: 0, v: enc(u), s: u.length, m: Date.now() }; save(db);
      },
      async mkdir(p) {
        const k = norm(p), db = load(), parts = k.split('/').filter(Boolean);
        for (let i = 1; i <= parts.length; i++) { const d = '/' + parts.slice(0, i).join('/'); if (!db[d]) db[d] = { d: 1, m: Date.now() }; }
        save(db);
      },
      async exists(p) { return Boolean(load()[norm(p)]); },
      async stat(p) { const k = norm(p), e = load()[k]; if (!e) throw enoent(k); return { isDirectory: Boolean(e.d), isFile: !e.d, size: e.s || 0, mtime: e.m || 0 }; },
      async readDir(p) {
        const k = norm(p), db = load(); if (!db[k]?.d) throw enoent(k);
        const pref = k === '/' ? '/' : k + '/', out = [], seen = new Set();
        for (const [path, e] of Object.entries(db)) {
          if (!path.startsWith(pref)) continue;
          const rest = path.slice(pref.length);
          if (!rest || rest.includes('/') || seen.has(rest)) continue;
          seen.add(rest); out.push({ name: rest, isDirectory: Boolean(e.d), isFile: !e.d });
        }
        return out;
      },
      async remove(p, opts) {
        const k = norm(p), db = load(); if (!db[k]) throw enoent(k);
        const pref = k + '/';
        for (const path of Object.keys(db)) if (path === k || (opts?.recursive && path.startsWith(pref))) delete db[path];
        save(db);
      },
      async rename(from, to) {
        const a = norm(from), b = norm(to), db = load(); if (!db[a]) throw enoent(a);
        db[b] = db[a]; delete db[a]; save(db);
      },
    };
    class Channel { constructor() { this.onmessage = () => {}; } }
    const sha256 = async (u8) => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', u8)), (b) => b.toString(16).padStart(2, '0')).join('');
    const readLibrary = async (onEvent) => {
      const db = load(), prefix = '/mock-library/', roots = [], hashes = {};
      for (const [path, e] of Object.entries(db)) {
        if (e.d || !path.startsWith(prefix) || !path.endsWith('/song.json')) continue;
        const relDir = path.slice(prefix.length, -'/song.json'.length);
        if (!relDir || relDir.startsWith('_library/')) continue;
        const doc = JSON.parse(new TextDecoder().decode(dec(e.v || '')));
        const dirPref = prefix + relDir + '/';
        const idxScores = doc?._index?.scores || [];
        const scores = Object.keys(db)
          .filter((k) => !db[k].d && k.startsWith(dirPref) && !k.slice(dirPref.length).includes('/') && /\.(gp[345x]?|pdf|txt)$/i.test(k))
          .map((k) => {
            const file = k.slice(dirPref.length);
            const sha = idxScores.find((s) => s.file === file)?.sha256;
            if (sha) hashes[relDir + '/' + file] = sha;
            return file;
          });
        // as the app's reader does, hash each tab file, also the ones song.json does not index yet
        const scoreHashes = {};
        for (const file of scores) scoreHashes[file] = hashes[relDir + '/' + file] ||= await sha256(dec(db[dirPref + file].v || ''));
        roots.push({
          scoreHashes,
          path: relDir, kind: 'song', fingerprint: String(e.m || 1), files: ['song.json', ...scores], hidden: false,
          parts: { scores, packs: [], audio: [], sync: [], other: [], tabFolders: [], stemGroups: [], pdfs: [] },
        });
        onEvent?.onmessage?.({
          type: 'song', path: relDir,
          inputs: { songJson: { doc, path: relDir + '/song.json' }, packs: [], syncData: {}, tabSyncData: {}, stemsData: null, bookDoc: null, book: null, albumBooks: [] },
        });
      }
      onEvent?.onmessage?.({ type: 'reconciled', result: { roots, state: { table: {}, songs: {}, token: null }, removed: [] } });
      return { status: 'done', hashes };
    };
    // NAM Rig without the audio: enough for its screen to draw, switch on and take the sample rigs. A TV has none.
    const captures = {};
    const rig = { running: false, active: 0 };
    const device = (id, name) => ({ id, name });
    const rigCommands = /Android TV/.test(navigator.userAgent) ? {} : {
      rig_status: () => ({ ...rig, busy: false, errors: 0, lost: false, captured: Date.now(), played: Date.now() }),
      rig_devices: () => ({ inputs: [device('in', 'USB audio interface')], outputs: [device('out', 'USB audio interface')], buffers: [64, 128, 256], asio_buffers: [], asio: false, exclusive: false, moves: false, default_output: 'out', fixed: false }),
      rig_apply: (args) => { rig.running = true; rig.active = args.config?.active || 0; return { bridge: null, turn_down: false }; },
      rig_select: (args) => { rig.active = args.preset; },
      rig_stop: () => { rig.running = false; },
      rig_asio: () => false,
      rig_capture_write: (args) => { captures[args.name] = args.data; return args.name; },
      rig_capture_read: (args) => captures[args.name] || [],
    };
    window.__mockRig = 'rig_status' in rigCommands;
    window.__TAURI__ = {
      event: { listen: async () => () => {} },
      core: {
        Channel,
        invoke: async (cmd, args) => {
          if (Object.hasOwn(rigCommands, cmd)) return rigCommands[cmd](args);
          if (cmd === 'library_folder_root') return '/mock-library';
          if (cmd === 'library_read_available') return true;
          if (cmd === 'library_read') return readLibrary(args?.onEvent);
          if (cmd === 'library_folder_list') {
            const db = load(), root = norm(args?.root || '/mock-library');
            const pref = (args?.prefix || '').replace(/^\/+|\/+$/g, '');
            const base = pref ? root + '/' + pref + '/' : root + '/';
            const out = [];
            for (const [p, e] of Object.entries(db)) {
              if (e.d || !p.startsWith(base)) continue;
              out.push({ path: p.slice(root.length + 1), size: e.s || 0, mtime: e.m || 0, ino: null });
            }
            return out;
          }
          return null;
        },
      },
      fs,
    };
  }
})();
