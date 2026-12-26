// The client of a search provider's API (the shape of the Invidious API, with tabs added), for the app's
// provider_probe / provider_step / provider_discard commands. A port of
// build/tauri/src-tauri/web-core/src/provider_api.rs: keep the two in step. The protocol is written in
// support/guide/pages/provider-api.html.

import { fetch } from "scripting"

const SEARCH_PATH = "/api/v1/search"
const MAX_MATCHES = 12
const MAX_FILE = 250 * 1024 * 1024
const MAX_JSON = 1024 * 1024
const TRIES = 3
const DEFAULT_WAIT = 2
const MAX_WAIT = 30
const TIMEOUT = 300
const TAB_EXTENSIONS = ["gp", "gp3", "gp4", "gp5", "gpx", "pdf", "txt", "mpak"]

export type Provider = { urlTemplate: string, username?: string, password?: string }

// fatal: no connection or a refused login, so a run of many songs stops
export class ProviderError extends Error {
  fatal: boolean
  constructor(message: string, fatal = false) { super(message); this.fatal = fatal }
}

const text = (value: any, key: string): string => typeof value?.[key] === "string" ? value[key] : ""
const number = (value: any): number | null => {
  const n = typeof value === "number" ? value : typeof value === "string" && /^\d+$/.test(value) ? Number(value) : NaN
  return Number.isInteger(n) && n >= 0 ? n : null
}
const trimSlashes = (path: string) => path.replace(/\/+$/, "")

/** The API's base address from a provider's search address (with %s), or null when it is not of this shape. */
export function apiBase(template: string): URL | null {
  let address = String(template || "").trim()
  if (!address) return null
  if (!/^https?:\/\//i.test(address)) address = "https://" + address
  try {
    const url = new URL(address.split("%s").join("__words__"))
    const path = trimSlashes(url.pathname)
    if (!path.endsWith(SEARCH_PATH) || url.searchParams.getAll("q").indexOf("__words__") < 0) return null
    return new URL(url.origin + path.slice(0, -SEARCH_PATH.length))
  } catch (e) { return null }
}

const join = (base: URL, rest: string) => trimSlashes(base.href) + rest
const under = (base: URL, url: URL) => url.origin === base.origin && url.pathname.startsWith(trimSlashes(base.pathname) + "/")

function searchAddress(base: URL, query: string, kind: string) {
  return new URL(join(base, SEARCH_PATH) + "?" + new URLSearchParams({ q: query, type: kind }).toString())
}

const itemAddress = (base: URL, audio: boolean, id: string) =>
  join(base, "/api/v1/" + (audio ? "videos" : "tabs") + "/" + encodeURIComponent(id) + (audio ? "?local=true" : ""))

/** The 11-character id of a video link, or null. */
function videoId(input: string) {
  for (const marker of ["youtu.be/", "?v=", "&v=", "/shorts/", "/embed/", "/live/"]) {
    const at = input.indexOf(marker)
    if (at < 0) continue
    const id = /^[A-Za-z0-9_-]*/.exec(input.slice(at + marker.length))![0]
    if (id.length === 11) return id
  }
  return null
}

/** What to ask for `input`: an address of this provider's API as it is, else `input` as search words or a video link. */
export function target(base: URL, input: string, audio: boolean): URL {
  const kind = audio ? "video" : "tab"
  if (/^https?:\/\//i.test(input)) {
    try {
      const url = new URL(input)
      if (under(base, url)) return url.pathname.endsWith(SEARCH_PATH) ? searchAddress(base, url.searchParams.get("q") || "", kind) : url
    } catch (e) { }
  }
  const id = audio ? videoId(input) : null
  return id ? new URL(itemAddress(base, true, id)) : searchAddress(base, input.trim(), kind)
}

function authorization(provider: Provider) {
  if (!provider.username && !provider.password) return null
  const pair = (provider.username || "") + ":" + (provider.password || "")
  return "Basic " + Data.fromRawString(pair)!.toBase64String()
}

// The login goes only to the provider's own address, also when it redirects
async function get(provider: Provider, base: URL, url: URL, accept: string) {
  const headers: Record<string, string> = { accept }
  const login = url.origin === base.origin ? authorization(provider) : null
  if (login) headers.authorization = login
  try {
    return await fetch(url.href, {
      headers, timeout: TIMEOUT, allowInsecureRequest: true,
      handleRedirect: async (next) => {
        if (new URL(next.url).origin !== base.origin)
          for (const name of Object.keys(next.headers)) if (name.toLowerCase() === "authorization") delete next.headers[name]
        return next
      },
    })
  } catch (e) { throw new ProviderError("Lost contact with the service.", true) }
}

type Answer = Awaited<ReturnType<typeof fetch>>

async function read(response: Answer, max: number): Promise<Data> {
  const tooLarge = () => new ProviderError("That file is too large.")
  if ((number(response.headers.get("content-length")) || 0) > max) throw tooLarge()
  let data: Data
  try { data = await response.data() } catch (e) { throw new ProviderError("The download stopped before the end.") }
  if (data.size > max) throw tooLarge()
  return data
}

const parse = (data: Data): any => { try { return JSON.parse(data.toRawString() || "") } catch (e) { return undefined } }

/** A JSON answer. An error status gives the server's own message. */
async function jsonOf(response: Answer) {
  if (response.status === 401 || response.status === 403) throw new ProviderError("The service refused the user name or password.", true)
  const body = parse(await read(response, MAX_JSON))
  if (response.status >= 200 && response.status < 300 && body !== undefined) return body
  throw new ProviderError(text(body, "error") || "The service answered " + response.status + ".")
}

/** A video's title without "(Official Video)" and the like. */
function withoutExtras(title: string) {
  const words = ["official", "video", "audio", "lyric", "lyrics", "visualizer", "visualiser", "remaster", "remastered", "hd", "4k"]
  let out = "", rest = title
  for (;;) {
    const open = rest.search(/[([]/)
    if (open < 0) break
    const after = rest.slice(open).search(/[)\]]/)
    if (after < 0) break
    const close = open + after
    const extra = rest.slice(open + 1, close).toLowerCase().split(/[^\p{L}\p{N}]+/u).some(w => words.includes(w))
    out += extra ? rest.slice(0, open).replace(/\s+$/, "") : rest.slice(0, close + 1)
    rest = rest.slice(close + 1)
  }
  return (out + rest).trim()
}

/** A video's song and artist, as far as its title and channel name say. */
export function videoNames(rawTitle: string, author: string): [string, string] {
  const title = withoutExtras(rawTitle)
  let channel = author.trim()
  for (const suffix of ["- topic", "vevo", " official"]) {
    if (channel.toLowerCase().endsWith(suffix)) {
      channel = channel.slice(0, -suffix.length).replace(/\s+$/, "")
      break
    }
  }
  // "Artist - Song" or the reverse: split only where the channel says which side is the artist
  const split = [" - ", " – ", " — "].filter(d => title.includes(d))
    .map(d => [title.slice(0, title.indexOf(d)), title.slice(title.indexOf(d) + d.length)])
    .sort((a, b) => a[0].length - b[0].length)[0]
  const is = (side: string) => side.trim().toLowerCase() === channel.toLowerCase()
  const label = split && is(split[0]) ? split[1].trim() : split && is(split[1]) ? split[0].trim() : title
  return [label, channel]
}

function matchesOf(body: any, base: URL, audio: boolean) {
  const key = audio ? "videoId" : "tabId"
  const matches: any[] = []
  for (const m of Array.isArray(body) ? body : []) {
    if (matches.length >= MAX_MATCHES) break
    if (audio ? text(m, "type") === "tab" || m?.liveNow === true : text(m, "type") !== "tab") continue
    const id = m?.[key], title = m?.title
    if (typeof id !== "string" || typeof title !== "string") continue
    const [label, detail] = audio ? videoNames(title, text(m, "author")) : [title, text(m, "author")]
    const match: any = { label, detail, value: id, address: itemAddress(base, audio, id) }
    const seconds = audio ? number(m.lengthSeconds) : null, views = number(m.viewCount)
    if (seconds) match.seconds = seconds
    if (views !== null) match.views = views
    matches.push(match)
  }
  return matches
}

/** The audio stream to take: AAC in MP4, the video's own language, not level-compressed, the best bitrate. */
export function pickStream(formats: any) {
  let best: any, bestKey: number[] = []
  for (const f of Array.isArray(formats) ? formats : []) {
    const kind = text(f, "type").toLowerCase()
    if (!text(f, "url") || !(kind.startsWith("audio/mp4") || kind.startsWith("audio/m4a")) || !kind.includes("mp4a.40.2")) continue
    const tags = text(f, "url").toLowerCase().split("%3d").join("=").split("xtags=")[1]
    const compressed = tags !== undefined && tags.split("&")[0].includes("drc")
    const dubbed = f.audioTrack !== undefined && f.audioTrack?.audioIsDefault !== true
    const rank = [compressed ? 0 : 1, dubbed ? 0 : 1, number(f.bitrate) || 0]
    let order = 0
    for (let i = 0; i < 3 && order === 0 && best; i++) order = rank[i] - bestKey[i]
    if (!best || order >= 0) { best = f; bestKey = rank }
  }
  return best
}

/** The tab file to take: the server lists them best first, so the first of a kind the app opens. */
export const pickTab = (formats: any) => (Array.isArray(formats) ? formats : [])
  .find(f => text(f, "url") && TAB_EXTENSIONS.includes(text(f, "container").toLowerCase()))

function cleanName(artist: string, title: string) {
  const safe = [artist, title].filter(Boolean).join(" - ").replace(/[\u0000-\u001f\u007f-\u009f\\/:*?"<>|]/g, " ")
  return Array.from(safe.trim()).slice(0, 150).join("")
}

/** One search of each kind, to see whether an address is a provider before it is saved. */
export async function probe(provider: Provider) {
  const only = (access: string) => ({ access, tabs: true, audio: true })
  const base = apiBase(provider.urlTemplate)
  if (!base) return only("none")
  let listed = false, down = 0
  const has = [true, true]
  const searches = [["tab", "Carulli Duo No 2 In G Major"], ["video", "music"]]
  for (let i = 0; i < searches.length; i++) {
    const [kind, query] = searches[i]
    let response: Answer
    try { response = await get(provider, base, searchAddress(base, query, kind), "application/json") } catch (e) { return only("unreachable") }
    const status = response.status
    if (status === 401) return only("login")
    if (status === 400 || status === 404) has[i] = false
    else if (status === 502 || status === 503 || status === 504) down++
    else if (status >= 200 && status < 300) {
      let list: any
      try { list = await jsonOf(response) } catch (e) { }
      if (Array.isArray(list)) {
        listed = true
        // a plain Invidious server answers a tab search with videos
        if (kind === "tab" && list.length) has[i] = list.some(m => text(m, "type") === "tab")
      } else has[i] = false
    } else has[i] = false
  }
  return { access: listed ? "ok" : down ? "unreachable" : "none", tabs: has[0], audio: has[1] }
}

/**
 * One step: the matches of a search, a finished file (in `data`), or "not ready yet" (ask `address` again after
 * `retryAfter` seconds). `input` is search words, a video link, or an address this returned.
 */
export async function step(provider: Provider, input: string, audio: boolean, wait = (ms: number) => new Promise<void>(r => setTimeout(r, ms))): Promise<any> {
  const base = apiBase(provider.urlTemplate)
  if (!base) throw new ProviderError("That is not an API provider.")
  const url = target(base, input, audio)
  const searching = url.pathname.endsWith(SEARCH_PATH)
  const response = await get(provider, base, url, "application/json")
  if (response.status === 404) return { status: "missing" }
  if (searching) {
    const query = url.searchParams.get("q") || ""
    const matches = matchesOf(await jsonOf(response), base, audio)
    return matches.length ? { status: "matches", query, matches } : { status: "missing" }
  }
  if (response.status === 202) {
    const after = number(response.headers.get("retry-after"))
    let address = url.href
    const location = response.headers.get("location")
    if (location) {
      try { const next = new URL(location, url.href); if (under(base, next)) address = next.href } catch (e) { }
    }
    let body: any
    try { body = parse(await read(response, MAX_JSON)) } catch (e) { }
    const progress = typeof body?.progress === "number" ? Math.max(0, Math.min(1, body.progress)) : null
    return { status: "pending", progress, label: text(body, "label"), retryAfter: Math.max(1, Math.min(MAX_WAIT, after ?? DEFAULT_WAIT)), address }
  }

  const found = await jsonOf(response)
  const format = audio ? pickStream(found?.adaptiveFormats) : pickTab(found?.formats)
  if (!format) throw new ProviderError(audio ? "The service has no audio this app can play for that video." : "The service has no tab file this app can open.")
  const length = number(format.clen)
  if (length !== null && length > MAX_FILE) throw new ProviderError("That file is too large.")
  const file = new URL(text(format, "url"), url.href)
  let answer: Answer
  for (let attempt = 1; ; attempt++) {
    answer = await get(provider, base, file, "*/*")
    if (answer.status >= 200 && answer.status < 300) break
    if (attempt >= TRIES) throw new ProviderError("The service refused the file (" + answer.status + ").")
    await wait(2000 * attempt)
  }
  const mime = audio ? "audio/mp4" : answer.headers.get("content-type") || ""
  const data = await read(answer, MAX_FILE)
  if (length !== null && length !== data.size) throw new ProviderError("The download stopped before the end.")
  const [title, artist] = audio ? videoNames(text(found, "title"), text(found, "author")) : [text(found, "title"), text(found, "author")]
  const extension = audio ? "m4a" : text(format, "container").toLowerCase()
  // the item's own address: the one asked may carry what a server added to Location
  const source = url.href.split("?")[0].split("#")[0] + (audio ? "?local=true" : "")
  return { status: "file", filename: (cleanName(artist, title) || (audio ? "audio" : "tab")) + "." + extension, mime, sourceUrl: source, data }
}

const staging = () => FileManager.temporaryDirectory.replace(/\/+$/, "") + "/majestictab-provider"

export async function handleProvider(cmd: string, args: any): Promise<any> {
  switch (cmd) {
    case "provider_probe": return probe(args.provider)
    case "provider_step": {
      const said = await step(args.provider, args.input, !!args.audio)
      if (said.status !== "file") return said
      // staged where the page reads it; it then asks for it to be removed
      FileManager.createDirectorySync(staging(), true)
      const path = staging() + "/" + Date.now()
      await FileManager.writeAsData(path, said.data)
      const { data, ...rest } = said
      return { ...rest, path }
    }
    case "provider_discard": {
      const path = String(args.path)
      if (path.slice(0, path.lastIndexOf("/")) === staging() && FileManager.existsSync(path)) FileManager.removeSync(path)
      return null
    }
    default: throw new ProviderError("Not available in Scripting: " + cmd)
  }
}
