#!/usr/bin/env python3
"""Minimal Chrome DevTools Protocol helper for MajesticTab debugging.

Usage:
  python3 tests/cdp.py eval "<js expression>"   # prints JSON result (awaits promises); "@file.js" reads it from a file
  python3 tests/cdp.py reload [seconds]         # hard reload, then wait (default 3s)
  python3 tests/cdp.py logs [seconds]           # reload, print console/log/exception output (default 12s)
  python3 tests/cdp.py screenshot [path]        # default /tmp/screenshot.png
  python3 tests/cdp.py targets                  # list page targets
  python3 tests/cdp.py profile [seconds] [n]    # sample the main thread, print the n functions with most self time
  python3 tests/cdp.py metrics [seconds]        # task, script, style and layout time spent over the window
  python3 tests/cdp.py trace [seconds] [n]      # renderer timeline: total time per event (Paint, Layerize...)
  python3 tests/cdp.py layers [n]               # compositor layer count and the n largest, with their reasons

Env: CDP_PORT (default 9333). CDP_URL_FILTER picks the page whose URL contains it (default "localhost"). CDP_VIEWPORT=390x844 emulates a phone viewport for the command (CDP_MOBILE=0 for a desktop one). Requires `pip3 install websockets`.
"""
import asyncio, base64, json, os, sys, urllib.request

PORT = os.environ.get("CDP_PORT", "9333")
# Which page to drive when several are open (for example the two windows of a mock Jam): part of its URL
URL_FILTER = os.environ.get("CDP_URL_FILTER", "localhost")


def page_ws():
    targets = json.load(urllib.request.urlopen(f"http://127.0.0.1:{PORT}/json"))
    for t in targets:
        if t.get("type") == "page" and URL_FILTER in t.get("url", ""):
            return t["webSocketDebuggerUrl"]
    raise SystemExit("No localhost page target found; is the app open?")


async def call(ws, method, params=None, _id=[0]):
    import websockets  # noqa: F401
    _id[0] += 1
    await ws.send(json.dumps({"id": _id[0], "method": method, "params": params or {}}))
    while True:
        msg = json.loads(await ws.recv())
        if msg.get("id") == _id[0]:
            return msg.get("result", {})


async def main():
    import websockets
    cmd = sys.argv[1] if len(sys.argv) > 1 else "targets"
    if cmd == "targets":
        print(json.dumps(json.load(urllib.request.urlopen(f"http://127.0.0.1:{PORT}/json")), indent=2))
        return
    async with websockets.connect(page_ws(), max_size=None) as ws:
        if os.environ.get("CDP_VIEWPORT"):
            w, h = map(int, os.environ["CDP_VIEWPORT"].split("x"))
            await call(ws, "Emulation.setDeviceMetricsOverride", {
                "width": w, "height": h, "deviceScaleFactor": 2, "mobile": os.environ.get("CDP_MOBILE", "1") != "0"})
        if cmd == "eval":
            r = await call(ws, "Runtime.evaluate", {
                "expression": open(sys.argv[2][1:], encoding="utf-8").read() if sys.argv[2].startswith("@") else sys.argv[2],
                "returnByValue": True, "awaitPromise": True})
            res = r.get("result", {})
            print(json.dumps(res.get("value", res), indent=2))
        elif cmd == "reload":
            await call(ws, "Page.enable")
            await call(ws, "Page.reload", {"ignoreCache": True})
            await asyncio.sleep(float(sys.argv[2]) if len(sys.argv) > 2 else 3)
            print("reloaded")
        elif cmd == "logs":
            for m in ("Runtime.enable", "Log.enable", "Page.enable"):
                await call(ws, m)
            await ws.send(json.dumps({"id": 999, "method": "Page.reload", "params": {"ignoreCache": True}}))
            try:
                async with asyncio.timeout(float(sys.argv[2]) if len(sys.argv) > 2 else 12):
                    while True:
                        d = json.loads(await ws.recv())
                        m, p = d.get("method", ""), d.get("params", {})
                        if m == "Runtime.consoleAPICalled":
                            print(f"[{p['type']}]", " ".join(str(a.get("value", a.get("description", ""))) for a in p["args"]))
                        elif m == "Log.entryAdded":
                            print(f"[LOG:{p['entry']['level']}] {p['entry']['text']}")
                        elif m == "Runtime.exceptionThrown":
                            e = p["exceptionDetails"]
                            print("[EXCEPTION]", e.get("text", ""), e.get("exception", {}).get("description", ""))
            except TimeoutError:
                pass
        elif cmd == "profile":
            # Samples the page's main thread for N seconds and prints the functions with the most self time.
            secs = float(sys.argv[2]) if len(sys.argv) > 2 else 4
            await call(ws, "Profiler.enable")
            await call(ws, "Profiler.setSamplingInterval", {"interval": 500})
            await call(ws, "Profiler.start")
            await asyncio.sleep(secs)
            prof = (await call(ws, "Profiler.stop"))["profile"]
            nodes = {n["id"]: n for n in prof["nodes"]}
            deltas = prof.get("timeDeltas", [])
            self_us = {}
            for sid, dt in zip(prof.get("samples", []), deltas[1:] + [0]):
                self_us[sid] = self_us.get(sid, 0) + dt
            by_fn = {}
            for nid, us in self_us.items():
                f = nodes[nid]["callFrame"]
                key = f"{f['functionName'] or '(anon)'}  {f['url'].split('/')[-1]}:{f['lineNumber'] + 1}"
                by_fn[key] = by_fn.get(key, 0) + us
            total = sum(by_fn.values()) or 1
            for key, us in sorted(by_fn.items(), key=lambda kv: -kv[1])[:int(sys.argv[3]) if len(sys.argv) > 3 else 25]:
                print(f"{us / 1000:8.0f} ms  {100 * us / total:5.1f}%  {key}")
        elif cmd == "metrics":
            # How the page spent N seconds: style, layout, script and task time, from the Performance domain's counters.
            secs = float(sys.argv[2]) if len(sys.argv) > 2 else 4
            await call(ws, "Performance.enable")
            get = lambda r: {m["name"]: m["value"] for m in r["metrics"]}
            a = get(await call(ws, "Performance.getMetrics"))
            await asyncio.sleep(secs)
            b = get(await call(ws, "Performance.getMetrics"))
            for k in ("TaskDuration", "ScriptDuration", "RecalcStyleDuration", "LayoutDuration", "RecalcStyleCount", "LayoutCount", "Nodes", "LayoutObjects", "JSHeapUsedSize"):
                if k in b:
                    d = b[k] - a.get(k, 0)
                    print(f"{k:22} {d * 1000:10.0f} ms" if k.endswith("Duration") else f"{k:22} {d:10.0f}  (now {b[k]:.0f})")
        elif cmd == "trace":
            # Records N seconds of the renderer's timeline and prints total time per event (paint, raster, layerize...).
            secs = float(sys.argv[2]) if len(sys.argv) > 2 else 3
            await call(ws, "Tracing.start", {"categories": "devtools.timeline,disabled-by-default-devtools.timeline,blink,cc,"
                                             "disabled-by-default-devtools.timeline.invalidationTracking",
                                             "transferMode": "ReportEvents"})
            await asyncio.sleep(secs)
            await ws.send(json.dumps({"id": 998, "method": "Tracing.end"}))
            events = []
            while True:
                d = json.loads(await ws.recv())
                if d.get("method") == "Tracing.dataCollected":
                    events += d["params"]["value"]
                elif d.get("method") == "Tracing.tracingComplete":
                    break
            totals, counts = {}, {}
            for e in events:
                if e.get("ph") == "X" and "dur" in e:
                    totals[e["name"]] = totals.get(e["name"], 0) + e["dur"]
                    counts[e["name"]] = counts.get(e["name"], 0) + 1
            for name, us in sorted(totals.items(), key=lambda kv: -kv[1])[:int(sys.argv[3]) if len(sys.argv) > 3 else 25]:
                print(f"{us / 1000:8.0f} ms  x{counts[name]:<5} {name}")
            # What set off style work: the element and reason of each style invalidation, most frequent first
            why = {}
            for e in events:
                if "Invalidat" in e.get("name", "") and "Style" in e.get("name", ""):
                    d = e.get("args", {}).get("data", {})
                    k = f"{e['name']}: {d.get('nodeName', '?')} {d.get('reason', '')} {d.get('changedClass') or d.get('changedAttribute') or d.get('changedPseudo') or d.get('changedId') or ''} {d.get('selectors', '') and str(d.get('selectors'))[:120]}"
                    why[k] = why.get(k, 0) + 1
            if why:
                print("-- style invalidations --")
                for k, n in sorted(why.items(), key=lambda kv: -kv[1])[:20]:
                    print(f"{n:6}  {k}")
        elif cmd == "layers":
            # Counts the compositor layers and lists the largest, with the reasons Chromium gives for each.
            await call(ws, "DOM.enable")
            await ws.send(json.dumps({"id": 997, "method": "LayerTree.enable"}))
            layers = None
            async with asyncio.timeout(10):
                while layers is None:
                    d = json.loads(await ws.recv())
                    if d.get("method") == "LayerTree.layerTreeDidChange" and d["params"].get("layers"):
                        layers = d["params"]["layers"]
            print(f"{len(layers)} layers, {sum(1 for l in layers if l.get('drawsContent'))} drawing")
            big = sorted(layers, key=lambda l: -(l["width"] * l["height"]))[:int(sys.argv[2]) if len(sys.argv) > 2 else 12]
            for l in big:
                try:
                    why = (await call(ws, "LayerTree.compositingReasons", {"layerId": l["layerId"]})).get("compositingReasons", [])
                except Exception:
                    why = []
                print(f"{l['width']:>6}x{l['height']:<6} draws={l.get('drawsContent')} node={l.get('backendNodeId')} {','.join(why)}")
        elif cmd == "screenshot":
            path = sys.argv[2] if len(sys.argv) > 2 else "/tmp/screenshot.png"
            r = await call(ws, "Page.captureScreenshot", {"format": "png"})
            open(path, "wb").write(base64.b64decode(r["data"]))
            print(path)
        else:
            raise SystemExit(__doc__)


asyncio.run(main())
