# Cloud library server

A server you host yourself that lets MajesticTab use a library without keeping it on the device. It speaks the
MajesticTab Library Protocol, version 1. The one here is a Google Apps Script web app over a folder in Google Drive.

Connect from Settings → Data management → Library folder → "Connect to your own server". The client is the
`library-server` crate (`build/tauri/src-tauri/library-server`, `cargo test` there), which the page's store
(`src/storage/httpLibraryStore.js`) asks through the app's commands; `src/storage/cloudMirror.js` keeps the local copy of
the JSON files. `tests/cloudLibrary.test.mjs` runs that client against this server's code. The user guide page is
`support/guide/pages/own-server.html`.

## Set up

1. Make a new Apps Script project and replace its code with `apps-script/Code.gs`.
2. Add the **Drive API** service (Services, the + button).
3. Set `LIBRARY_FOLDER_ID` to the last part of your library folder's address in Drive.
4. Choose the `setup` function and run it. Allow the access it asks for. It logs the key.
5. Deploy > New deployment > Web app, with **Execute as: Me** and **Who has access: Anyone**. Copy the address.

The address and the key are what a device needs to connect. **Anyone who has both can read and change your
library**, unless it is read-only (below). To disconnect every device, run `replaceKey`. To update the server, paste the new code and choose
Deploy > Manage deployments > edit > New version, which keeps the address.

The script can reach your whole Drive, as Apps Script has no narrower access that sees files added by other apps. It
touches only your library folder and a folder it makes, `MajesticTab server cache`.

## Read-only

Set `READ_ONLY` at the top of the script, then deploy a new version.

| `READ_ONLY` | No key | With the key |
|---|---|---|
| `'off'` (as shipped) | Refused | Read and change |
| `'without_key'` | Read | Read and change |
| `'always'` | Refused | Read |

With `'without_key'`, **anyone who has the address can read your whole library.** A wrong key is refused, not treated
as none. In the app, leave Key empty to connect without one, and use Change server to add it later.

The server refuses every change with the error `read_only`, and says in `hello` (`capabilities.write`) whether this
key can change anything. The app then hides what would write to the library, as it does over web access with Allow
changes off, and asks again when it comes back to the front. A server that says nothing takes changes. Changes made
straight in the Drive folder are not affected.

## What to expect

- Saving a file checks that it has not changed, but the check and the save are two steps in Drive. An edit made
  straight in the folder in that moment can be lost.
- A file replaced or deleted goes to Drive's trash or its revision history.
- A file's version is the SHA-256 Drive keeps of it, so the app knows a tab or PDF without downloading it. A server that
  says so in `hello` (`sha256Versions`) promises that a version of 64 hex digits is that of the file's bytes.
- The full file list follows Drive's list of changes, which can run a few seconds behind.
- A tab, pack or audio file replaced straight in the folder can take up to a minute to be read as the new one.
- Hidden files, names that other systems cannot hold, and Google documents are not part of the library.

## Tests

`node --test tests/cloudLibrary.test.mjs` runs the server against a pretend Drive (`tests/storage/fakeAppsScript.mjs`).
