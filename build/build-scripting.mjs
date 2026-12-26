#!/usr/bin/env node
// Builds the Scripting version (the app's frontend inside the Scripting app on iOS) into dist/scripting/MajesticTab/,
// a script folder to copy into Scripting's scripts folder. See build/scripting/README.md.
// Needs npm ci in build/tauri, the wasm32-unknown-unknown Rust target, and zip, unzip and patch.
// With SCRIPTING_UPDATE_URL set it also writes MajesticTab.scripting, a package that Scripting updates from that
// address. SCRIPTING_BUILD_NUMBER is appended to the version, so each build of one app version is newer than the last.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = path.join(root, 'build/scripting');
const work = path.join(root, 'dist/scripting/work');
const out = path.join(root, 'dist/scripting/MajesticTab');
const WHEEL = {
    url: 'https://files.pythonhosted.org/packages/40/ac/38878fef46f9ce2cc4d624ac061f5bb5bb8ef98594fff96730d9947c3af0/tinygrad-0.11.0-py3-none-any.whl',
    sha256: 'b901d98880f04ad9f796734a013151ba851dbb9a340f1a516099adcd6fd3b3e3',
};
const run = (command, args, options = {}) => execFileSync(command, args, { cwd: root, stdio: 'inherit', ...options });

fs.rmSync(path.join(root, 'dist/scripting'), { recursive: true, force: true });
fs.mkdirSync(work, { recursive: true });
fs.cpSync(path.join(source, 'app'), out, { recursive: true });

const commit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
const stamp = commit + '-' + Date.now();   // a new build unpacks anew
const index = path.join(out, 'index.tsx');
const marked = /^const BUILD = .*$/m;
if (!marked.test(fs.readFileSync(index, 'utf8'))) throw new Error('index.tsx has no BUILD line');
fs.writeFileSync(index, fs.readFileSync(index, 'utf8').replace(marked, `const BUILD = "${stamp}"`));

const manifestFile = path.join(out, 'script.json');
const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
const { version } = JSON.parse(fs.readFileSync(path.join(root, 'build/tauri/src-tauri/tauri.conf.json'), 'utf8'));
const { SCRIPTING_UPDATE_URL: updateUrl, SCRIPTING_BUILD_NUMBER: buildNumber } = process.env;
manifest.version = buildNumber ? `${version}.${buildNumber}` : version;
// Only in the package: a folder copied by hand must not be replaced by an update
if (updateUrl) manifest.remoteResource = { url: updateUrl, autoUpdateInterval: 1800 };
fs.writeFileSync(manifestFile, JSON.stringify(manifest, null, 2) + '\n');

// The frontend, as the iOS app has it
const frontend = path.join(root, 'build/tauri/frontend-dist-scripting');
run('node', ['build/tauri/prepare-tauri-frontend.mjs', '--ios'], { env: { ...process.env, MAJESTICTAB_FRONTEND_DIR: frontend } });
run('zip', ['-qr', path.join(out, 'app.zip'), '.'], { cwd: frontend });

// The library reader, as WebAssembly
const crate = path.join(root, 'build/tauri/library-read');
const target = path.join(root, 'build/tauri/target');
run('cargo', ['rustc', '--release', '--lib', '--target', 'wasm32-unknown-unknown', '--crate-type', 'cdylib'],
    { cwd: crate, env: { ...process.env, CARGO_TARGET_DIR: target } });
fs.copyFileSync(path.join(target, 'wasm32-unknown-unknown/release/library_read.wasm'), path.join(out, 'library_read.wasm'));

// tinygrad, with the changes that let it run on an iPhone
const response = await fetch(WHEEL.url);
if (!response.ok) throw new Error(`tinygrad: the download answered ${response.status}`);
const wheel = Buffer.from(await response.arrayBuffer());
if (createHash('sha256').update(wheel).digest('hex') !== WHEEL.sha256) throw new Error('tinygrad: wrong checksum');
fs.writeFileSync(path.join(work, 'tinygrad.whl'), wheel);
run('unzip', ['-q', 'tinygrad.whl', 'tinygrad/*', '-x', 'tinygrad/viz/*'], { cwd: work });
run('patch', ['-p1', '--no-backup-if-mismatch', '-i', path.join(source, 'tinygrad-ios.patch')], { cwd: work });
fs.copyFileSync(path.join(root, 'src/licenses/tinygrad.txt'), path.join(work, 'tinygrad/LICENSE'));
run('zip', ['-qr', path.join(out, 'tinygrad.zip'), 'tinygrad'], { cwd: work });

fs.rmSync(work, { recursive: true, force: true });
// A .scripting package is a zip of the script's folder
if (updateUrl) run('zip', ['-qr', path.join(root, 'dist/scripting/MajesticTab.scripting'), '.'], { cwd: out });
console.log(`Scripting version: ${path.relative(root, out)}`);
