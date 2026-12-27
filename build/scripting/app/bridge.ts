// The script's side of the bridge: what the native app does in Rust and in its iOS plugins, for the calls the
// library needs. The library itself is read by the app's own reader (library_read.wasm, the library-read crate).

import { Script, fetch } from "scripting"
import { BRIDGE } from "./bridge-page"
import { handleSplit, cancelSplit } from "./split"
import { handleCast, closeCast } from "./cast"
import { handleProvider } from "./providers"
import { handleNav } from "./nav"
import { readRange } from "./files"

declare const WebAssembly: any

const BOOKMARK = "majestictab-library"
const DEFAULT_ROOT = () => FileManager.documentsDirectory + "/MajesticTab Library"

const utf8 = (bytes: Uint8Array) => Data.fromUint8Array(bytes)!.toRawString()!
const bytesOf = (text: string) => Data.fromRawString(text)!.toUint8Array()!
const trim = (path: string) => path.replace(/\/+$/, "")
const parentOf = (path: string) => path.slice(0, path.lastIndexOf("/"))

// Scripting's types file says "file" and "directory"; the phone answers "NSFileTypeRegular" and "NSFileTypeDirectory"
function statOf(path: string) {
  if (!FileManager.existsSync(path)) throw new Error("No such file or directory: " + path)
  const stat = FileManager.statSync(path)
  const type = String(stat.type)
  const time = stat.modificationDate
  return {
    isDirectory: type === "directory" || type === "NSFileTypeDirectory",
    isFile: type === "file" || type === "NSFileTypeRegular",
    size: stat.size,
    mtime: Math.floor(time < 100000000000 ? time * 1000 : time),
    ino: 0,
  }
}

const namesIn = (dir: string) => FileManager.readDirectorySync(dir).map(n => n.split("/").pop() as string)
const away = (path: string) => FileManager.isFileStoredIniCloud(path) && !FileManager.isiCloudFileDownloaded(path)

// Folders and files the page may touch: the library, and what the person picked
const allowed = new Set<string>()
function inside(path: unknown): string {
  const p = trim(String(path))
  if (p.split("/").includes("..")) throw new Error("invalid path")
  for (const root of allowed) if (p === root || p.startsWith(root + "/")) return p
  throw new Error("the app has no access to " + p)
}

// The walk of path_source.rs: names starting with "." skipped, .part left out, iCloud placeholders listed as the
// files they stand for when `stubs`
function walk(root: string, rel: string, stubs: boolean, out: any[]) {
  const dir = rel ? root + "/" + rel : root
  if (!FileManager.existsSync(dir)) return out
  const names = namesIn(dir)
  const have = new Set(names)
  for (const name of names) {
    const child = rel ? rel + "/" + name : name
    if (name.startsWith(".")) {
      const real = name.slice(1, -".icloud".length)
      if (stubs && name.endsWith(".icloud") && real && !have.has(real))
        out.push({ path: rel ? rel + "/" + real : real, size: 0, mtime: 0, evicted: true })
      continue
    }
    const info = statOf(root + "/" + child)
    if (info.isDirectory) walk(root, child, stubs, out)
    else if (info.isFile && !name.endsWith(".part"))
      out.push({ path: child, size: info.size, mtime: info.mtime, evicted: away(root + "/" + child) })
  }
  return out
}

let reader: any = null
function readLibrary(args: any) {
  const root = inside(args.place.root)
  // a server library brings its own list, and `root` holds the copy of the files the read opens (src/storage/cloudMirror.js)
  const listing = args.place.listing || walk(root, "", !!args.place.stubs, []).map(r => ({
    path: r.path, size: r.size, remoteOnly: r.evicted,
    version: r.evicted ? "evicted" : r.mtime + ":" + r.size,
    modifiedTime: r.evicted ? "" : new Date(r.mtime).toISOString(),
  }))
  reader = reader || new WebAssembly.Module(FileManager.readAsBytesSync(Script.directory + "/library_read.wasm"))
  // each file's bytes are read at its first read and let go when it is closed (see files.ts)
  const open = new Map<number, { path: string, size: number, data?: Data }>()
  const events: any[] = []
  let next = 0, wasm: any
  const memory = () => new Uint8Array(wasm.memory.buffer)
  const text = (at: number, length: number) => utf8(memory().slice(at, at + length))
  const host = {
    open(at: number, length: number) {
      try {
        const path = inside(root + "/" + text(at, length))
        if (!FileManager.existsSync(path)) return -1
        const info = statOf(path)
        if (!info.isFile) return -2
        open.set(++next, { path, size: info.size })
        return next
      } catch (e) { return -2 }
    },
    size: (handle: number) => open.get(handle)!.size,
    read(handle: number, offset: number, into: number, length: number) {
      try {
        const file = open.get(handle)!
        const want = Math.max(0, Math.min(length, file.size - offset))
        if (want === 0) return 0
        file.data = file.data || FileManager.readAsDataSync(file.path)
        const got = file.data.slice(offset, offset + want).toUint8Array()
        if (!got || got.length !== want) return -1
        memory().set(got, into)
        return got.length
      } catch (e) { return -1 }
    },
    close(handle: number) {
      open.delete(handle)
    },
    emit(at: number, length: number) { events.push(JSON.parse(text(at, length))) },
  }
  wasm = new WebAssembly.Instance(reader, { host }).exports
  const request = bytesOf(JSON.stringify({ listing, state: args.state || null, known: args.known || {} }))
  const at = wasm.alloc(request.length)
  memory().set(request, at)
  wasm.library_read(at, request.length)
  const finish = events.pop()
  delete finish.type
  if (finish.status === "error") throw new Error(finish.why)
  return { value: finish, events }
}

let picked = ""
let awake = false
/** Gives back what a run changed: the screen may sleep again. */
export function closeBridge() {
  cancelSplit()
  closeCast()
  if (awake) Device.setWakeLockEnabled(false)
  awake = false
}

async function httpFetch(args: any) {
  if (!/^https?:\/\//i.test(args.url)) throw new Error("only web addresses can be requested")
  const response = await fetch(args.url, {
    method: args.method,
    headers: Object.fromEntries(args.headers),
    body: args.body ? Data.fromBase64String(args.body) : undefined,
    allowInsecureRequest: true,
  })
  const headers: [string, string][] = []
  // the body arrives unpacked, so what described the packed one no longer does
  response.headers.forEach((value, name) => { if (!/^(content-encoding|content-length|set-cookie)$/i.test(name)) headers.push([name, value]) })
  const data = await response.data()
  headers.push(["content-length", String(data.size)])
  return { status: response.status, statusText: response.statusText, url: response.url, headers, data: data.toBase64String() }
}

// The Files app's export screen: the person chooses where the copies go
async function exportFiles(paths: string[]) {
  const files = paths.map(p => ({ data: FileManager.readAsDataSync(inside(p)), name: folderName(p) }))
  try {
    const saved = await DocumentPicker.exportFiles({ files })
    return saved && saved.length ? "ok" : "cancelled"
  } catch (e: any) {
    if (/cancel/i.test(String(e?.message || e))) return "cancelled"
    throw e
  }
}
function folderName(path: string) { return path.split("/").pop() as string }

// set by installBridge: sends an event to the page's listeners
let emit: (name: string, payload: unknown) => void = () => {}

async function handle(cmd: string, args: any): Promise<{ value?: any, events?: any[] }> {
  if (cmd.startsWith("plugin:apple-nav|")) return handleNav(cmd.slice("plugin:apple-nav|".length), args)
  if (cmd.startsWith("provider_")) return { value: await handleProvider(cmd, args) }
  if (cmd.startsWith("stem_split_"))
    return { value: await handleSplit(cmd, args, (phase, percent) => emit("stem-split-progress", { phase, percent })) }
  if (cmd.startsWith("cast_") || cmd.startsWith("airplay_")) return { value: await handleCast(cmd, args, emit) }
  switch (cmd) {
    case "library_folder_root": {
      const root = trim(args.chosen || DEFAULT_ROOT())
      if (args.chosen) inside(root)
      else allowed.add(root)
      if (!FileManager.existsSync(root)) FileManager.createDirectorySync(root, true)
      return { value: root }
    }
    case "library_folder_list": {
      const prefix = trim(args.prefix || "")
      return { value: walk(inside(args.root), prefix, !!args.stubs, []).map(r => ({ ...r, ino: 0 })) }
    }
    case "library_read_available": return { value: true }
    case "library_read": return readLibrary(args)
    case "library_read_cancel": return {}

    case "plugin:ios-folder|restore": {
      if (!FileManager.bookmarkExists(BOOKMARK)) return { value: { state: "none" } }
      const path = FileManager.bookmarkedPath(BOOKMARK)
      if (!path) return { value: { state: "lost", name: "", reason: "The folder could not be opened." } }
      allowed.add(trim(path))
      return { value: { state: "ok", path: trim(path), name: folderName(trim(path)) } }
    }
    case "plugin:ios-folder|pick": {
      const path = await DocumentPicker.pickDirectory()
      if (!path) return { value: { state: "cancelled" } }
      picked = trim(path)
      allowed.add(picked)
      return { value: { state: "ok", path: picked, name: folderName(picked) } }
    }
    // The app's own file chooser: copies of the chosen files, in a folder of the page's cache
    case "plugin:ios-folder|choose": {
      const chosen = await DocumentPicker.pickFiles({ allowsMultipleSelection: !!args.multiple })
      const files: { path: string; name: string }[] = []
      for (const file of chosen || []) {
        if (away(file)) await FileManager.downloadFileFromiCloud(file)
        const dir = inside(args.dir) + "/" + Date.now() + "-" + files.length
        FileManager.createDirectorySync(dir, true)
        const copy = { path: dir + "/" + folderName(file), name: folderName(file) }
        FileManager.copyFileSync(file, copy.path)
        files.push(copy)
      }
      return { value: { files } }
    }
    case "plugin:ios-folder|keep":
      if (FileManager.bookmarkExists(BOOKMARK)) FileManager.removeFileBookmark(BOOKMARK)
      if (!FileManager.addFileBookmark(picked, BOOKMARK)) throw new Error("The folder could not be kept.")
      return {}
    case "plugin:ios-folder|forget":
      if (FileManager.bookmarkExists(BOOKMARK)) FileManager.removeFileBookmark(BOOKMARK)
      return {}
    case "plugin:ios-folder|fetch": {
      const path = inside(args.path)
      if (FileManager.existsSync(path) && away(path)) await FileManager.downloadFileFromiCloud(path)
      return {}
    }
    case "plugin:ios-folder|replace":
    case "plugin:ios-folder|move": {
      const replace = cmd.endsWith("replace")
      const from = inside(args.from), to = inside(replace ? args.path : args.to)
      if (replace && FileManager.existsSync(to)) FileManager.removeSync(to)
      FileManager.renameSync(from, to)
      return {}
    }
    case "plugin:ios-folder|remove": FileManager.removeSync(inside(args.path)); return {}
    case "plugin:ios-folder|export": return { value: { state: await exportFiles(args.paths) } }
    case "icloud_drive_root": return { value: null }
    case "path.appCacheDir": {
      const dir = trim(FileManager.temporaryDirectory) + "/majestictab-cache"
      allowed.add(dir)   // the app keeps a server library's JSON files here
      return { value: dir }
    }
    case "http.fetch": return { value: await httpFetch(args) }
    case "keep_screen_awake":
      awake = !!args.on
      Device.setWakeLockEnabled(awake)
      return {}

    case "fs.readDir": {
      const dir = inside(args.path)
      if (!statOf(dir).isDirectory) throw new Error("not a folder: " + dir)
      return { value: namesIn(dir).map(name => {
        const info = statOf(dir + "/" + name)
        return { name, isDirectory: info.isDirectory, isFile: info.isFile }
      }) }
    }
    case "fs.stat": return { value: statOf(inside(args.path)) }
    case "fs.exists": return { value: FileManager.existsSync(inside(args.path)) }
    case "fs.mkdir": {
      const dir = inside(args.path)
      if (!FileManager.existsSync(dir)) FileManager.createDirectorySync(dir, args.recursive)
      return {}
    }
    case "fs.remove": {
      const path = inside(args.path)
      if (statOf(path).isDirectory && !args.recursive && namesIn(path).length) throw new Error("the folder is not empty")
      FileManager.removeSync(path)
      return {}
    }
    case "fs.rename": {
      const from = inside(args.from), to = inside(args.to)
      statOf(from)
      if (FileManager.existsSync(to)) FileManager.removeSync(to)
      FileManager.renameSync(from, to)
      return {}
    }
    case "fs.copyFile": FileManager.copyFileSync(inside(args.from), inside(args.to)); return {}
    case "fs.read": {
      const path = inside(args.path)
      const size = statOf(path).size
      const want = Math.max(0, Math.min(args.length, size - args.offset))
      if (!want) return { value: "" }
      const got = await readRange(path, args.offset, want)
      if (got.size !== want) throw new Error("could not read " + path)
      return { value: got.toBase64String() }
    }
    case "fs.write": {
      const path = inside(args.path)
      if (!FileManager.existsSync(parentOf(path))) throw new Error("No such file or directory: " + parentOf(path))
      const data = args.data ? Data.fromBase64String(args.data) : Data.fromUint8Array(new Uint8Array(0))
      if (!data) throw new Error("bad data for " + path)
      if (args.offset === 0) await FileManager.writeAsData(path, data)
      else {
        // the app writes a file from start to end; anything else is not supported here
        if (statOf(path).size !== args.offset) throw new Error("only appending is supported: " + path)
        await FileManager.appendData(path, data)
      }
      return {}
    }

    case "dialog.open": {
      if (args.directory) {
        const dir = await DocumentPicker.pickDirectory()
        if (!dir) return { value: null }
        allowed.add(trim(dir))
        return { value: trim(dir) }
      }
      const files = await DocumentPicker.pickFiles({ allowsMultipleSelection: !!args.multiple })
      if (!files || !files.length) return { value: null }
      // The app owns what it is given here and deletes it after reading, so it only ever gets a copy: never the
      // person's own file, which is also left out of what the page may touch
      const copies: string[] = []
      for (const file of files) {
        if (away(file)) await FileManager.downloadFileFromiCloud(file)
        const dir = trim(FileManager.temporaryDirectory) + "/majestictab-picked/" + Date.now() + "-" + copies.length
        FileManager.createDirectorySync(dir, true)
        const copy = dir + "/" + folderName(file)
        FileManager.copyFileSync(file, copy)
        copies.push(copy)
      }
      return { value: args.multiple ? copies : copies[0] }
    }
    case "opener.openUrl": await Safari.openURL(args.url); return {}
    case "get_opened_url":
    case "get_opened_file": return { value: null }
    case "take_shared_files": return { value: [] }
    default: throw new Error("not available in Scripting: " + cmd)
  }
}

export async function installBridge(web: WebViewController, note: (text: string) => void) {
  allowed.add(trim(FileManager.temporaryDirectory))
  const told = new Set<string>()
  emit = (name, payload) => {
    web.evaluateJavaScript(`window.__mtEmit(${JSON.stringify(name)}, ${JSON.stringify(payload)})`).catch(() => {})
  }
  await web.addScriptMessageHandler("tauri", async (message: string) => {
    const { cmd, args } = JSON.parse(message)
    try {
      const at = Date.now()
      const reply = await handle(cmd, args || {})
      if (cmd === "library_read") note("library read: " + reply.value.status + " in " + (Date.now() - at) + " ms, "
        + reply.events!.filter(e => e.type === "song").length + " songs")
      return JSON.stringify(reply)
    } catch (e: any) {
      const error = String(e?.message || e)
      // once per command and message; a missing file is an ordinary answer
      if (!/No such file/.test(error) && !told.has(cmd + error)) { told.add(cmd + error); note("bridge: " + cmd + ": " + error) }
      // the page reads a provider's failure as { message, fatal }
      return JSON.stringify({ error: typeof e?.fatal === "boolean" ? { message: error, fatal: e.fatal } : error })
    }
  })
  await web.addUserScript({ source: BRIDGE, injectionTime: "documentStart" })
}
