# Licensing of Windows builds

MajesticTab's own source is licensed under the [Mozilla Public License 2.0](LICENSE).

Official Windows builds include the Steinberg ASIO SDK, used under the GNU General Public License, version 3. A Windows build with ASIO is therefore distributed as a whole under the GPLv3 (text in `src/licenses/gpl-3.0.txt`, installed as `LICENSE-GPL-3.0.txt`). Section 3.3 of the MPL allows this. The MPL-licensed files remain available under the MPL.

The source for each release is its tag in <https://github.com/cgarst/MajesticTab>. The ASIO SDK version it was built with, and its checksum, are in `build/asio-sdk.mjs`.

## A build without ASIO

`node build/build-tauri.mjs windows --no-asio` builds the app with WASAPI only. It contains no GPL code from the ASIO SDK and is distributed under the MPL 2.0.

## Other platforms

Builds for macOS, Linux, Android and iOS do not include ASIO.

ASIO is a registered trademark of Steinberg Media Technologies GmbH.
