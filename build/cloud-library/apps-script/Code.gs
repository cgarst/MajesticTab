// MajesticTab cloud library server: the MajesticTab Library Protocol, version 1, over a folder in Google Drive.
// Setup and deployment: ../README.md. The client is build/tauri/src-tauri/library-server.

const LIBRARY_FOLDER_ID = ''   // the last part of your library folder's address in Drive

// Who may change the library:
//   'off'          the key is needed, and it can change everything
//   'without_key'  anyone with the address can read; changes need the key
//   'always'       the key is needed, and nothing can be changed
const READ_ONLY = 'off'

const PROTOCOL = 1
const LIMITS = { parallelReads: 8, readBytes: 8 * 1048576, writeBytes: 8 * 1048576, partBytes: 8 * 1048576, batchFiles: 100, pageFiles: 20000 }
const COPY_IN_PLACE = 25 * 1048576   // a replaced file up to this size keeps its Drive ID; a larger one is swapped for the new file
const FOLDER = 'application/vnd.google-apps.folder'
const FIELDS = 'id,name,mimeType,size,sha256Checksum,md5Checksum,parents,createdTime,modifiedTime'
const API = 'https://www.googleapis.com/'
const GROUP = 18   // folders in one query: Apps Script refuses an address much over 2,000 characters
const READS = ['hello', 'list', 'stat', 'read', 'details']   // every other operation changes the library

/** Run once from the editor: makes the key, checks the folder and logs the key. */
function setup() {
  const props = PropertiesService.getScriptProperties()
  if (!props.getProperty('key')) props.setProperty('key', newKey())
  if (!LIBRARY_FOLDER_ID) throw new Error('Put your library folder\'s ID in LIBRARY_FOLDER_ID first')
  DriveApp.getFolderById(LIBRARY_FOLDER_ID).getName()   // fails here if the ID is wrong
  UrlFetchApp.getRequest(API + 'drive/v3/about')        // asks for the web request permission now
  workFolder()
  console.log('Key: ' + props.getProperty('key'))
}

/** Run from the editor to replace the key, which disconnects every device. */
function replaceKey() {
  const key = newKey()
  PropertiesService.getScriptProperties().setProperty('key', key)
  console.log('Key: ' + key)
}

const newKey = () => (Utilities.getUuid() + Utilities.getUuid()).replace(/-/g, '')

// ---- requests -----------------------------------------------------------------------------------------------------------

function doPost(e) {
  let out, gzip = false
  try {
    const req = JSON.parse(e.postData.contents)
    const may = access(req.key)
    if (!may) out = errorReply('unauthorized', 'Wrong or missing key')
    else if (req.v !== PROTOCOL) out = errorReply('unsupported', 'This server speaks version ' + PROTOCOL)
    else if (!OPS[req.op]) out = errorReply('unsupported', 'Unknown operation: ' + req.op)
    else if (may !== 'write' && READS.indexOf(req.op) < 0) out = errorReply('read_only', 'This library is read-only')
    else {
      gzip = req.gzip === true
      out = Object.assign({ ok: true }, OPS[req.op](req, may === 'write'))
    }
  } catch (err) {
    if (err.code) out = errorReply(err.code, err.message, err.extra)
    else if (e && e.postData && !isJson(e.postData.contents)) out = errorReply('bad_request', 'The body is not JSON')
    else out = errorReply('server', String(err && err.message || err))
  }
  let body = JSON.stringify(out)
  if (gzip && body.length > 2000) body = JSON.stringify({ ok: true, gz: Utilities.base64Encode(gzipText(body).getBytes()) })
  return ContentService.createTextOutput(body).setMimeType(ContentService.MimeType.JSON)
}

function isJson(text) { try { JSON.parse(text); return true } catch (e) { return false } }
function sameKey(given) {
  const key = PropertiesService.getScriptProperties().getProperty('key')
  if (!key || typeof given !== 'string') return false
  let diff = given.length ^ key.length
  for (let i = 0; i < key.length; i++) diff |= key.charCodeAt(i) ^ given.charCodeAt(i % (given.length || 1))
  return diff === 0
}

// What the request's key allows: 'write', 'read' or null (nothing)
function access(given) {
  if (['off', 'without_key', 'always'].indexOf(READ_ONLY) < 0) fail('server', "READ_ONLY in the script must be 'off', 'without_key' or 'always'")
  if (sameKey(given)) return READ_ONLY === 'always' ? 'read' : 'write'
  // a wrong key is refused, so that a mistyped one does not pass for none
  return READ_ONLY === 'without_key' && (given === undefined || given === '') ? 'read' : null
}

const errorReply = (code, message, extra) => ({ ok: false, error: Object.assign({ code, message }, extra || {}) })
function fail(code, message, extra) {
  const err = new Error(message)
  err.code = code
  err.extra = extra
  throw err
}
const conflict = (message, current) => fail('conflict', message, { current: current === undefined ? null : current })

const OPS = {
  hello: (req, write) => ({
    protocol: PROTOCOL, server: 'mt-appsscript/1', label: 'Google Drive',
    capabilities: { write, conditionalWrite: false, changes: false, move: true, copy: true, directDownload: false, directUpload: true, details: true, sha256Versions: true },
    limits: LIMITS,
  }),
  list: req => list(req.prefix || '', req.cursor || null),
  stat: req => {
    const found = find(checkPath(req.path))
    return { file: found ? entry(req.path, found) : null }
  },
  read: req => read(req.items),
  write: req => locked(() => write(checkPath(req.path), Utilities.base64Decode(req.data), req.ifVersion)),
  uploadBegin: req => uploadBegin(checkPath(req.path), req.size),
  uploadPart: req => uploadPart(req.uploadId, req.offset, Utilities.base64Decode(req.data)),
  uploadCommit: req => locked(() => uploadCommit(req.uploadId, req.ifVersion)),
  uploadAbort: req => uploadAbort(req.uploadId),
  delete: req => locked(() => remove(checkPath(req.path), req.ifVersion)),
  move: req => locked(() => move(checkPath(req.from), checkPath(req.to), req.ifVersion)),
  copy: req => locked(() => copy(checkPath(req.from), checkPath(req.to), req.ifVersion)),
  details: () => details(),
}

function locked(run) {
  const lock = LockService.getScriptLock()
  if (!lock.tryLock(30000)) fail('rate_limited', 'The library is busy', { retryAfter: 5 })
  try { return run() } finally { lock.releaseLock() }
}

// ---- paths and names ----------------------------------------------------------------------------------------------------

// the same rules as checkStorePath in src/storage/contract.js
const goodName = name => name && name !== '.' && name !== '..' && name.length <= 200 && !/[\\\/\u0000-\u001f\u007f:*?"<>|]/.test(name) && !/[ .]$/.test(name)
function checkPath(path) {
  if (typeof path !== 'string' || !path || path.length > 900 || !path.split('/').every(goodName)) fail('bad_path', 'Unsafe path: ' + path)
  if (path.split('/').some(s => s.charAt(0) === '.')) fail('bad_path', 'Hidden files are not part of the library: ' + path)
  return path
}
const fold = name => name.normalize('NFC').toLowerCase()
const join = (dir, name) => dir ? dir + '/' + name : name
const byAge = (a, b) => (a.created < b.created ? -1 : a.created > b.created ? 1 : a.id < b.id ? -1 : 1)

// Files with one name in one folder: the oldest keeps it, the others are listed as "name (2).ext"
function aliased(files) {
  const taken = {}
  for (const f of files) taken['=' + f.name] = true
  const seen = {}, out = []
  for (const f of files.slice().sort(byAge)) {
    let name = f.name
    if (seen['=' + name]) {
      const dot = f.name.lastIndexOf('.')
      const stem = dot > 0 ? f.name.slice(0, dot) : f.name, ext = dot > 0 ? f.name.slice(dot) : ''
      let n = 2
      while (taken['=' + (name = `${stem} (${n})${ext}`)]) n++
      taken['=' + name] = true
    }
    seen['=' + name] = true
    out.push([name, f])
  }
  return out
}

// ---- Drive ----------------------------------------------------------------------------------------------------------------

const auth = () => ({ Authorization: 'Bearer ' + ScriptApp.getOAuthToken() })
const throttled = code => code === 429 || code === 403

// Runs the requests side by side, ten at a time, trying a refused or failed one again
function fetchAll(requests) {
  const replies = []
  let todo = requests.map((r, i) => [i, r]), tries = 0
  while (todo.length) {
    const now = todo.slice(0, 10)
    const got = UrlFetchApp.fetchAll(now.map(([, r]) => Object.assign({ muteHttpExceptions: true }, r, { headers: Object.assign(auth(), r.headers || {}) })))
    const again = []
    got.forEach((reply, k) => {
      const code = reply.getResponseCode()
      if (throttled(code) || code >= 500) again.push(now[k])
      else replies[now[k][0]] = reply
    })
    if (again.length) {
      if (++tries > 4) fail('rate_limited', 'Google Drive is refusing requests', { retryAfter: 30 })
      Utilities.sleep(1000 * tries)
    }
    todo = again.concat(todo.slice(10))
  }
  return replies
}

// Every child of the given folders: [{ id, name, parent, folder, size, version, created, modified }]
function childrenOf(ids) {
  const out = []
  let queries = []
  for (let i = 0; i < ids.length; i += GROUP) {
    const group = ids.slice(i, i + GROUP)
    queries.push({ group, q: '(' + group.map(id => `'${id}' in parents`).join(' or ') + ') and trashed = false' })
  }
  while (queries.length) {
    const replies = fetchAll(queries.map(query => ({
      url: API + 'drive/v3/files?pageSize=1000&q=' + encodeURIComponent(query.q) + '&fields=' + encodeURIComponent(`nextPageToken,files(${FIELDS})`) +
        (query.pageToken ? '&pageToken=' + encodeURIComponent(query.pageToken) : ''),
    })))
    const more = []
    replies.forEach((reply, i) => {
      if (reply.getResponseCode() !== 200) fail('server', 'Drive answered ' + reply.getResponseCode())
      const page = JSON.parse(reply.getContentText())
      for (const f of page.files || []) {
        const record = recordOf(f, (f.parents || []).find(p => queries[i].group.indexOf(p) >= 0))
        if (record) out.push(record)
      }
      if (page.nextPageToken) more.push(Object.assign({}, queries[i], { pageToken: page.nextPageToken }))
    })
    queries = more
  }
  return out
}

// A file's version is the SHA-256 Drive keeps of it, which the app also knows it by, so it need not download a file to work
// that out. MD5 stands in only for a file Drive has no SHA-256 of; the app does not take that for a fingerprint.
const versionOf = f => f.sha256Checksum || f.md5Checksum

// What of a Drive file is part of the library. Hidden files, unusable names, shortcuts and Google documents are not.
function recordOf(f, parent) {
  if (parent === undefined || !goodName(f.name) || f.name.charAt(0) === '.') return null
  const folder = f.mimeType === FOLDER
  if (!folder && (f.size === undefined || versionOf(f) === undefined)) return null
  return { id: f.id, name: f.name, parent, folder, size: Number(f.size || 0), version: versionOf(f), created: f.createdTime, modified: f.modifiedTime }
}

// One level of a path: folders of one name are one folder, files of one name are numbered
function level(ids) {
  const children = childrenOf(ids)
  const folders = {}
  for (const c of children.filter(c => c.folder).sort(byAge)) (folders['=' + c.name] = folders['=' + c.name] || []).push(c.id)
  const files = {}
  for (const [name, f] of aliased(children.filter(c => !c.folder))) files['=' + name] = f
  return { folders, files, names: Object.keys(folders).concat(Object.keys(files)).map(k => k.slice(1)) }
}

const cacheKey = dir => 'dir:' + Utilities.base64Encode(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, dir, Utilities.Charset.UTF_8))

// The Drive folder IDs behind a folder path ('' is the library), or null. `cached` may trust a lookup a few minutes old.
function folderIds(dir, cached) {
  if (!dir) return [LIBRARY_FOLDER_ID]
  const cache = CacheService.getScriptCache()
  if (cached) {
    const hit = cache.get(cacheKey(dir))
    if (hit) return JSON.parse(hit)
  }
  const cut = dir.lastIndexOf('/')
  const above = folderIds(dir.slice(0, Math.max(cut, 0)), cached)
  const ids = above && level(above).folders['=' + dir.slice(cut + 1)]
  if (ids) cache.put(cacheKey(dir), JSON.stringify(ids), 300)
  return ids || null
}

const split = path => { const cut = path.lastIndexOf('/'); return [path.slice(0, Math.max(cut, 0)), path.slice(cut + 1)] }

// Tabs, packs and audio are replaced and rarely edited, so a folder's files are kept a short while for reading them. Text files
// are edited in place, where an old size would cut one short: they are always looked up.
const KEPT = /\.(gp|gp3|gp4|gp5|gpx|pdf|mpak|m4a|mp4|mp3|aac|wav|flac|ogg|opus)$/i
const KEPT_SECONDS = 60
const filesKey = dir => 'files:' + cacheKey(dir)

/** The file at a path, for reading, or null. `seen` holds the folders already looked at in this request. */
function find(path, seen) {
  seen = seen || {}
  const [dir, name] = split(path)
  const cache = CacheService.getScriptCache()
  if (KEPT.test(name)) {
    const hit = cache.get(filesKey(dir))
    const file = hit && JSON.parse(hit)['=' + name]
    if (file) return file
  }
  if (!(dir in seen)) {
    const ids = folderIds(dir, true)
    seen[dir] = ids ? level(ids).files : null
    if (seen[dir]) try { cache.put(filesKey(dir), JSON.stringify(seen[dir]), KEPT_SECONDS) } catch (e) { /* too many to keep */ }
  }
  return (seen[dir] && seen[dir]['=' + name]) || lookup(path, false)
}

// Call after changing what is at a path
const changed = (...paths) => paths.forEach(path => CacheService.getScriptCache().remove(filesKey(split(path)[0])))

/** The file at a path, or null. A change takes `cached` false. */
function lookup(path, cached) {
  const [dir, name] = split(path)
  const find = trust => {
    const ids = folderIds(dir, trust)
    return ids ? level(ids).files['=' + name] || null : null
  }
  return find(cached) || (cached ? find(false) : null)
}

const entry = (path, f) => ({ path, size: f.size, version: f.version, modifiedTime: f.modified })

// ---- listing --------------------------------------------------------------------------------------------------------------

// Everything under the given folders: folders { id: [name, parent, created] }, files { id: record }
function crawl(start, tree) {
  let ids = start
  while (ids.length) {
    const next = []
    for (const c of childrenOf(ids)) {
      if (c.folder) { tree.folders[c.id] = [c.name, c.parent]; next.push(c.id) } else tree.files[c.id] = c
    }
    ids = next
  }
}

// Paths are worked out at the end, so a folder renamed or removed takes its contents with it
function flatten(tree, roots) {
  const paths = {}
  for (const id in roots) paths[id] = roots[id]
  const pathOf = id => {
    if (paths[id] !== undefined) return paths[id]
    const folder = tree.folders[id]
    const above = folder ? pathOf(folder[1]) : null
    return (paths[id] = above === null ? null : join(above, folder[0]))
  }
  const byDir = {}
  for (const id in tree.files) {
    const dir = pathOf(tree.files[id].parent)
    if (dir !== null) (byDir['=' + dir] = byDir['=' + dir] || []).push(tree.files[id])
  }
  const files = []
  for (const key in byDir) {
    for (const [name, f] of aliased(byDir[key])) files.push(Object.assign({ id: f.id }, entry(join(key.slice(1), name), f)))
  }
  return files
}

function list(prefix, cursor) {
  let files
  if (prefix) {
    if (prefix.slice(-1) !== '/') fail('bad_path', 'A prefix ends in "/"')
    const dir = checkPath(prefix.slice(0, -1))
    const ids = folderIds(dir, false)
    if (!ids) return { files: [], cursor: null }
    const tree = { folders: {}, files: {} }, roots = {}
    crawl(ids, tree)
    for (const id of ids) roots[id] = dir
    files = flatten(tree, roots)
  } else files = locked(savedListing)
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  if (cursor) files = files.filter(f => f.path > cursor)
  const page = files.slice(0, LIMITS.pageFiles)
  return {
    files: page.map(f => ({ path: f.path, size: f.size, version: f.version, modifiedTime: f.modifiedTime })),
    cursor: page.length < files.length ? page[page.length - 1].path : null,
  }
}

// The whole library, from a saved copy brought up to date with Drive's list of changes. Call under the lock.
function savedListing() {
  let tree = loadSaved('listing')
  if (tree && (tree.root !== LIBRARY_FOLDER_ID || tree.versions !== 'sha256')) tree = null   // or saved with MD5 versions
  let changed = !tree
  if (!tree) {
    // the token is taken first, so a change made during the crawl is seen next time
    tree = { root: LIBRARY_FOLDER_ID, versions: 'sha256', folders: {}, files: {}, token: Drive.Changes.getStartPageToken().startPageToken }
    crawl([LIBRARY_FOLDER_ID], tree)
  } else {
    let token = tree.token
    const moved = []
    while (token) {
      const page = Drive.Changes.list(token, { pageSize: 1000, includeRemoved: true, fields: `nextPageToken,newStartPageToken,changes(fileId,removed,file(${FIELDS},trashed))` })
      for (const change of page.changes || []) {
        const f = change.file, id = change.fileId
        const known = id in tree.folders || id in tree.files
        const parent = f && (f.parents || []).find(p => p === LIBRARY_FOLDER_ID || p in tree.folders)
        const record = !change.removed && f && !f.trashed ? recordOf(f, parent) : null
        const newFolder = record && record.folder && !(id in tree.folders)
        delete tree.folders[id]
        delete tree.files[id]
        if (record) {
          if (record.folder) tree.folders[id] = [record.name, record.parent]
          else tree.files[id] = record
          if (newFolder) moved.push(id)
        }
        if (record || known) changed = true
      }
      if (page.newStartPageToken) tree.token = page.newStartPageToken
      token = page.nextPageToken
    }
    if (moved.length) crawl(moved, tree)   // a folder moved in brings files that are not listed as changes
  }
  if (changed) store('listing', tree)
  return flatten(tree, { [LIBRARY_FOLDER_ID]: '' })
}

// ---- the server's own folder: saved copies and uploads in progress ------------------------------------------------------

function workFolder() {
  const props = PropertiesService.getScriptProperties()
  let id = props.getProperty('work')
  if (!id) {
    id = DriveApp.createFolder('MajesticTab server cache').getId()
    props.setProperty('work', id)
  }
  return id
}
const gzipText = text => Utilities.gzip(Utilities.newBlob(text, 'text/plain'))
function loadSaved(name) {
  const id = PropertiesService.getScriptProperties().getProperty(name)
  if (!id) return null
  try {
    const blob = DriveApp.getFileById(id).getBlob().setContentType('application/x-gzip')
    return JSON.parse(Utilities.ungzip(blob).getDataAsString('UTF-8'))
  } catch (e) { return null }   // deleted by hand: built again
}
function store(name, value) {
  const props = PropertiesService.getScriptProperties()
  const old = props.getProperty(name)
  const blob = gzipText(JSON.stringify(value)).setName(name + '.json.gz')
  props.setProperty(name, DriveApp.getFolderById(workFolder()).createFile(blob).getId())
  if (old) trash(old)
}
function trash(id) {
  try { Drive.Files.update({ trashed: true }, id) } catch (e) { /* already gone */ }
}

// ---- reading --------------------------------------------------------------------------------------------------------------

const media = (id, start, end) => ({ url: API + 'drive/v3/files/' + id + '?alt=media', headers: end === undefined ? {} : { Range: `bytes=${start}-${end - 1}` } })

function read(items) {
  if (!Array.isArray(items) || !items.length) fail('bad_request', 'Nothing to read')
  const results = [], wanted = []
  const seen = {}
  let room = LIMITS.readBytes
  for (const item of items.slice(0, LIMITS.batchFiles)) {
    if (room <= 0) break   // the client asks for the rest
    const path = checkPath(item.path)
    const file = find(path, seen)
    if (!file) { results.push({ path, error: { code: 'not_found' } }); continue }
    const start = Math.min(Math.max(0, item.offset || 0), file.size)
    const length = Math.min(item.length === undefined ? file.size - start : Math.max(0, item.length), file.size - start, room)
    room -= length
    const result = { path, version: file.version, size: file.size, data: '' }
    results.push(result)
    if (length) wanted.push({ result, request: media(file.id, start, start + length) })
  }
  fetchAll(wanted.map(w => w.request)).forEach((reply, i) => {
    if (reply.getResponseCode() >= 300) fail('server', 'Drive answered ' + reply.getResponseCode())
    wanted[i].result.data = Utilities.base64Encode(reply.getContent())
  })
  return { items: results }
}

// ---- changing -------------------------------------------------------------------------------------------------------------

/**
 * Where a file at `path` is or would go: { file, parent() }. Refuses a path that differs from an existing one only in
 * case or Unicode form, or that needs a folder where a file is. `ignore` is the file being moved.
 */
function target(path, ignore) {
  const parts = path.split('/')
  const name = parts.pop()
  let ids = [LIBRARY_FOLDER_ID], missing = []
  const near = (at, wanted) => at.names.find(n => n !== wanted && fold(n) === fold(wanted) && !(ignore && at.files['=' + n] && at.files['=' + n].id === ignore))
  for (let i = 0; i < parts.length; i++) {
    const at = level(ids)
    if (at.folders['=' + parts[i]]) { ids = at.folders['=' + parts[i]]; continue }
    if (at.files['=' + parts[i]] || near(at, parts[i])) conflict('Something else is in the way of ' + path)
    missing = parts.slice(i)
    break
  }
  let file = null
  if (!missing.length) {
    const at = level(ids)
    if (at.folders['=' + name] || near(at, name)) conflict('Something else is in the way of ' + path)
    file = at.files['=' + name] || null
  }
  // makes the missing folders, only once the change is going ahead
  const parent = () => missing.reduce((id, folder) => Drive.Files.create({ name: folder, mimeType: FOLDER, parents: [id] }, null, { fields: 'id' }).id, ids[0])
  return { name, file, parent }
}

function expect(file, ifVersion, path) {
  if (ifVersion === undefined) return
  const current = file ? file.version : null
  if (ifVersion !== current) conflict(path + ' has changed', current)
}

const blobOf = (bytes, name) => Utilities.newBlob(bytes, /\.json$/i.test(name) ? 'application/json' : 'application/octet-stream', name)

function write(path, bytes, ifVersion) {
  const to = target(path)
  expect(to.file, ifVersion, path)
  const saved = to.file
    ? Drive.Files.update({}, to.file.id, blobOf(bytes, to.name), { fields: 'sha256Checksum,md5Checksum' })
    : Drive.Files.create({ name: to.name, parents: [to.parent()] }, blobOf(bytes, to.name), { fields: 'sha256Checksum,md5Checksum' })
  changed(path)
  return { version: versionOf(saved) }
}

// A folder left empty by a delete or a move goes too: folders exist only while a file is under them
function prune(dir) {
  while (dir) {
    const ids = folderIds(dir, false)
    if (!ids) return
    // every child counts here, hidden ones too: nothing unseen is ever thrown away
    const q = '(' + ids.map(id => `'${id}' in parents`).join(' or ') + ') and trashed = false'
    if ((Drive.Files.list({ q, pageSize: 1, fields: 'files(id)' }).files || []).length) return
    ids.forEach(trash)
    CacheService.getScriptCache().remove(cacheKey(dir))
    dir = split(dir)[0]
  }
}

function remove(path, ifVersion) {
  const file = lookup(path, false)
  expect(file, ifVersion, path)
  if (!file) return { removed: false }
  trash(file.id)
  changed(path)
  prune(split(path)[0])
  return { removed: true }
}

function move(from, to, ifVersion) {
  const file = lookup(from, false)
  if (!file) fail('not_found', 'No such file: ' + from)
  expect(file, ifVersion, from)
  if (from === to) return { version: file.version }
  const at = target(to, file.id)
  if (at.file) conflict(to + ' already exists', at.file.version)
  const parent = at.parent()
  const options = parent === file.parent ? {} : { addParents: parent, removeParents: file.parent }
  Drive.Files.update({ name: at.name }, file.id, null, options)
  changed(from, to)
  prune(split(from)[0])
  return { version: file.version }
}

function copy(from, to, ifVersion) {
  const file = lookup(from, false)
  if (!file) fail('not_found', 'No such file: ' + from)
  const at = target(to)
  expect(at.file, ifVersion, to)
  if (from !== to) {
    Drive.Files.copy({ name: at.name, parents: [at.parent()] }, file.id)
    if (at.file) trash(at.file.id)
    changed(to)
  }
  return { version: file.version, size: file.size }
}

// ---- large uploads --------------------------------------------------------------------------------------------------------

const UPLOAD_SECONDS = 21600   // as long as the cache keeps an upload

function upload(id) {
  const found = typeof id === 'string' && CacheService.getScriptCache().get('up:' + id)
  if (!found) fail('not_found', 'That upload is unknown or has expired')
  return JSON.parse(found)
}
const keepUpload = (id, value) => CacheService.getScriptCache().put('up:' + id, JSON.stringify(value), UPLOAD_SECONDS)
const staged = id => (Drive.Files.list({ q: `'${workFolder()}' in parents and name = '${id}.upload' and trashed = false`, fields: 'files(id,size,sha256Checksum,md5Checksum,parents)' }).files || [])[0]

function uploadBegin(path, size) {
  if (!(size > 0) || size !== Math.floor(size)) fail('bad_request', 'An upload needs its size')
  const work = workFolder()
  // uploads abandoned more than a day ago
  const old = new Date(Date.now() - 86400000).toISOString()
  for (const f of Drive.Files.list({ q: `'${work}' in parents and name contains '.upload' and createdTime < '${old}' and trashed = false`, fields: 'files(id)' }).files || []) trash(f.id)
  const id = newKey()
  const res = UrlFetchApp.fetch(API + 'upload/drive/v3/files?uploadType=resumable&fields=id,size,sha256Checksum,md5Checksum', {
    method: 'post', contentType: 'application/json', muteHttpExceptions: true,
    headers: Object.assign(auth(), { 'X-Upload-Content-Length': String(size) }),
    payload: JSON.stringify({ name: id + '.upload', parents: [work] }),
  })
  const headers = res.getAllHeaders()
  const url = headers.Location || headers.location
  if (!url) fail('server', 'Drive would not start an upload (' + res.getResponseCode() + ')')
  keepUpload(id, { path, size, url })
  return { uploadId: id, partBytes: LIMITS.partBytes, upload: { method: 'PUT', url, headers: {} } }
}

function uploadPart(id, offset, bytes) {
  const up = upload(id)
  const res = UrlFetchApp.fetch(up.url, {
    method: 'put', muteHttpExceptions: true, followRedirects: false, contentType: 'application/octet-stream',
    headers: { 'Content-Range': `bytes ${offset}-${offset + bytes.length - 1}/${up.size}` }, payload: bytes,
  })
  const code = res.getResponseCode()
  if (code !== 308 && code >= 300) fail('server', 'Drive refused a part (' + code + ')')
  return { received: offset + bytes.length }
}

function uploadCommit(id, ifVersion) {
  const up = upload(id)
  if (up.done) return { version: up.done }
  const file = staged(id)
  if (!file || Number(file.size) !== up.size) fail('bad_request', 'The upload is not complete')
  const to = target(up.path)
  expect(to.file, ifVersion, up.path)
  if (to.file && up.size <= COPY_IN_PLACE) {   // the file keeps its ID, so a sync tool sees an edit
    const reply = fetchAll([media(file.id)])[0]
    Drive.Files.update({}, to.file.id, blobOf(reply.getContent(), to.name))
    trash(file.id)
  } else {
    Drive.Files.update({ name: to.name }, file.id, null, { addParents: to.parent(), removeParents: workFolder() })
    if (to.file) trash(to.file.id)
  }
  changed(up.path)
  keepUpload(id, Object.assign(up, { done: versionOf(file) }))
  return { version: versionOf(file) }
}

function uploadAbort(id) {
  upload(id)
  const file = staged(id)
  if (file) trash(file.id)
  CacheService.getScriptCache().remove('up:' + id)
  return {}
}

// ---- details --------------------------------------------------------------------------------------------------------------

// Every JSON file in one reply, from a saved copy that rereads only the ones that changed
function details() {
  const started = Date.now()
  return locked(() => {
    const songs = savedListing().filter(f => /\.json$/i.test(f.path))
    const saved = loadSaved('details') || {}   // id -> [version, text]
    const stale = songs.filter(f => !saved[f.id] || saved[f.id][0] !== f.version)
    let at = 0, changed = false
    while (at < stale.length && Date.now() - started < 240000) {   // what does not fit is read by the next call
      const now = stale.slice(at, at += 100)
      fetchAll(now.map(f => media(f.id))).forEach((reply, i) => {
        if (reply.getResponseCode() === 200) { saved[now[i].id] = [now[i].version, reply.getContentText('UTF-8')]; changed = true }
      })
    }
    const present = {}
    for (const f of songs) present[f.id] = true
    for (const id in saved) if (!present[id]) { delete saved[id]; changed = true }
    if (changed) store('details', saved)
    const ready = songs.filter(f => saved[f.id] && saved[f.id][0] === f.version)
    return { items: ready.map(f => ({ path: f.path, version: f.version, text: saved[f.id][1] })), missing: songs.length - ready.length }
  })
}
