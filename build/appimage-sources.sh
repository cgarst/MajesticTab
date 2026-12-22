#!/usr/bin/env bash
# The source of every Ubuntu library inside the AppImage, FFmpeg and x264 among them (GPL), as one tar beside it in
# dist/, so each release that carries the AppImage carries its source too. Run on the machine that built it, after the
# build: the package versions are read from what is installed there. Needs sudo when not root.
set -euo pipefail
cd "$(dirname "$0")/.."

appimage=$(ls "$PWD"/dist/*.AppImage | head -1)
version=$(basename "$appimage" | grep -oE '[0-9]+\.[0-9]+\.[0-9]+' | head -1)
out="$PWD/dist/MajesticTab-$version-linux-$(uname -m)-third-party-sources.tar"

sudo=$([ "$(id -u)" = 0 ] || echo sudo)
$sudo sed -i 's/^Types: deb$/Types: deb deb-src/' /etc/apt/sources.list.d/ubuntu.sources
$sudo apt-get -o Acquire::Retries=3 update -qq
# pull-lp-source gets a version the archive has since replaced
$sudo apt-get -o Acquire::Retries=3 install -y -qq dpkg-dev ubuntu-dev-tools >/dev/null

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
(cd "$work" && APPIMAGE_EXTRACT_AND_RUN=1 "$appimage" --appimage-extract >/dev/null)

# The stem splitter's graphics library (x86_64): the app does not start without it
[ "$(uname -m)" != x86_64 ] || [ -f "$work/squashfs-root/usr/lib/libwebgpu_dawn.so" ] ||
  { echo "libwebgpu_dawn.so is not in the AppImage" >&2; exit 1; }

# Which package each bundled library came from. What no package owns (the app itself, and Dawn, which came with ONNX
# Runtime) is not looked for. Files are matched by name, so only the system library folders count: the build machine
# may have other software with its own copies (Chrome, in /opt, on GitHub's runners)
find "$work/squashfs-root" -type f -name '*.so*' ! -name libwebgpu_dawn.so -printf '*/%f\n' | sort -u |
  xargs -r dpkg -S 2>/dev/null | grep -E ": (/usr)?/lib/$(uname -m)-linux-gnu/" | cut -d: -f1 | tr ',' '\n' | tr -d ' ' | sort -u |
  xargs -r dpkg-query -W -f='${source:Package} ${source:Version}\n' | sort -u > "$work/packages.txt"
grep -q '^ffmpeg ' "$work/packages.txt" || { echo "FFmpeg is not in the AppImage: were its GStreamer plugins installed?" >&2; exit 1; }

mkdir "$work/sources"
cp "$work/packages.txt" "$work/sources/"
cd "$work/sources"
while read -r package from; do
  apt-get source -qq --download-only --only-source "$package=$from" >/dev/null 2>&1 ||
    pull-lp-source --download-only "$package" "$from" >/dev/null
done < ../packages.txt
tar -cf "$out" .
echo "$(wc -l < packages.txt) source packages, $(du -h "$out" | cut -f1): $out"
