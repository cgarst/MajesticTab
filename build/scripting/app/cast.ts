// Casting: the script's side of the app's cast_* and airplay_* commands. cast.py does the work (the stream, the device
// search, the link to the TV) in Scripting's Python; it is started at the first command and reached on 127.0.0.1.

import { Script, fetch } from "scripting"

type Say = (name: string, payload: unknown) => void

let running: Promise<string> | null = null   // the address commands go to

const readyFile = () => FileManager.temporaryDirectory + "/majestictab-cast-port"
const wait = (ms: number) => new Promise<void>(done => setTimeout(() => done(), ms))

async function send(url: string, body?: any): Promise<any> {
  const response = await fetch(url, { method: body === undefined ? "GET" : "POST", body, allowInsecureRequest: true } as any)
  if (!response.ok) throw new Error("Casting stopped answering")
  return response.json()
}

async function start(say: Say): Promise<string> {
  const token = Data.fromUint8Array(crypto.getRandomValues(new Uint8Array(16)))!.toHexString()
  if (FileManager.existsSync(readyFile())) FileManager.removeSync(readyFile())
  let ended: string | null = null
  Python.runFile(Script.directory + "/cast.py", { queryParameters: { token, ready: readyFile() } })
    .then(result => { ended = result.output.slice(-300) || "code " + result.exitCode })
    .catch(e => { ended = String(e) })
  for (let waited = 0; !FileManager.existsSync(readyFile()); waited += 100) {
    if (ended !== null) throw new Error("Casting could not start: " + ended)
    // one Python program at a time: a stem split holds it up
    if (waited > 15000) throw new Error("Casting could not start. Wait for a stem split to finish.")
    await wait(100)
  }
  const at = "http://127.0.0.1:" + FileManager.readAsStringSync(readyFile()).trim() + "/" + token
  // what the stream and the TV report, passed on to the page until the program ends
  const listen = async () => {
    let failed = 0
    while (failed < 5) {
      try {
        for (const event of await send(at + "/events")) say(event.name, event.payload)
        failed = 0
      } catch (e) {
        if (ended !== null) break
        failed++
        await wait(500)
      }
    }
    running = null
  }
  listen()
  return at
}

async function call(say: Say, name: string, body: any): Promise<any> {
  if (!running) running = start(say).catch(e => { running = null; throw e })
  const at = await running
  const answer = await send(at + "/" + name, body)
  if (answer.error) throw new Error(answer.error)
  return answer.value
}

export async function closeCast() {
  if (!running) return
  const at = running
  running = null
  try { await send((await at) + "/quit", "{}") } catch (e) { }
}

export async function handleCast(cmd: string, args: any, say: Say): Promise<any> {
  switch (cmd) {
    case "cast_discover": return call(say, "discover", "{}")
    case "cast_segment_put": return call(say, "put", Data.fromBase64String(args.data)!)
    case "cast_start": return call(say, "start", JSON.stringify(args))
    case "cast_reload": return call(say, "reload", JSON.stringify(args))
    case "cast_control": return call(say, "control", JSON.stringify(args))
    case "cast_stop": return running ? call(say, "stop", "{}") : null
    case "airplay_serve": return call(say, "airplay_serve", JSON.stringify(args))
    case "airplay_reload": return call(say, "airplay_reload", JSON.stringify(args))
    default: throw new Error("Not available in Scripting: " + cmd)
  }
}
