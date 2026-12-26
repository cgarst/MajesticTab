// MajesticTab inside Scripting: the app's own built frontend (app.zip), served to a web view by a small server here,
// with bridge.ts standing in for the native app's side.

import { Navigation, Script } from "scripting"
import { serve } from "./server"
import { Player } from "./nav"
import { installBridge, closeBridge } from "./bridge"

// Which build app.zip is, so an update is unpacked afresh
const BUILD = "dev"   // build-scripting.mjs writes the commit here

async function main() {
  // Unpacked outside the scripts folder, so Scripting does not treat the app's hundreds of files as script sources
  const root = FileManager.temporaryDirectory + "/majestictab-" + BUILD
  const web = new WebViewController()
  let server: { port: number, stop: () => void } | null = null
  const note = (text: string) => console.log(text)

  try {
    // the marker is written last, so a half-unpacked copy is unpacked again
    if (!FileManager.existsSync(root + "/.unpacked")) {
      const zip = Script.directory + "/app.zip"
      if (FileManager.isFileStoredIniCloud(zip) && !FileManager.isiCloudFileDownloaded(zip)) await FileManager.downloadFileFromiCloud(zip)
      if (FileManager.existsSync(root)) FileManager.removeSync(root)
      await FileManager.unzip(zip, root)
      FileManager.writeAsStringSync(root + "/.unpacked", BUILD)
    }

    await installBridge(web, note)
    await web.addEventListener("webContentProcessTerminated", () => note("iOS ended the web page"))

    server = await serve(async path => {
      const file = root + path
      if (!FileManager.existsSync(file) || FileManager.isDirectorySync(file)) return null
      return (await FileManager.readAsData(file)).toUint8Array()
    }, note)
    // a fixed port keeps the page's origin, and so what it stores, from one run to the next
    await web.loadURL(`http://127.0.0.1:${server.port}/index.html`)
    await Navigation.present({ element: <Player web={web} />, modalPresentationStyle: "fullScreen" })
  } catch (e: any) {
    await Dialog.alert({ title: "MajesticTab could not start", message: String(e?.message || e) })
  } finally {
    closeBridge()
    server?.stop()
    web.dispose()
    Script.exit()
  }
}

main()
