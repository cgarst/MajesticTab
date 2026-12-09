// Fails a build if a channel contains something it must not (see the store builds plan, "Verification per channel").
// Usage: node build/verify-channel.mjs [channel] [frontendDir]   (checks build/tauri/frontend-dist, or frontendDir, and the Cargo default features)
// build-tauri.mjs also calls verifyChannel() before compiling, and again on the Android project after it is patched.

import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_CHANNEL, cargoFeatures, channels, isValidChannel, resolveChannel } from './channels.mjs';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const tauriDir = path.join(scriptDir, 'tauri');

async function sourceFiles(directory) {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== 'vendor') files.push(...await sourceFiles(entryPath));
    } else if (/\.(?:html|js|mjs)$/i.test(entry.name)) {
      files.push(entryPath);
    }
  }
  return files;
}

async function allRelativeFiles(directory, root = directory) {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...await allRelativeFiles(entryPath, root));
    } else {
      files.push(path.relative(root, entryPath).split(path.sep).join('/'));
    }
  }
  return files;
}

/**
 * @param {string} id channel id
 * @param {object} [options]
 * @param {string} [options.frontendDir] prepared frontend (default build/tauri/frontend-dist)
 * @param {string} [options.cargoToml] Cargo.toml as patched for this build
 * @param {string} [options.androidProject] generated Android project (checked after patching)
 * @param {boolean} [options.debugTools] whether devtools were requested
 * @returns {Promise<{errors: string[], warnings: string[]}>}
 */
export async function verifyChannel(id, options = {}) {
  const frontendDir = options.frontendDir ?? path.join(tauriDir, 'frontend-dist');
  const errors = [];
  const warnings = [];
  const expected = resolveChannel(id);
  const store = id !== DEFAULT_CHANNEL;

  // channel.json is exactly what build/channels.mjs says
  try {
    const actual = JSON.parse(await readFile(path.join(frontendDir, 'channel.json'), 'utf8'));
    if (JSON.stringify(actual) !== JSON.stringify(expected)) errors.push(`channel.json does not match the "${id}" definition in build/channels.mjs`);
  } catch {
    errors.push(`${frontendDir}/channel.json is missing or unreadable`);
  }

  // tests/ and tab fixtures never ship in the prepared frontend or Tauri bundle resources
  const shippedFiles = await allRelativeFiles(frontendDir).catch(() => []);
  const shippedTests = shippedFiles.filter((f) => f === 'tests' || f.startsWith('tests/') || /\.(?:gp|gp3|gp4|gp5|gpx|pdf)$/i.test(f));
  if (shippedTests.length) {
    errors.push(`test fixtures or tests/ shipped in frontend-dist: ${shippedTests.join(', ')}`);
  }
  try {
    const tauriConf = JSON.parse(await readFile(path.join(tauriDir, 'src-tauri', 'tauri.conf.json'), 'utf8'));
    if (tauriConf?.build?.frontendDist !== '../frontend-dist') {
      errors.push(`tauri.conf.json build.frontendDist is "${tauriConf?.build?.frontendDist}", expected "../frontend-dist"`);
    }
    if (tauriConf?.bundle?.resources) {
      errors.push('tauri.conf.json defines bundle.resources (only frontend-dist and icons may ship)');
    }
  } catch {
    errors.push('could not read src-tauri/tauri.conf.json');
  }

  const files = await sourceFiles(frontendDir).catch(() => []);
  const contents = new Map();
  for (const file of files) contents.set(path.relative(frontendDir, file), await readFile(file, 'utf8'));
  const containing = (needle) => [...contents].filter(([, text]) => text.includes(needle)).map(([name]) => name);

  // Rust features follow the channel
  if (options.cargoToml) {
    const toml = await readFile(options.cargoToml, 'utf8');
    const actual = /^default\s*=\s*\[(.*?)\]$/m.exec(toml)?.[1].split(',').map((f) => f.trim().replace(/"/g, '')).filter(Boolean) ?? null;
    if (!actual || actual.join() !== cargoFeatures(id).join()) errors.push(`Cargo default features are [${actual}] but the channel needs [${cargoFeatures(id)}]`);
  }

  // Android: no updater pieces when selfUpdate is off
  if (options.androidProject && !expected.selfUpdate) {
    const manifest = await readFile(path.join(options.androidProject, 'app', 'src', 'main', 'AndroidManifest.xml'), 'utf8');
    for (const marker of ['REQUEST_INSTALL_PACKAGES', 'updateprovider']) {
      if (manifest.includes(marker)) errors.push(`AndroidManifest.xml contains ${marker}`);
    }
    const activity = await readFile(path.join(options.androidProject, 'app', 'src', 'main', 'java', 'net', 'zathu', 'majestictab', 'MainActivity.kt'), 'utf8');
    if (activity.includes('AndroidUpdater')) errors.push('MainActivity.kt still registers AndroidUpdater');
  }

  // Store builds never ship devtools
  if (store && options.debugTools) errors.push('devtools (--debug-tools/--debug) are not allowed in store channels');

  return { errors, warnings };
}

export async function verifyOrExit(id, options) {
  const { errors, warnings } = await verifyChannel(id, options);
  for (const warning of warnings) console.warn(`[verify-channel:${id}] warning: ${warning}`);
  if (errors.length) {
    console.error(`[verify-channel:${id}] FAILED\n${errors.map((error) => `  - ${error}`).join('\n')}`);
    process.exit(1);
  }
  console.log(`[verify-channel:${id}] ok`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const id = process.argv[2] ?? DEFAULT_CHANNEL;
  if (!isValidChannel(id)) {
    console.error(`Unknown channel "${id}"`);
    process.exit(2);
  }
  await verifyOrExit(id, process.argv[3] ? { frontendDir: path.resolve(process.argv[3]) } : undefined);
}
