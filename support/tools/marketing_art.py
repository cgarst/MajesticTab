#!/usr/bin/env python3
"""App Store header and search-result artwork (a headline and one iPhone inside Apple's art safe area, so the App Store crop keeps them whole), plus the GitHub social preview (devices, made from the real store captures).

Run support/tools/simulator_screenshots.py iphone ipad first: this reads their raw/ captures (the reader on iPhone, the library on
iPad), puts them in the same flat devices as the screenshots (store_screenshots.device_html) on the same flat Slate Blue frame, with the
app icon, the name and one line of copy on the left, and lets the devices run off the bottom edge. The `github` target pulls in
Apple and Linux devices: an iPhone, an iPad, an iPhone Duo in tabletop mode, a MacBook running the Mac version,
and a Steam Deck running the Flatpak.

Usage:
    python3 support/tools/marketing_art.py            # every size below
    python3 support/tools/marketing_art.py header     # header only (also: search, github)

Output:
    support/store/appstore-art/<kind>-<W>x<H>.png
        header: 5244x2950, 3840x1646
        search: 5244x2950, 3840x2560, 1920x1280
    support/store/github/social-preview-1280x640.png
    support/store/github/social-preview-all-devices-1280x640.png
"""
import argparse
import base64
import io
import json
import math
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import simulator_screenshots as sim  # noqa: E402
import store_screenshots as ss  # noqa: E402

OUT = ss.OUT_ROOT / "appstore-art"
GITHUB_OUT = ss.OUT_ROOT / "github"
ICON = ss.ROOT / "src" / "icons" / "android-chrome-512x512.png"
SIZES = {
    "header": [(5244, 2950), (3840, 1646)],
    "search": [(5244, 2950), (3840, 2560), (1920, 1280)],
    "github": [(1280, 640)],
}
NAME, LINE = "MajesticTab", "Every guitar part, together."
HEADLINE = ("The open source", "guitar tab reader", "for all your devices")  # the art headline, one string per line
NARROW_HEADLINE = ("The open source", "guitar tab", "reader for all", "your devices")  # the same, for the narrow safe area
# Apple's art safe area (x, y, width, height) for the universal 16:9 asset and the 3:2 search asset (App Store Connect Help,
# "Creative assets specifications"). The iPhone search card shows little more than this: 2159x1440 of the 5244x2950 asset.
SAFE = {(5244, 2950): (1921, 660, 1402, 962), (3840, 2560): (836, 765, 2168, 1030), (1920, 1280): (418, 382.5, 1084, 515)}


def data_uri(path):
    return "data:image/png;base64," + base64.b64encode(Path(path).read_bytes()).decode("ascii")


def font_faces():
    """@font-face rules with the Barlow Condensed files embedded: a page set from a string cannot load file:// fonts and would fall back to Arial Narrow."""
    out = ""
    for w in (500, 600, 700):
        b64 = base64.b64encode((ss.FONTS_DIR / f"barlow-condensed-latin-{w}-normal.woff2").read_bytes()).decode("ascii")
        out += f"@font-face {{ font-family:'Barlow Condensed'; font-weight:{w}; src:url(data:font/woff2;base64,{b64}) format('woff2'); }}\n"
    return out


def pil_uri(im):
    buf = io.BytesIO()
    im.save(buf, "PNG")
    return "data:image/png;base64," + base64.b64encode(buf.getvalue()).decode("ascii")


def duo_tabletop_html(x, y, ws, raw_path, fold_path):
    """3D tabletop iPhone Duo from simulator_screenshots.compose_laptop, positioned at (x, y) with screen width `ws`."""
    from PIL import Image
    cap = Image.open(raw_path).convert("RGB")
    fold = json.loads(Path(fold_path).read_text())
    sc = cap.width / fold["w"]
    split = round((fold["top"] + fold["h"] / 2) * sc)
    top_im = cap.crop((0, 0, cap.width, split))
    bot_im = cap.crop((0, split, cap.width, cap.height))
    lean, flat, persp = 12, 68, 6.0
    r_top, r_bot = top_im.height / cap.width, bot_im.height / cap.width
    short = min(ws, ws * r_top)
    bz, rim = 0.011 * short, 0.004 * short
    pad = bz + rim
    pw = ws + 2 * pad
    ht, hb = ws * r_top + pad, ws * r_bot + pad
    rad = 0.05 * short + pad
    ri = max(rad - rim, 0)
    depth = 0.024 * ws
    top_panel = sim.fold_panel(pil_uri(top_im), pw, ht, (rad, rad, 0, 0), (ri, ri, 0, 0), "bottom", bz, rim, depth,
                               f"position:absolute;left:0;top:0;box-sizing:border-box;transform-origin:50% 100%;transform:rotateX({lean}deg)")
    bot_panel = sim.fold_panel(pil_uri(bot_im), pw, hb, (0, 0, rad, rad), (0, 0, ri, ri), "top", bz, rim, depth,
                               f"position:absolute;left:0;top:{ht - 1:.1f}px;box-sizing:border-box;transform-origin:50% 0;transform:rotateX({flat}deg)")
    return (f"<div style='position:absolute;left:{x:.1f}px;top:{y:.1f}px;width:{pw:.1f}px;"
            f"perspective:{persp * ws:.0f}px;perspective-origin:50% 15%'>{top_panel}{bot_panel}</div>")


def render_github(page, size):
    """Compose the devices on a 1280x640 canvas, with visual focus on the MacBook, iPad, and iPhone."""
    from PIL import Image
    W, H = size
    iphone_raw = ss.OUT_ROOT / "appstore-ios" / "raw" / "reader.png"
    ipad_raw = ss.OUT_ROOT / "appstore-ipad" / "raw" / "library.png"
    mac_raw = ss.OUT_ROOT / "appstore-mac" / "raw" / "original.png"
    duo_raw = ss.OUT_ROOT / "appstore-duo" / "raw" / "01-reader.png"
    duo_fold = ss.OUT_ROOT / "appstore-duo" / "raw" / "01-reader.fold.json"
    deck_shot = ss.ROOT / "docs" / "img" / "app" / "guitar.webp"
    for f in (iphone_raw, ipad_raw, mac_raw, duo_raw, duo_fold, deck_shot, ICON):
        if not f.exists():
            raise SystemExit(f"Missing {f}")

    # Center-left hero: MacBook running the Mac version
    mac_im = Image.open(mac_raw).convert("RGB")
    d_mac = ss.device_layout("laptop", mac_im.width / mac_im.height, 580, 400)

    # Center-right heroes: iPad and iPhone (same pair and arrangement as the original header art)
    ipad_im = Image.open(ipad_raw).convert("RGB")
    d_ipad = ss.device_layout("ipad", ipad_im.width / ipad_im.height, 370, 490)
    iphone_im = Image.open(iphone_raw).convert("RGB")
    d_iphone = ss.device_layout("iphone", iphone_im.width / iphone_im.height, 250, 520)

    # Front lower-left of the group: Steam Deck running the Flatpak
    deck_im = Image.open(deck_shot).convert("RGB")
    d_deck = ss.device_layout("steamdeck", deck_im.width / deck_im.height, 310, 155)

    # Upper-left branding column
    m = 40
    name_px = 64
    head = "<br>".join(HEADLINE)  # the landing page's headline and lead (docs/index.html)
    sub = "MajesticTab shows you the tab and follows the recording. Slow it down, loop the hard parts and fit any tab to your tuning."
    css = ss.FRAME_CSS % dict(fonts=ss.FONTS_DIR.as_uri(), w=W, h=H, m=m, top=0, ptop=0, hs=0, ps=0)
    css += f"""
    .copy {{ position:absolute; left:{m}px; top:0; height:{H}px; width:322px; display:flex; flex-direction:column; justify-content:center; align-items:flex-start; }}
    .icon {{ position:static; width:56px; height:56px; border-radius:12.5px; background:none; margin-bottom:14px; }}
    .name {{ white-space:nowrap; font:600 {name_px}px/0.95 'Barlow Condensed','Arial Narrow',sans-serif; letter-spacing:-0.005em; margin-bottom:14px; }}
    .head {{ font-size:28px; font-weight:600; line-height:1.2; color:var(--ink); white-space:nowrap; margin-bottom:12px; }}
    .line {{ font-size:16.5px; line-height:1.38; color:var(--ink2); }}
    """
    body = "".join([
        ss.device_html("laptop", d_mac, 420, 36, pil_uri(mac_im)),
        ss.device_html("ipad", d_ipad, 790, 132, pil_uri(ipad_im)),
        ss.device_html("iphone", d_iphone, 1008, 176, pil_uri(iphone_im)),
        duo_tabletop_html(718, 372, 186, duo_raw, duo_fold),
        ss.device_html("steamdeck", d_deck, 396, 450, pil_uri(deck_im)),
    ])
    html = (f"<!doctype html><meta charset=utf-8><style>{css}</style>"
            f"<div class=copy><img class=icon src='{data_uri(ICON)}'><div class=name>Majestic<b>Tab</b></div>"
            f"<div class=head>{head}</div><div class=line>{sub}</div></div>{body}")
    page.set_viewport_size({"width": W, "height": H})
    page.set_content(html, wait_until="load")
    page.evaluate("document.fonts.ready")
    page.wait_for_timeout(300)
    out = GITHUB_OUT / f"social-preview-all-devices-{W}x{H}.png"
    out.parent.mkdir(parents=True, exist_ok=True)
    page.screenshot(path=str(out), full_page=False)
    Image.open(out).convert("RGB").save(out)
    print(f"wrote {out}", flush=True)


def render_simple(page, kind, size):
    """Header and search-result art: a headline on the left and one iPhone on the right, showing the tab and its orange playhead. No icon or name in the search art: the listing shows both right above it. Everything that must be
    read sits inside Apple's safe area (SAFE), because the App Store crops to about that. The 3840x1646 header has no entry there and
    keeps the group inside the middle 84% of the width."""
    from PIL import Image
    W, H = size
    iphone = ss.OUT_ROOT / "appstore-ios" / "raw" / "reader.png"
    if not iphone.exists():
        raise SystemExit(f"Missing {iphone}: run support/tools/simulator_screenshots.py iphone first")
    ia = Image.open(iphone)
    safe = SAFE.get(size)
    if safe:
        gx, sy, gw, sh = safe
        di = ss.device_layout("iphone", ia.width / ia.height, gw * 0.37, 1.32 * H)
        py = sy
    else:
        gw = min(W * 0.84, H * 1.5)
        gx, sy, sh = (W - gw) / 2, 0, H
        di = ss.device_layout("iphone", ia.width / ia.height, gw * 0.5, 1.32 * H)
        py = 0.09 * H
    px = gx + gw - di["total"][0]
    colw = px - gx - gw * 0.04
    lines = NARROW_HEADLINE if size == (5244, 2950) else HEADLINE
    css = font_faces() + ss.FRAME_CSS % dict(fonts=ss.FONTS_DIR.as_uri(), w=W, h=H, m=0, top=0, ptop=0, hs=0, ps=0)
    if kind == "header":
        # The wordmark (as the About screen sets it: Barlow Condensed 700, "Tab" in ink2; no icon, the listing shows it) with the headline as its subtitle.
        name_px = min(colw / 4.15, sh * (0.3 if safe else 0.19))
        sub_px = min(colw / ((0.45 if safe else 0.5) * max(map(len, lines))), name_px * (0.55 if safe else 0.4))
        css += f"""
        .logo {{ position:absolute; left:{gx}px; top:{sy}px; height:{sh}px; width:{colw}px; display:flex; flex-direction:column; justify-content:center; gap:{name_px * 0.22}px; }}
        .name {{ white-space:nowrap; font:700 {name_px}px/1 'Barlow Condensed','Arial Narrow',sans-serif; letter-spacing:-0.01em; }}
        .name b {{ font-weight:700; color:var(--ink2); }}  /* the About screen's wordmark (.about-wordmark in src/design.css) */
        .sub {{ font-size:{sub_px}px; line-height:1.25; color:var(--ink2); }}
        """
        text = f"<div class=logo><div class=name>Majestic<b>Tab</b></div><div class=sub>{'<br>'.join(lines)}</div></div>"
    else:
        head_px = min(colw / (0.4 * max(map(len, lines))), sh / (len(lines) * 0.98))  # Barlow Condensed averages about 0.35 em a letter
        css += f"""
        .head {{ position:absolute; left:{gx}px; top:{sy}px; height:{sh}px; width:{colw}px; display:flex; align-items:center;
                 font:600 {head_px}px/0.98 'Barlow Condensed','Arial Narrow',sans-serif; letter-spacing:-0.005em; }}
        """
        text = f"<div class=head><div style='white-space:nowrap'>{'<br>'.join(lines)}</div></div>"
    html = (f"<!doctype html><meta charset=utf-8><style>{css}</style>{text}"
            + ss.device_html("iphone", di, px, py, data_uri(iphone)))
    page.set_viewport_size({"width": W, "height": H})
    page.set_content(html, wait_until="load")
    page.evaluate("document.fonts.ready")
    page.wait_for_timeout(300)
    out = OUT / f"{kind}-{W}x{H}.png"
    out.parent.mkdir(parents=True, exist_ok=True)
    page.screenshot(path=str(out), full_page=False)
    Image.open(out).convert("RGB").save(out)  # no alpha channel
    print(f"wrote {out}", flush=True)


def render(page, kind, size):
    from PIL import Image
    W, H = size
    if kind in ("header", "search"):
        return render_simple(page, kind, size)
    k = H / 1000  # authored on a 1000 px tall canvas
    iphone = ss.OUT_ROOT / "appstore-ios" / "raw" / "reader.png"
    ipad = ss.OUT_ROOT / "appstore-ipad" / "raw" / "library.png"
    for f in (iphone, ipad, ICON):
        if not f.exists():
            raise SystemExit(f"Missing {f}: run support/tools/simulator_screenshots.py iphone ipad first")
    wide = W / H > 1.9
    # The devices sit on the right and run off the bottom; the iPad behind, the iPhone in front.
    ph, th = (1.02 * H, 0.92 * H) if not wide else (1.0 * H, 0.9 * H)
    ia, ta = Image.open(iphone), Image.open(ipad)
    di = ss.device_layout("iphone", ia.width / ia.height, 10 * W, ph)
    dt = ss.device_layout("ipad", ta.width / ta.height, 10 * W, th)
    right = W - 90 * k
    ix = right - di["total"][0]
    tx = ix - 0.55 * dt["total"][0] - 40 * k
    ty = 0.1 * H
    iy = 0.2 * H
    m = 110 * k
    colw = max(tx - 1.6 * m, 200 * k)  # the text column, up to the first device
    name_px = min(170 * k, colw / 5.6)  # "MajesticTab" in Barlow Condensed is about 5.5 em wide
    line_px = max(name_px * 0.3, 30 * k)
    cy = (0.5 if wide else 0.36) * H  # vertical centre of the text block
    css = ss.FRAME_CSS % dict(fonts=ss.FONTS_DIR.as_uri(), w=W, h=H, m=m, top=0, ptop=0, hs=0, ps=0)
    css += f"""
    .icon {{ position:absolute; left:{m}px; top:{cy - name_px * 1.9}px; width:{name_px * 0.9}px; height:{name_px * 0.9}px; border-radius:{name_px * 0.9 * 0.224}px; background:none; }}
    .name {{ position:absolute; left:{m}px; top:{cy - name_px * 0.75}px; white-space:nowrap; font:600 {name_px}px/1 'Barlow Condensed','Arial Narrow',sans-serif; letter-spacing:-0.005em; }}
    .line {{ position:absolute; left:{m}px; top:{cy + name_px * 0.45}px; width:{colw}px; font-size:{line_px}px; line-height:1.3; color:var(--ink2); }}
    """
    body = (ss.device_html("ipad", dt, tx, ty, data_uri(ipad)) + ss.device_html("iphone", di, ix, iy, data_uri(iphone)))
    html = (f"<!doctype html><meta charset=utf-8><style>{css}</style>"
            f"<img class=icon src='{data_uri(ICON)}'><div class=name>Majestic<b>Tab</b></div><div class=line>{LINE}</div>{body}")
    page.set_viewport_size({"width": W, "height": H})
    page.set_content(html, wait_until="load")
    page.evaluate("document.fonts.ready")
    page.wait_for_timeout(300)
    out = (GITHUB_OUT / f"social-preview-{W}x{H}.png") if kind == "github" else (OUT / f"{kind}-{W}x{H}.png")
    out.parent.mkdir(parents=True, exist_ok=True)
    page.screenshot(path=str(out), full_page=False)
    from PIL import Image as _I
    _I.open(out).convert("RGB").save(out)  # no alpha channel
    print(f"wrote {out}", flush=True)
    if kind == "github":
        render_github(page, size)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("kind", nargs="?", choices=[*SIZES, "all"], default="all")
    args = ap.parse_args()
    from playwright.sync_api import sync_playwright
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        page = browser.new_context(viewport={"width": 1080, "height": 1920}).new_page()
        for kind in ([*SIZES] if args.kind == "all" else [args.kind]):
            for size in SIZES[kind]:
                render(page, kind, size)
        browser.close()


if __name__ == "__main__":
    main()
