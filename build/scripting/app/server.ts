// A small read-only web server over plain TCP (node:net), on this phone only. It does not use HttpServer.
import { createServer, type Socket } from "node:net"

const TYPES: Record<string, string> = {
  html: "text/html; charset=utf-8", js: "text/javascript", mjs: "text/javascript", css: "text/css", json: "application/json",
  wasm: "application/wasm", svg: "image/svg+xml", png: "image/png", jpg: "image/jpeg", ico: "image/x-icon", txt: "text/plain",
  woff: "font/woff", woff2: "font/woff2", ttf: "font/ttf", otf: "font/otf", sf2: "application/octet-stream", sf3: "application/octet-stream",
}
const PIECE = 256 * 1024

export async function serve(read: (path: string) => Promise<Uint8Array | null>, note: (text: string) => void) {
  const sockets = new Set<Socket>()
  // Sends one reply at a time, in small writes: Scripting limits how much may be queued
  let turn: Promise<void> = Promise.resolve()

  function write(socket: Socket, data: Uint8Array | string) {
    return new Promise<void>((resolve, reject) => {
      if (socket.destroyed) return reject(new Error("closed"))
      socket.write(data, (error?: Error | null) => error ? reject(error) : resolve())
    })
  }

  async function answer(socket: Socket, head: string) {
    const [method, target] = head.split(" ")
    let path = decodeURIComponent((target || "/").split("?")[0])
    if (path.endsWith("/")) path += "index.html"
    const body = (method === "GET" || method === "HEAD") && !path.includes("..") ? await read(path) : null
    if (!body) note(`server: nothing for ${method} ${path}`)
    const type = TYPES[path.slice(path.lastIndexOf(".") + 1).toLowerCase()] || "application/octet-stream"
    await write(socket, `HTTP/1.1 ${body ? "200 OK" : "404 Not Found"}\r\nContent-Type: ${type}\r\n`
      + `Content-Length: ${body ? body.length : 0}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n`)
    if (body && method === "GET") {
      for (let at = 0; at < body.length; at += PIECE) await write(socket, body.subarray(at, at + PIECE))
    }
    socket.end()
  }

  const server = createServer(socket => {
    sockets.add(socket)
    socket.on("close", () => sockets.delete(socket))
    socket.on("error", () => socket.destroy())
    let head = ""
    let answered = false
    socket.on("data", (data: any) => {
      head += data.toString()
      if (answered || !head.includes("\r\n\r\n")) return
      answered = true
      turn = turn.then(() => answer(socket, head)).catch(e => { note(`server: ${e?.message || e}`); socket.destroy() })
    })
  })

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen({ port: 47821, host: "127.0.0.1" }, () => resolve())
  })

  return {
    port: 47821,
    stop() {
      for (const socket of sockets) socket.destroy()
      server.close()
    },
  }
}
