# Plan: MajesticTab server container

Status, 2026-12-22: built, not committed (`build/tauri/server`, `src-tauri/web-core`). Where this plan and the decisions below differ, the decisions hold.

- No image is published. The repository has the Dockerfile and compose files, so whoever builds gets FFmpeg from Debian and we distribute none. CI builds the image and tests it without pushing.
- Cast video without a sign-in, on its own port under a random address while a cast runs: accepted.
- Casting is not labelled beta.
- `AGENTS.md` has a narrow exception for the server container.
- Sign-in over plain HTTP is allowed, for proxies that end HTTPS; `MT_HTTPS_ONLY` turns it off. `MT_TRUSTED_PROXY` was removed with the pause after wrong passwords (the pause on wrong pairing codes stays).
- Not checked: stem alignment in Safari, casting to a real TV, and the Linux desktop's own network (the cast test used a mock receiver on a Docker network).

Goal: a container that serves a library to browsers, the same way Remote access does, without the desktop app. It splits recordings into stems itself and lets a visiting browser cast to a TV. The desktop and mobile apps do not change how they split or cast.

## Who does what

| Part | Desktop and mobile apps (unchanged) | Container |
|---|---|---|
| Decode audio for a split | Webview | FFmpeg |
| Run the model | `separator` crate | `separator` crate |
| Encode stems to AAC | Webview | FFmpeg |
| Write stems to the library | `stemSplit.js` | Same code, run by the next connected browser |
| Draw and encode cast video and audio | The app | The visiting browser |
| Find the TV, serve the video to it | `cast.rs` | The server |

Not in the container: Jam hosting, headless Chromium, a virtual display, a second score renderer.

## Server core

Move `web_host.rs`, `web_tls.rs`, `provider_api.rs`, `library_folder::list_files` and `local_addresses` into a Tauri-free crate, as `library-read` is. The desktop app and a new server binary both use it. What differs stays with the host: where the frontend files come from, how changes are announced, and who handles splitting, casting and seed requests.

One endpoint says what the host can do (split, cast and how). The frontend shows controls from that.

The frontend files are built into the image. A browser gets empty seeds, so it starts with its own settings and recents.

## Configuration

| Setting | Meaning |
|---|---|
| `/library` volume | The library folder, same layout as the apps use |
| `/config` volume | Certificate, sessions, split model, unclaimed split results |
| `MT_PASSWORD`, `MT_PASSWORD_FILE` | Optional password (below) |
| `MT_ALLOW_CHANGES` | Off by default |
| `MT_HOSTNAMES` | Names the server answers to and puts in its certificate |
| `MT_TRUSTED_PROXY` | Address of a reverse proxy that ends HTTPS |

Networking changes needed: `host_allowed` takes only IP addresses, `localhost` and `.local` names today; the `Origin` check assumes the request's own scheme; the certificate lists the interface addresses, which in bridge mode are the container's.

A command lists and removes signed-in browsers, since there is no Settings screen for it. The server needs a health check.

## Sign-in

Every request needs a session, with the exceptions below. A session is the random token in an `HttpOnly` cookie that Remote access already uses.

**With a password set:**

- The sign-in page asks for the password instead of the pairing code. Nothing can turn authentication off.
- Changing the password ends every session: keep a salted hash of it with the sessions and clear them when it no longer matches. Compare hashes in constant time.
- No sign-in over plain HTTP. A reverse proxy that ends HTTPS must be named in `MT_TRUSTED_PROXY`; only then is its forwarded scheme and visitor address believed.
- Repeated failures slow down per visitor address. The current pause applies to everyone, so one guesser can lock the owner out.
- The password is never written to the log.

**Without a password:** the pairing code works as it does today and is printed to the log each time it changes.

**Reachable without a session:**

- The sign-in page and the home screen icons (`INSTALL_FILES`). Nothing from the library.
- The health check, which says only that the server is up.
- Cast video fetched by the TV, which cannot sign in. It is served as now, on its own port under a long random path, only while that cast runs. Anyone on the network who sees the address can watch or listen during the cast. Accepted only if the user confirms; casting cannot work without it.

## Splitting

1. A signed-in browser asks for a split. The server queues it, one at a time.
2. FFmpeg decodes the recording, `separator` splits it, FFmpeg writes the stems as AAC into a holding folder under `/config`.
3. The next connected browser adds them through the existing writer (`pathAddStems`), and the server removes the holding copy. This needs `MT_ALLOW_CHANGES`.

So only one thing writes `stems.json`. `splitRecording` has to be divided into a processing half and a saving half.

- Check free memory before starting. Keep the queue across restarts.
- A job either leaves a complete set in the holding folder or nothing.
- Remove unclaimed results after a set time, and results whose song or recording is gone.
- Two browsers must not both add the same result.

## Casting

The browser draws and encodes H.264 and AAC with the code in `src/cast/`. It sends segments to the server when asked, as the page does for `cast.rs` today, so `castFeed.js` needs a second transport.

- Browsers that cannot encode AAC (Firefox, any browser on desktop Linux) do not get Cast. `canRenderCast()` already hides it. Server-side AAC can be added if people ask.
- WebCodecs needs HTTPS.
- The tab stays open and the device awake while the TV plays. Show this, and stop the TV cleanly when the tab goes.
- TV discovery needs host networking, on Linux hosts.
- One cast at a time.

## Order

1. **Two checks, before any refactor.** Build `separator` for Linux and record time and peak memory for one song. Split a click track through FFmpeg and confirm the stems line up with the original in Chrome, Firefox and Safari.
2. **Library server,** with sign-in, published image, and tests run in CI against the built image.
3. **Splitting.**
4. **Casting,** labelled beta.

Supported on a local network or VPN. A password does not make it a hardened public service.

## To decide

- Shipping FFmpeg in the image. It only handles audio, so an LGPL build without `libx264` is enough. `build/AGENTS.md` keeps such encoders out of the app.
- `AGENTS.md` says there is no supported web version. A server image needs a stated exception.
- The unauthenticated cast video above.
