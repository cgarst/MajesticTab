// The Steinberg ASIO SDK, which the Windows build's ASIO support compiles against. It is fetched at one pinned version,
// never committed, and used under GPLv3 (LICENSING-WINDOWS.md). asio-sys would otherwise download whatever is current.
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

const VERSION = '2.3.5_2026-12-10';
const URL = `https://download.steinberg.net/sdk_downloads/ASIO-SDK_${VERSION}.zip`;
const SHA256 = 'ef5c3d2d6ce0ee83adfd90dad9fc1c77a7e0e82e46218312ff610919503d8da6';

/** Puts the SDK under `dir` and returns what Cargo needs in its environment to build with it. */
export async function asioEnv(dir) {
  const root = path.join(dir, VERSION);
  const sdk = path.join(root, 'ASIOSDK');
  if (!existsSync(path.join(sdk, 'LICENSE.txt'))) {
    console.log(`[asio-sdk] Downloading the ASIO SDK ${VERSION}`);
    await rm(root, { recursive: true, force: true });
    await mkdir(root, { recursive: true });
    const zip = path.join(root, 'sdk.zip');
    const response = await fetch(URL);
    if (!response.ok) throw new Error(`The ASIO SDK download failed: ${response.status}`);
    await writeFile(zip, Buffer.from(await response.arrayBuffer()));
    const found = createHash('sha256').update(await readFile(zip)).digest('hex');
    if (found !== SHA256) throw new Error(`The ASIO SDK has SHA-256 ${found}, not the pinned ${SHA256}`);
    // Windows' own tar reads zip files; the one in Git for Windows does not
    const tar = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe');
    if (spawnSync(tar, ['-xf', zip, '-C', root], { stdio: 'inherit' }).status !== 0) throw new Error('Could not unpack the ASIO SDK');
  }
  const clang = process.env.LIBCLANG_PATH ?? path.join(process.env.ProgramFiles ?? 'C:\\Program Files', 'LLVM', 'bin');
  if (!existsSync(path.join(clang, 'libclang.dll'))) {
    throw new Error('Building with ASIO needs libclang: install LLVM, set LIBCLANG_PATH, or pass --no-asio.');
  }
  const forward = sdk.replaceAll('\\', '/');
  // The SDK includes some of its own headers from its root, which asio-sys does not put on the include path
  const include = `-I"${forward}"`;
  return {
    CPAL_ASIO_DIR: sdk,
    LIBCLANG_PATH: clang,
    CL: [include, process.env.CL].filter(Boolean).join(' '),
    BINDGEN_EXTRA_CLANG_ARGS: [include, process.env.BINDGEN_EXTRA_CLANG_ARGS].filter(Boolean).join(' '),
  };
}
