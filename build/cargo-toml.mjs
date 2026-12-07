// Rewrites the crate's Cargo.toml for a channel and target: the lib crate types and the default features.
// Used by build-tauri.mjs, and run directly by the Flatpak manifest: node build/cargo-toml.mjs <channel> [target]
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cargoFeatures, channels } from './channels.mjs';

export function rewriteCargoToml(content, target, channel) {
  const crateTypes = target === 'android'
    ? 'crate-type = ["staticlib", "cdylib", "rlib"]'
    : 'crate-type = ["staticlib", "rlib"]';
  const pattern = /crate-type\s*=\s*\[.*?\]/;
  if (pattern.test(content)) {
    content = content.replace(pattern, crateTypes);
  }
  // Channel capabilities (self-update, google-auth) become the crate's default features.
  const defaultFeatures = `default = [${cargoFeatures(channel).map((feature) => `"${feature}"`).join(', ')}]`;
  content = content.replace(/^default\s*=\s*\[.*?\]$/m, defaultFeatures);
  // Drop the plugin crates the build never compiles, so the source tree can leave their directories out (F-Droid's
  // recipe removes them: its source scan rejects iOS crates without a lock and the Google Play services plugin).
  // Android has no use for the iOS and Apple plugins (every `tauri-plugin-ios-*` and `tauri-plugin-apple-*` crate, so a
  // new one is covered without touching this file); a channel without Google Drive has no use for google-auth.
  if (target === 'android') {
    content = content.replace(/^tauri-plugin-(?:ios|apple)-[a-z0-9-]+ = .*\r?\n/gm, '');
  }
  if (!channels[channel].capabilities.googleDrive) {
    content = content.replace(/^tauri-plugin-google-auth = .*\r?\n/m, '');
    // lib.rs still names the feature in cfg attributes, so keep it declared, with nothing behind it.
    content = content.replace(/^google-auth = \[.*?\]$/m, 'google-auth = []');
  }
  if (!channels[channel].capabilities.stemSplit) {
    // The separator comes from a git repository and brings a prebuilt library; a channel without it should not fetch either
    content = content.replace(/^(?:separator|fs4) = \{?.*optional = true.*\r?\n/gm, '');
    content = content.replace(/^stem-split = \[.*?\]$/m, 'stem-split = []');
  }
  return content;
}

/** A channel that compiles ONNX Runtime itself must not be able to download it: separator/Cargo.toml without that. */
export function rewriteSeparatorToml(content, channel) {
  if (!channels[channel].capabilities.ortFromSource) return content;
  return content.replace('"download-binaries", "tls-native", "copy-dylibs", ', '');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [channel, target = 'desktop'] = process.argv.slice(2);
  if (!channel) {
    console.error('Usage: node build/cargo-toml.mjs <channel> [target]');
    process.exit(1);
  }
  const cargoTomlPath = path.join(path.dirname(fileURLToPath(import.meta.url)), 'tauri', 'src-tauri', 'Cargo.toml');
  await writeFile(cargoTomlPath, rewriteCargoToml(await readFile(cargoTomlPath, 'utf8'), target, channel));
}
