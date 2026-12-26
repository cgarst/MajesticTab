# Casting for the Scripting version: the side of the app's cast_* commands that is Rust elsewhere
# (build/tauri/src-tauri/web-core/src/cast.rs, which this follows). It serves the HLS stream of the pieces the page draws,
# finds Cast devices and holds the CASTV2 link to one. cast.ts starts it and talks to it on 127.0.0.1.
#
# Scripting cannot browse the network for Cast devices and its JavaScript cannot accept their self-signed certificates,
# hence Python.
import json, os, queue, secrets, socket, ssl, struct, sys, threading, time, urllib.parse, urllib.request
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PARAMS = json.loads(os.environ.get("SCRIPTING_QUERY_PARAMETERS") or "{}")
NS = "urn:x-cast:com.google.cast."
DEFAULT_RECEIVER = "CC1AD845"
SEGMENT_WAIT = 120      # how long a request for a segment waits for the page to draw it
KEEP_SEGMENTS = 24      # kept for a rewind; the farthest from the newest is dropped first
IDLE_EXIT = 600         # nothing from the script for this long: it is gone

events = queue.Queue()  # for the page: {"name": "cast-segment" | "cast-status", "payload": ...}


def say(name, payload):
    events.put({"name": name, "payload": payload})


# ---- the stream ----

class Store:
    """The init segment (`init`) and the media segments (`seg<N>`) the page has drawn, by name."""

    def __init__(self):
        self.files, self.changed, self.closed = {}, threading.Condition(), True

    def open(self):
        with self.changed:
            self.files.clear()
            self.closed = False

    def close(self):
        with self.changed:
            self.files.clear()
            self.closed = True
            self.changed.notify_all()

    def put(self, key, data):
        if key != "init" and not (key.startswith("seg") and key[3:].isdigit()):
            raise ValueError("Unknown segment")
        with self.changed:
            self.files[key] = data
            if key != "init":
                newest = int(key[3:])
                numbered = [k for k in self.files if k != "init"]
                for far in sorted(numbered, key=lambda k: abs(int(k[3:]) - newest), reverse=True)[:max(0, len(numbered) - KEEP_SEGMENTS)]:
                    del self.files[far]
            self.changed.notify_all()

    def wait_for(self, key):
        """The named piece, asking the page for it when it is not there yet."""
        end = time.time() + SEGMENT_WAIT
        with self.changed:
            while True:
                if key in self.files:
                    return self.files[key]
                if self.closed or time.time() >= end:
                    return None
                say("cast-segment", key)
                self.changed.wait(5)


class Stream:
    """What is being served. A new length or new pieces get a new version, which rides in each address."""

    def __init__(self):
        self.duration, self.segment, self.version, self.variant, self.token = 1.0, 1.0, 1, None, ""

    def set(self, duration, segment):
        if not (duration > 0 and segment > 0):
            raise ValueError("There is no video to cast")
        self.duration, self.segment = duration, segment

    def count(self):
        whole = int(self.duration // self.segment)
        return max(1, whole + (self.duration - whole * self.segment > 1e-6))

    def playlist(self):
        out = ["#EXTM3U", "#EXT-X-VERSION:7", "#EXT-X-TARGETDURATION:%d" % -(-self.segment // 1), "#EXT-X-MEDIA-SEQUENCE:0",
               "#EXT-X-PLAYLIST-TYPE:VOD", "#EXT-X-INDEPENDENT-SEGMENTS", '#EXT-X-MAP:URI="init.mp4?v=%d"' % self.version]
        for n in range(self.count()):
            out.append("#EXTINF:%.6f," % min(self.duration - n * self.segment, self.segment))
            out.append("seg%d.m4s?v=%d" % (n, self.version))
        return "\n".join(out + ["#EXT-X-ENDLIST", ""])

    def master(self):
        v = self.variant
        return ("#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-INDEPENDENT-SEGMENTS\n#EXT-X-STREAM-INF:BANDWIDTH=%d,AVERAGE-BANDWIDTH=%d,"
                'CODECS="%s",RESOLUTION=%dx%d,FRAME-RATE=30.000\nindex.m3u8?v=%d\n'
                % (v["bandwidth"], v["bandwidth"], v["codecs"], v["width"], v["height"], self.version))


store, stream = Store(), Stream()


# ---- the link to a Cast device ----

def varint(n):
    out = bytearray()
    while True:
        out.append(n & 0x7F | (0x80 if n > 0x7F else 0))
        n >>= 7
        if not n:
            return bytes(out)


def text_field(number, value):
    data = value.encode()
    return varint(number << 3 | 2) + varint(len(data)) + data


def frame(destination, namespace, payload):
    body = (b"\x08\x00" + text_field(2, "sender-0") + text_field(3, destination)
            + text_field(4, NS + namespace) + b"\x28\x00" + text_field(6, json.dumps(payload)))
    return struct.pack(">I", len(body)) + body


def parse(body):
    fields, at = {}, 0

    def number():
        nonlocal at
        value = shift = 0
        while True:
            byte = body[at]
            at += 1
            value |= (byte & 0x7F) << shift
            shift += 7
            if byte < 0x80:
                return value
    while at < len(body):
        key = number()
        if key & 7 == 0:
            fields[key >> 3] = number()
        else:
            size = number()
            fields[key >> 3] = body[at:at + size]
            at += size
    return fields


class Link:
    """One connection to a device. Only one thread uses it."""

    def __init__(self, host, port):
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
        context.check_hostname = False
        context.verify_mode = ssl.CERT_NONE   # every device has a certificate of its own
        self.sock = context.wrap_socket(socket.create_connection((host, port), timeout=6))
        self.buffer, self.request_id = b"", 0

    def send(self, destination, namespace, payload):
        self.sock.sendall(frame(destination, namespace, payload))

    def read(self, seconds):
        """The next message, or None when there is none within `seconds`."""
        end = time.time() + seconds
        while True:
            if len(self.buffer) >= 4:
                size = struct.unpack(">I", self.buffer[:4])[0]
                if len(self.buffer) >= 4 + size:
                    fields = parse(self.buffer[4:4 + size])
                    self.buffer = self.buffer[4 + size:]
                    message = json.loads(fields.get(6) or b"{}")
                    if message.get("type") == "PING":
                        self.send(fields[2].decode(), "tp.heartbeat", {"type": "PONG"})
                        continue
                    return message
            left = end - time.time()
            if left <= 0:
                return None
            self.sock.settimeout(left)
            try:
                got = self.sock.recv(65536)
            except socket.timeout:
                return None
            if not got:
                raise OSError("the TV closed the connection")
            self.buffer += got

    def request(self, destination, namespace, payload, test=None, seconds=10):
        """Sends and returns the answer: the message with this request's number, or the first that passes `test`."""
        self.request_id += 1
        number = self.request_id
        self.send(destination, namespace, dict(payload, requestId=number))
        end = time.time() + seconds
        while time.time() < end:
            message = self.read(end - time.time())
            if message is None:
                break
            kind = message.get("type")
            if message.get("requestId") == number and kind in ("LAUNCH_ERROR", "LOAD_FAILED", "LOAD_CANCELLED", "INVALID_REQUEST", "INVALID_PLAYER_STATE"):
                raise RuntimeError("the TV answered " + kind)
            if test(message) if test else message.get("requestId") == number:
                return message
        raise TimeoutError("the TV did not answer")


def media_of(url, duration, title, artist):
    """What the TV and the phone's cast notification are told about the video."""
    metadata = {"metadataType": 0}
    if title:
        metadata["title"] = title
    if artist:
        metadata["subtitle"] = artist
    return {"contentId": url, "streamType": "BUFFERED", "contentType": "application/x-mpegURL",
            "duration": duration, "metadata": metadata}


class Session:
    def __init__(self, host, port, media):
        step = "Connecting to the TV"
        try:
            self.link = link = Link(host, port)
            link.send("receiver-0", "tp.connection", {"type": "CONNECT"})
            step = "Starting the TV's player"

            def running(message):
                if message.get("type") != "RECEIVER_STATUS":
                    return None
                apps = (message.get("status") or {}).get("applications") or []
                return next((a for a in apps if a.get("appId") == DEFAULT_RECEIVER), None)
            app = running(link.request("receiver-0", "receiver", {"type": "LAUNCH", "appId": DEFAULT_RECEIVER}, test=running, seconds=20))
            self.transport, self.app = app["transportId"], app["sessionId"]
            link.send(self.transport, "tp.connection", {"type": "CONNECT"})
            step = "Loading the video"
            self.media_session = 1
            self.load(media)
        except Exception as error:
            raise RuntimeError("%s: %s" % (step, error))
        self.commands, self.started, self.missing, self.stopping = queue.Queue(), False, 0, False
        self.thread = threading.Thread(target=self.work, daemon=True)
        self.thread.start()

    def media(self, payload, **wait):
        answer = self.link.request(self.transport, "media", payload, **wait)
        entries = answer.get("status") or []
        if entries:
            # the device may hand out a new media session after a seek
            self.media_session = entries[0].get("mediaSessionId", self.media_session)
        return entries

    def load(self, media):
        return self.media({"type": "LOAD", "autoplay": True, "media": media}, seconds=30)

    def run(self, action):
        """Has the connection's thread do `action`, and returns when it has."""
        if not self.thread.is_alive():
            raise RuntimeError("The TV was lost")
        done = queue.Queue()
        self.commands.put((action, done))
        error = done.get(timeout=40)
        if error:
            raise RuntimeError(error)

    def control(self, action, seconds):
        if action not in ("pause", "play", "seek"):
            raise ValueError("Unknown action")
        payload = {"type": action.upper()}
        if action == "seek":
            payload["currentTime"] = max(0.0, seconds or 0.0)
        self.run(lambda: self.media(dict(payload, mediaSessionId=self.media_session)))

    def reload(self, media, resume):
        def action():
            self.load(media)
            if resume > 0.5:
                self.media({"type": "SEEK", "currentTime": resume, "mediaSessionId": self.media_session})
            # the receiver says it is idle for a moment: that is not the end of the song
            self.started = False
        self.run(action)

    def stop(self):
        self.stopping = True
        self.thread.join(3)

    def leave(self):
        """Leaves the TV on its home screen, not on a finished video."""
        try:
            self.link.send("receiver-0", "receiver", {"type": "STOP", "sessionId": self.app, "requestId": 0})
        except OSError:
            pass

    def work(self):
        last_ping = time.time()
        last_poll = 0
        try:
            while not self.stopping:
                try:
                    action, done = self.commands.get(timeout=0.2)
                    try:
                        action()
                        done.put(None)
                    except Exception as error:
                        done.put(str(error) or type(error).__name__)
                    last_poll = 0
                except queue.Empty:
                    pass
                if time.time() - last_ping >= 5:
                    last_ping = time.time()
                    self.link.send("receiver-0", "tp.heartbeat", {"type": "PING"})
                if time.time() - last_poll < 1:
                    self.link.read(0.01)
                    continue
                last_poll = time.time()
                entries = self.media({"type": "GET_STATUS", "mediaSessionId": self.media_session})
                self.missing = 0 if entries else self.missing + 1
                if self.missing >= 5:   # it gave the video up: it could not play it, or another app took over
                    say("cast-status", {"state": "failed", "time": 0})
                    return
                if not entries:
                    continue
                entry = entries[0]
                at, player = entry.get("currentTime") or 0.0, entry.get("playerState", "IDLE").lower()
                if player == "idle":
                    player = "ended" if self.started else "loading"
                else:
                    self.started = True
                say("cast-status", {"state": player, "time": at})
                if player == "ended":
                    self.leave()
                    return
            self.leave()
        except Exception as error:
            print("cast: the link ended: %s" % error, flush=True)
            say("cast-status", {"state": "lost", "time": 0})


# ---- finding devices ----

def address_towards(host):
    """This device's address on the way to `host`. Nothing is sent."""
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
        s.connect((host, 9))
        return s.getsockname()[0]


def look(host):
    try:
        socket.create_connection((host, 8009), timeout=1).close()
    except OSError:
        return None
    name, model, screen = host, "", True
    try:
        url = "http://%s:8008/setup/eureka_info?params=name,device_info" % host
        with urllib.request.urlopen(url, timeout=2) as answer:
            info = json.load(answer)
        name = info.get("name") or host
        device = info.get("device_info") or {}
        model = device.get("model_name") or ""
        screen = (device.get("capabilities") or {}).get("display_supported", True)
    except Exception:
        pass   # not every device answers: its address does for a name
    if not screen:
        return None   # a speaker cannot show the video
    return {"id": host, "name": name, "model": model, "addr": host, "port": 8009}


def discover():
    mine = PARAMS.get("network") or address_towards("192.0.2.1")
    prefix = mine.rsplit(".", 1)[0]
    with ThreadPoolExecutor(64) as pool:
        found = [tv for tv in pool.map(look, ("%s.%d" % (prefix, n) for n in range(1, 255))) if tv]
    return sorted(found, key=lambda tv: (tv["name"].lower(), tv["addr"]))


# ---- the server: the TV fetches the stream, the script sends commands ----

session = None
session_lock = threading.Lock()
last_heard = time.time()
server = None


def end_session():
    global session
    store.close()
    if session:
        session.stop()
        session = None


def serve_at(address):
    stream.token = secrets.token_hex(12)
    return "http://%s:%d/%s" % (address, server.server_address[1], stream.token)


def command(name, args):
    global session
    if name == "discover":
        return discover()
    with session_lock:
        if name == "start":
            end_session()
            stream.set(args["duration"], args["segment"])
            stream.version, stream.variant = 1, None
            stream.base = serve_at(address_towards(args["addr"]))
            store.open()
            try:
                session = Session(args["addr"], args["port"], media_of(stream.base + "/index.m3u8?v=1", args["duration"], args.get("title"), args.get("artist")))
            except Exception:
                store.close()
                raise
        elif name == "airplay_serve":
            end_session()
            stream.set(args["duration"], args["segment"])
            stream.version, stream.variant = 1, {k: args[k] for k in ("bandwidth", "codecs", "width", "height")}
            # the receiver is not known (Apple's picker keeps it to itself): the address is the one out to the network
            stream.base = serve_at(address_towards("192.0.2.1"))
            store.open()
            return stream.base + "/master.m3u8?v=1"
        elif name in ("reload", "airplay_reload"):
            if not stream.token or store.closed or (name == "reload" and not session):
                raise RuntimeError("Not casting")
            stream.set(args["duration"], args["segment"])
            stream.version += 1
            store.open()
            playlist = "master" if name == "airplay_reload" else "index"
            url = "%s/%s.m3u8?v=%d" % (stream.base, playlist, stream.version)
            if name == "airplay_reload":
                return url
            session.reload(media_of(url, args["duration"], args.get("title"), args.get("artist")), max(0.0, args.get("resume") or 0.0))
        elif name == "control":
            if not session:
                raise RuntimeError("Not casting")
            session.control(args["action"], args.get("time"))
        elif name in ("stop", "quit"):
            end_session()
        else:
            raise ValueError("Unknown command")
    return None


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def reply(self, status, body=b"", kind="application/json"):
        try:
            self.send_response(status)
            self.send_header("Content-Type", kind)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Access-Control-Allow-Origin", "*")
            self.end_headers()
            if self.command != "HEAD":
                self.wfile.write(body)
        except OSError:
            pass   # the receiver closes a connection when it seeks

    def script(self):
        """The command path, for this device's own script alone."""
        parts = self.path.split("?")[0].split("/")
        mine = self.client_address[0] == "127.0.0.1" and len(parts) == 3 and parts[1] == PARAMS["token"]
        return parts[2] if mine else None

    def do_HEAD(self):
        self.do_GET()

    def do_GET(self):
        global last_heard
        if self.script() == "events":
            last_heard = time.time()
            out = []
            try:
                out.append(events.get(timeout=1))
                while True:
                    out.append(events.get_nowait())
            except queue.Empty:
                pass
            return self.reply(200, json.dumps(out).encode())
        parts = self.path.split("?")[0].split("/")
        if len(parts) != 3 or not stream.token or parts[1] != stream.token:
            return self.reply(404)
        name = parts[2]
        if name == "index.m3u8" or (name == "master.m3u8" and stream.variant):
            body = stream.playlist() if name == "index.m3u8" else stream.master()
            return self.reply(200, body.encode(), "application/x-mpegURL")
        number = name[3:-4] if name.startswith("seg") and name.endswith(".m4s") else ""
        key = "init" if name == "init.mp4" else "seg" + number if number.isdigit() and int(number) < stream.count() else None
        data = store.wait_for(key) if key else None
        return self.reply(200, data, "video/mp4") if data is not None else self.reply(404)

    def do_POST(self):
        global last_heard
        name = self.script()
        body = self.rfile.read(int(self.headers.get("Content-Length") or 0))
        if not name:
            return self.reply(404)
        last_heard = time.time()
        try:
            if name == "put":
                # one length byte, the piece's name, then the piece (as the page sends it)
                store.put(body[1:1 + body[0]].decode(), body[1 + body[0]:])
                value = None
            else:
                value = command(name, json.loads(body or b"{}"))
            self.reply(200, json.dumps({"value": value}).encode())
        except Exception as error:
            self.reply(200, json.dumps({"error": str(error) or type(error).__name__}).encode())
        if name == "quit":
            threading.Thread(target=server.shutdown, daemon=True).start()


def watch():
    while time.time() - last_heard < IDLE_EXIT:
        time.sleep(5)
    end_session()
    server.shutdown()


def main():
    global server
    server = ThreadingHTTPServer(("0.0.0.0", 0), Handler)
    server.daemon_threads = True
    with open(PARAMS["ready"] + ".part", "w") as f:
        f.write(str(server.server_address[1]))
    os.replace(PARAMS["ready"] + ".part", PARAMS["ready"])
    threading.Thread(target=watch, daemon=True).start()
    try:
        server.serve_forever(poll_interval=0.2)
    finally:
        server.server_close()


main()
