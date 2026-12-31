// Builds the page's WebAssembly module, src/mpak/pack.wasm: the .mpak code of the library-read crate (library-read/src/wasm.rs), which
// src/mpak/pack.js loads. Every target builds it from source (prepare-tauri-frontend.mjs and run_web.sh call this; the node tests build
// it through tests/helpers/packWasm.mjs); it is not committed. Run it again after changing the Rust.
//
//   node build/tauri/build-pack-wasm.mjs
//
// Needs cargo with the standard library for wasm32-unknown-unknown. With rustup the target is added when missing. A toolchain without
// rustup (the Flatpak SDK's) gets the standard library of its own version from static.rust-lang.org, checked against the hash
// published beside it.
//
// The output must be the same in F-Droid's build and ours, as it is inside the APK: only the crate's Cargo.lock, the toolchain and these
// flags go into it, and the checkout and Cargo's home are mapped to fixed names.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const TARGET = 'wasm32-unknown-unknown';
const here = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(here, '../..');
const crate = path.join(here, 'library-read');
const targetDir = path.join(here, 'target', 'pack-wasm');
export const PACK_WASM = path.join(rootDir, 'src', 'mpak', 'pack.wasm');

const rustc = (...args) => execFileSync('rustc', args, { cwd: crate, encoding: 'utf8' }).trim();
const hasTarget = () => existsSync(rustc('--print', 'target-libdir', '--target', TARGET));

/** The rustc flags that give the target's standard library, adding it first when the toolchain lacks it. */
async function standardLibrary() {
  // MAJESTICTAB_WASM_STD=download tries the path of a toolchain without rustup
  if (process.env.MAJESTICTAB_WASM_STD !== 'download') {
    if (hasTarget()) return [];
    try {
      execFileSync('rustup', ['target', 'add', TARGET], { cwd: crate, stdio: 'inherit' });
      if (hasTarget()) return [];
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
  }
  const version = rustc('--version').split(' ')[1];
  const name = `rust-std-${version}-${TARGET}`;
  const sysroot = path.join(targetDir, 'sysroot', version);
  if (!existsSync(path.join(sysroot, 'lib', 'rustlib', TARGET, 'lib'))) {
    const get = async (file) => {
      const response = await fetch(`https://static.rust-lang.org/dist/${file}`);
      if (!response.ok) throw new Error(`${file}: HTTP ${response.status}`);
      return Buffer.from(await response.arrayBuffer());
    };
    const archive = await get(`${name}.tar.gz`);
    const published = (await get(`${name}.tar.gz.sha256`)).toString('utf8').split(' ')[0];
    if (createHash('sha256').update(archive).digest('hex') !== published) throw new Error(`${name}.tar.gz does not match its published hash`);
    const unpacked = path.join(targetDir, 'download');
    await rm(unpacked, { recursive: true, force: true });
    await mkdir(unpacked, { recursive: true });
    await writeFile(path.join(unpacked, 'std.tar.gz'), archive);
    execFileSync('tar', ['-xzf', 'std.tar.gz'], { cwd: unpacked, stdio: 'inherit' });
    await mkdir(path.join(sysroot, 'lib', 'rustlib'), { recursive: true });
    renameSync(path.join(unpacked, name, `rust-std-${TARGET}`, 'lib', 'rustlib', TARGET), path.join(sysroot, 'lib', 'rustlib', TARGET));
    await rm(unpacked, { recursive: true, force: true });
  }
  return [`--sysroot=${sysroot}`];
}

export async function buildPackWasm() {
  const cargoHome = process.env.CARGO_HOME || path.join(os.homedir(), '.cargo');
  const flags = [
    `--remap-path-prefix=${rootDir}=/build`,
    `--remap-path-prefix=${cargoHome}=/cargo`,
    ...await standardLibrary(),
  ];
  // Flags meant for the app's own build (RUSTFLAGS) are not this module's
  const env = { ...process.env, CARGO_ENCODED_RUSTFLAGS: flags.join('\x1f') };
  delete env.RUSTFLAGS;
  delete env.CARGO_BUILD_TARGET;
  execFileSync('cargo', ['rustc', '--quiet', '--locked', '--profile', 'wasm', '--lib', '--crate-type', 'cdylib', '--target', TARGET,
    '--manifest-path', path.join(crate, 'Cargo.toml'), '--target-dir', targetDir], { cwd: crate, env, stdio: 'inherit' });
  const built = readFileSync(path.join(targetDir, TARGET, 'wasm', 'library_read.wasm'));
  if (!existsSync(PACK_WASM) || !readFileSync(PACK_WASM).equals(built)) {
    // Replaced whole: tests that run at the same time may be reading it
    const temporary = `${PACK_WASM}.${process.pid}`;
    writeFileSync(temporary, built);
    renameSync(temporary, PACK_WASM);
  }
  return PACK_WASM;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const file = await buildPackWasm();
  console.log(`Built ${path.relative(rootDir, file)} (${readFileSync(file).length} bytes)`);
}
