// Stem separation: the script's side of the app's stem_split_* commands (src-tauri/src/stem_split.rs). The model runs
// in Scripting's own Python (split.py) on tinygrad 0.11.0 (MIT, github.com/tinygrad/tinygrad; bundled in tinygrad.zip
// with its license and small changes for iOS), on the phone's graphics processor.

import { Script, fetch } from "scripting"

// build/tauri/src-tauri/separator/src/model.rs
const MODEL = {
  url: "https://github.com/cgarst/MajesticTab/releases/download/model-htdemucs-6s-split-1/htdemucs_6s_split_1.onnx",
  file: "htdemucs_6s_split_1.onnx",
  size: 75078985,
  sha256: "f4a0034d5f186ebdb80b2eded9913f948119bf985aa94e02763e8c240d89e8a1",
}
const STEMS = ["drums", "bass", "other", "vocals", "guitar", "piano"]
const FRAME = 8   // bytes of one stereo sample frame

const work = () => FileManager.temporaryDirectory + "/majestictab-split"
const models = () => FileManager.documentsDirectory + "/MajesticTab Models"
const model = () => models() + "/" + MODEL.file
const installed = () => FileManager.existsSync(model()) && FileManager.statSync(model()).size === MODEL.size
// A model file the person chose, used in place of the app's own (separator/src/model.rs)
const custom = () => models() + "/custom.onnx"
const customName = () => models() + "/custom.name"
const importing = () => models() + "/import.part"
const MOST_MODEL = 512 * 1024 * 1024
const hasCustom = () => FileManager.existsSync(custom())
const forget = (...paths: string[]) => { for (const p of paths) if (FileManager.existsSync(p)) FileManager.removeSync(p) }
const hashOf = (path: string) => Crypto.sha256(FileManager.readAsDataSync(path)).toHexString().toLowerCase()

let running = false
let cancelled = false

export function cancelSplit() {
  cancelled = true
  if (running) FileManager.writeAsStringSync(work() + "/cancel", "")
}

type Say = (phase: string, percent: number) => void

// the copy of tinygrad is unpacked outside the scripts folder, once
async function packages() {
  const dir = FileManager.temporaryDirectory + "/majestictab-python-0.11.0"
  if (!FileManager.existsSync(dir + "/.unpacked")) {
    if (FileManager.existsSync(dir)) FileManager.removeSync(dir)
    await FileManager.unzip(Script.directory + "/tinygrad.zip", dir)
    FileManager.writeAsStringSync(dir + "/.unpacked", "")
  }
  return dir
}

// Keeps what was sent as the model when it is an htdemucs_6s network with the inputs and outputs the split uses
async function keepImport(name: string) {
  const part = importing()
  const state = models() + "/check.json"
  try {
    forget(state)
    await Python.runFile(Script.directory + "/split.py", { queryParameters: { packages: await packages(), check: part, status: state } })
    const end = FileManager.existsSync(state) ? JSON.parse(FileManager.readAsStringSync(state)) : {}
    if (!end.ok) {
      console.log("split: the model file was refused: " + (end.error || "no answer"))
      throw new Error("This isn't a compatible htdemucs_6s file.")
    }
    // a copy of the app's own model is kept as the downloaded one would be
    const own = FileManager.statSync(part).size === MODEL.size && hashOf(part) === MODEL.sha256
    forget(custom(), customName())
    if (own) forget(model())
    else FileManager.writeAsStringSync(customName(), name)
    FileManager.renameSync(part, own ? model() : custom())
  } finally {
    forget(part, state)
  }
}

async function download(say: Say) {
  FileManager.createDirectorySync(models(), true)
  const part = model() + ".part"
  if (FileManager.existsSync(part)) FileManager.removeSync(part)
  const response = await fetch(MODEL.url)
  if (!response.ok) throw new Error("The model could not be downloaded (" + response.status + ")")
  const reader = response.dataStream.getReader()
  let got = 0, told = -1
  FileManager.writeAsDataSync(part, Data.fromUint8Array(new Uint8Array(0))!)
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    if (cancelled) throw new Error("cancelled")
    await FileManager.appendData(part, value!)
    got += value!.size
    const percent = Math.min(100, Math.floor(100 * got / MODEL.size))
    if (percent !== told) say("model", told = percent)
  }
  const data = FileManager.readAsDataSync(part)
  if (data.size !== MODEL.size || Crypto.sha256(data).toHexString().toLowerCase() !== MODEL.sha256) {
    FileManager.removeSync(part)
    throw new Error("The model did not download correctly. Try again.")
  }
  if (FileManager.existsSync(model())) FileManager.removeSync(model())
  FileManager.renameSync(part, model())
}

async function separate(say: Say) {
  if (!hasCustom() && !installed()) await download(say)
  const unpacked = await packages()
  const dir = work()
  const state = dir + "/status.json"
  if (cancelled) throw new Error("cancelled")

  let last = "", done = false
  function watch() {
    if (done) return
    try {
      const text = FileManager.readAsStringSync(state)
      if (text !== last) {
        last = text
        const now = JSON.parse(text)
        if (!now.done) say(now.phase, now.percent)
      }
    } catch (e) { }   // not written yet
    setTimeout(watch, 700)
  }
  watch()
  const result = await Python.runFile(Script.directory + "/split.py", {
    queryParameters: { packages: unpacked, model: hasCustom() ? custom() : model(), mix: dir + "/mix.f32", out: dir, status: state, cancel: dir + "/cancel" },
  })
  done = true
  const end = FileManager.existsSync(state) ? JSON.parse(FileManager.readAsStringSync(state)) : {}
  if (end.error) throw new Error(end.error)
  if (!end.outcome) throw new Error("The split stopped (" + result.exitCode + "): " + result.output.slice(-500))
  FileManager.removeSync(dir + "/mix.f32")
  return end.outcome
}

export async function handleSplit(cmd: string, args: any, say: Say): Promise<any> {
  switch (cmd) {
    case "stem_split_status": return {
      modelInstalled: hasCustom() || installed(), modelBytes: MODEL.size, bundled: false, running,
      customModel: hasCustom() ? (FileManager.existsSync(customName()) ? FileManager.readAsStringSync(customName()) : "custom.onnx") : null,
      lowMemory: Device.availableMemory < 2.5e9, totalMemory: Device.physicalMemory, graphics: "phone", background: false,
    }
    case "stem_split_begin":
      if (running) throw new Error("Another song is being split")
      cancelled = false
      if (FileManager.existsSync(work())) FileManager.removeSync(work())
      FileManager.createDirectorySync(work(), true)
      FileManager.writeAsDataSync(work() + "/mix.f32", Data.fromUint8Array(new Uint8Array(0))!)
      return null
    case "stem_split_append":
      if (cancelled) throw new Error("cancelled")
      await FileManager.appendData(work() + "/mix.f32", Data.fromBase64String(args.data)!)
      return null
    case "stem_split_run": {
      if (running) throw new Error("Another song is being split")
      running = true
      const awake = Device.isWakeLockEnabled
      Device.setWakeLockEnabled(true)
      try {
        return await separate(say)
      } finally {
        running = false
        Device.setWakeLockEnabled(await awake)
      }
    }
    case "stem_split_read": {
      if (!STEMS.includes(args.name)) throw new Error("There is no such stem")
      const file = FileEntity.openForReading(work() + "/" + args.name + ".f32")
      try {
        const size = FileManager.statSync(work() + "/" + args.name + ".f32").size
        const want = Math.max(0, Math.min(args.count * FRAME, size - args.from * FRAME))
        if (!want) return ""
        if (!file.seek(args.from * FRAME)) throw new Error("could not read the stem")
        return file.read(want).toBase64String()
      } finally { file.close() }
    }
    case "stem_split_cancel": cancelSplit(); return null
    case "stem_split_end":
      if (!running && FileManager.existsSync(work())) FileManager.removeSync(work())
      return null
    case "stem_split_note": console.log("split: " + args.note); return null
    case "stem_split_remove_model":
      if (running) throw new Error("A song is being split")
      forget(model())
      return null
    case "stem_split_default_model":
      if (running) throw new Error("A song is being split")
      forget(custom(), customName())
      return null
    case "stem_split_model_begin":
      if (running) throw new Error("A song is being split")
      FileManager.createDirectorySync(models(), true)
      FileManager.writeAsDataSync(importing(), Data.fromUint8Array(new Uint8Array(0))!)
      return null
    case "stem_split_model_append": {
      const piece = Data.fromBase64String(args.data)!
      if (FileManager.statSync(importing()).size + piece.size > MOST_MODEL) throw new Error("The file is too large")
      await FileManager.appendData(importing(), piece)
      return null
    }
    case "stem_split_model_finish": await keepImport(String(args.name)); return null
    default: throw new Error("Not available in Scripting: " + cmd)
  }
}
