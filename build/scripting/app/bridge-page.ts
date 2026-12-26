// Runs in the page before the app: the parts of window.__TAURI__ the app uses, each call passed to bridge.ts.
// With it the app takes itself for the native iOS app.

export const BRIDGE = `
(() => {
  const PIECE = 2 << 20
  class Channel { constructor() { this.onmessage = () => {} } }
  const encode = bytes => {
    let s = ""
    for (let i = 0; i < bytes.length; i += 32768) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 32768))
    return btoa(s)
  }
  const decode = text => {
    const s = atob(text), out = new Uint8Array(s.length)
    for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i)
    return out
  }
  async function send(cmd, args) {
    const reply = JSON.parse(await window.webkit.messageHandlers.tauri.postMessage(JSON.stringify({ cmd, args })))
    if (reply.error !== undefined) throw reply.error
    return reply
  }
  // What the script needs to place the native search field over the page, and to colour what is behind it
  let navChannel = null
  function screenFacts() {
    const probe = document.createElement("div")
    // --s1 is what the library's pages are painted with (design.css, .library-page-view); the body's own colour differs
    probe.style.cssText = "position:fixed;visibility:hidden;padding-top:env(safe-area-inset-top);background-color:var(--s1)"
    document.body.appendChild(probe)
    const safeTop = parseFloat(getComputedStyle(probe).paddingTop) || 0
    let colour = getComputedStyle(probe).backgroundColor
    if (colour === "rgba(0, 0, 0, 0)" || colour === "transparent") colour = getComputedStyle(document.body).backgroundColor
    probe.remove()
    const rgb = colour.match(/[0-9.]+/g)
    const ground = rgb ? "#" + rgb.slice(0, 3).map(n => Math.round(Number(n)).toString(16).padStart(2, "0")).join("") : ""
    return { safeTop, ground }
  }
  async function invoke(cmd, args = {}) {
    const channels = {}
    let plain = {}
    // bytes sent as the whole of the arguments (a piece of audio or of a model)
    if (args instanceof Uint8Array) plain = { data: encode(args) }
    else for (const [key, value] of Object.entries(args || {})) (value instanceof Channel ? channels : plain)[key] = value
    const nav = cmd.startsWith("plugin:apple-nav|")
    if (cmd === "plugin:apple-nav|configure") {
      // the native bar's events (taps, typing) arrive here
      navChannel = channels.onEvent
      window.__mtNav = message => navChannel.onmessage(message)
    }
    if (nav) Object.assign(plain, screenFacts())
    const reply = await send(cmd, plain)
    if (cmd === "stem_split_read") return decode(reply.value).buffer
    const to = nav ? navChannel : Object.values(channels)[0]
    if (to) for (const event of reply.events || []) to.onmessage(event)
    return reply.value
  }
  const call = async (cmd, args) => (await send(cmd, args)).value

  // Web requests go through the script, which the browser's cross-origin rules do not bind (the native app's HTTP plugin)
  async function httpFetch(input, init = {}) {
    const url = String(input && input.url || input)
    const headers = new Headers(init.headers || {})
    let body = null
    if (init.body != null) {
      const whole = new Response(init.body)
      if (!headers.has("content-type") && whole.headers.get("content-type")) headers.set("content-type", whole.headers.get("content-type"))
      body = encode(new Uint8Array(await whole.arrayBuffer()))
    }
    const signal = init.signal
    const aborted = () => new DOMException("The request was aborted.", "AbortError")
    if (signal && signal.aborted) throw aborted()
    const asked = call("http.fetch", { url, method: init.method || "GET", headers: [...headers], body })
    const got = await (signal ? Promise.race([asked, new Promise((_, no) => signal.addEventListener("abort", () => no(aborted()), { once: true }))]) : asked)
    const empty = [101, 204, 205, 304].includes(got.status)
    const response = new Response(empty ? null : decode(got.data), { status: got.status, headers: got.headers })
    Object.defineProperty(response, "url", { value: got.url || url })
    return response
  }

  const info = i => ({ ...i, mtime: new Date(i.mtime) })
  const read = async (path, offset, length) => decode(await call("fs.read", { path, offset, length }))
  async function write(path, offset, bytes) {
    // the first piece replaces the file, the rest go on its end
    let done = 0
    do {
      const piece = bytes.subarray(done, done + PIECE)
      await call("fs.write", { path, offset: offset + done, data: encode(piece) })
      done += piece.length
    } while (done < bytes.length)
  }
  const fs = {
    SeekMode: { Start: 0, Current: 1, End: 2 },
    readDir: path => call("fs.readDir", { path }),
    stat: async path => info(await call("fs.stat", { path })),
    exists: path => call("fs.exists", { path }),
    mkdir: (path, options) => call("fs.mkdir", { path, recursive: !!(options && options.recursive) }),
    remove: (path, options) => call("fs.remove", { path, recursive: !!(options && options.recursive) }),
    rename: (from, to) => call("fs.rename", { from, to }),
    copyFile: (from, to) => call("fs.copyFile", { from, to }),
    async readFile(path) {
      const { size } = await fs.stat(path)
      const out = new Uint8Array(size)
      for (let at = 0; at < size; ) {
        const piece = await read(path, at, Math.min(PIECE, size - at))
        if (!piece.length) throw new Error("could not read all of " + path)
        out.set(piece, at)
        at += piece.length
      }
      return out
    },
    readTextFile: async path => new TextDecoder().decode(await fs.readFile(path)),
    writeFile: async (path, data) => write(path, 0, data instanceof Uint8Array ? data : new Uint8Array(data)),
    writeTextFile: (path, text) => fs.writeFile(path, new TextEncoder().encode(text)),
    async open(path, options = {}) {
      if (options.write && (options.truncate || !(await fs.exists(path)))) await write(path, 0, new Uint8Array(0))
      else await fs.stat(path)
      let at = 0
      return {
        stat: () => fs.stat(path),
        async read(buffer) {
          const piece = await read(path, at, Math.min(buffer.length, PIECE))
          buffer.set(piece)
          at += piece.length
          return piece.length || null
        },
        async write(bytes) { await write(path, at, bytes); at += bytes.length; return bytes.length },
        async seek(offset, whence) { at = whence === 1 ? at + offset : whence === 2 ? (await fs.stat(path)).size + offset : offset; return at },
        async close() {},
      }
    },
  }
  const listeners = {}
  window.__mtEmit = (name, payload) => (listeners[name] || []).forEach(handler => handler({ payload }))

  // When the web view is moved to another tab it can show, for a frame, what is under the library before the library
  // is drawn again. The body there is lighter than the library (--s1), which shows as a flash: make them one colour.
  const under = document.createElement("style")
  under.textContent = "html:has(body.library-view-active), body.library-view-active, body.library-view-active #libraryPage { background: var(--s1) !important; }"
  // the document may not have its first element yet when this runs
  const addUnder = () => (document.head || document.documentElement).appendChild(under)
  if (document.head) addUnder(); else document.addEventListener("DOMContentLoaded", addUnder)

  window.__TAURI__ = {
    scripting: true, // bulk fill and pack export run in the page
    core: { invoke, Channel },
    fs,
    event: {
      async listen(name, handler) {
        (listeners[name] = listeners[name] || []).push(handler)
        return () => { listeners[name] = listeners[name].filter(h => h !== handler) }
      },
      emit: async () => {},
    },
    dialog: { open: options => call("dialog.open", options || {}), save: async () => null },
    http: { fetch: httpFetch },
    path: {
      appCacheDir: () => call("path.appCacheDir", {}),
      join: async (...parts) => parts.join("/").replace(/\\/{2,}/g, "/"),
    },
    opener: { openUrl: url => call("opener.openUrl", { url: String(url) }) },
  }
})()
`
