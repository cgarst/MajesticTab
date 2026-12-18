#!/usr/bin/env python3
"""Throwaway debug browser for MajesticTab, with the DevTools port open for tests/cdp.py.

Usage:
  python3 tests/debug_browser.py ["<url or ?test= fixture>"] [--headless] [--port 9333] [--any-browser-flag ...]

Starts Playwright's own Chromium (never your everyday browser, so none of your extensions or sign-ins)
with a temporary profile that Playwright deletes when this process exits. Ctrl+C stops it.
Default page: the dev server on :8000 with the Duo fixture. Serve first: python3 -m http.server 8000
Needs `pip3 install playwright websockets` and `playwright install chromium`.
"""
import sys
import time
from playwright.sync_api import sync_playwright

DEFAULT_URL = "http://localhost:8000/src/?test=Duo%20No%202%20In%20G%20Major.gp5"


def main():
    args = sys.argv[1:]
    port = "9333"
    if "--port" in args:
        i = args.index("--port")
        port = args[i + 1]
        del args[i:i + 2]
    headless = "--headless" in args
    rest = [a for a in args if not a.startswith("--")]
    extra = [a for a in args if a.startswith("--") and a != "--headless"]  # passed to the browser as is
    url = rest[0] if rest else DEFAULT_URL

    with sync_playwright() as p:
        browser = p.chromium.launch(headless=headless, args=[f"--remote-debugging-port={port}", *extra])
        page = browser.new_context(no_viewport=True).new_page()
        page.goto(url)
        print(f"Debug browser up: CDP on port {port}. Ctrl+C to stop.", flush=True)
        try:
            while browser.is_connected():
                time.sleep(1)
        except KeyboardInterrupt:
            pass
        browser.close()


if __name__ == "__main__":
    main()
