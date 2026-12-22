// Prints the user-facing release notes for the current app version from support/listing/changelogs/<version>.txt, the
// single source for every channel: Google Play, F-Droid, Flatpak, Microsoft Store, GitHub releases,
// and latest.json. Exits non-zero if the file is missing, still the placeholder, or
// over the Microsoft Store's 1500 character limit, so a release cannot go out without real notes.
//
// Play (fastlane) and F-Droid read fastlane/metadata/android/en-US/changelogs/<versionCode>.txt straight
// from the repo, so those files hold the Android lines of the canonical file, filtered as for `--platform android`.
// Without `--write` the script also fails if one is missing or out of date (run it after editing the notes).
// Usage: node build/release-notes.mjs [--write] [--platform <platform>] [version]   (default: tauri.conf.json version)
import { readFileSync, writeFileSync, existsSync, lstatSync, unlinkSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const write = args.includes('--write');

let platform = null;
let version = null;
for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === '--write') continue;
  if (arg === '--platform') {
    platform = args[++i] || null;
  } else if (arg.startsWith('--platform=')) {
    platform = arg.slice('--platform='.length) || null;
  } else if (!arg.startsWith('--')) {
    version = arg;
  }
}

version ||= JSON.parse(readFileSync(path.join(rootDir, 'build/tauri/src-tauri/tauri.conf.json'), 'utf8')).version;
const [major, minor, patch] = version.split('.').map(Number);
const rel = (file) => path.relative(rootDir, file);
const fail = (message) => { console.error(message); process.exit(1); };

const PLATFORM_ALIASES = {
  play: 'android',
  android: 'android',
  msstore: 'windows',
  windows: 'windows',
  'appstore-ios': 'ios',
  ios: 'ios',
  'appstore-mac': 'macos',
  mac: 'macos',
  macos: 'macos',
  flatpak: 'linux',
  linux: 'linux',
};

const PLATFORM_TERMS = {
  ios: /\b(?:iOS|iPad|iPadOS|iPhone)\b/i,
  macos: /\b(?:macOS|Mac|Gatekeeper)\b/i,
  android: /\b(?:Android|Google Play|F-Droid|Chromebook|ChromeOS|APK|AAB)\b/i,
  windows: /\b(?:Windows|Microsoft Store|MSIX|winget)\b/i,
  linux: /\b(?:Linux|Flatpak|Flathub|AppImage|Wayland|X11)\b/i,
};
const APPLE_TERMS = /\b(?:iCloud|App Store|TestFlight)\b/i;

// The names a line may list before its colon ("- Windows, iPhone and Android: ..."), by the platform they mean.
const PLATFORM_NAMES = {
  iphone: 'ios', ipad: 'ios', ios: 'ios', ipados: 'ios',
  mac: 'macos', macos: 'macos',
  android: 'android', windows: 'windows', linux: 'linux',
};

// Cuts a leading platform list down to the target's own names, so no store sees another platform's (Apple rejects
// notes that mention Android). A prefix holding anything else is left alone.
function trimPlatformPrefix(line, target) {
  const match = line.match(/^(- )([^:]+):/);
  if (!match) return line;
  const names = match[2].split(/,| and /).map((name) => name.trim()).filter(Boolean);
  if (!names.every((name) => Object.hasOwn(PLATFORM_NAMES, name.toLowerCase()))) return line;
  const own = names.filter((name) => PLATFORM_NAMES[name.toLowerCase()] === target);
  if (own.length === 0 || own.length === names.length) return line;
  const list = own.length === 1 ? own[0] : `${own.slice(0, -1).join(', ')} and ${own.at(-1)}`;
  return `${match[1]}${list}:${line.slice(match[0].length)}`;
}

function filterForPlatform(text, targetPlatform) {
  const target = PLATFORM_ALIASES[targetPlatform.toLowerCase()];
  if (!target) fail(`Unknown platform '${targetPlatform}'; expected one of: ${Object.keys(PLATFORM_ALIASES).join(', ')}`);

  const lines = text.split('\n').filter((line) => {
    const matched = Object.entries(PLATFORM_TERMS)
      .filter(([, re]) => re.test(line))
      .map(([name]) => name);
    if (matched.length > 0) return matched.includes(target);
    if (APPLE_TERMS.test(line)) return target === 'ios' || target === 'macos';
    return true;
  }).map((line) => trimPlatformPrefix(line, target))
    // Android named outside the prefix cannot be trimmed, so Apple's notes lose the whole line.
    .filter((line) => !((target === 'ios' || target === 'macos') && PLATFORM_TERMS.android.test(line)));

  return lines.length > 0 ? lines.join('\n') : '- Bug fixes and stability improvements';
}

const file = path.join(rootDir, 'support/listing/changelogs', `${version}.txt`);
const fastlaneDir = path.join(rootDir, 'fastlane/metadata/android/en-US/changelogs');
const versionCode = major * 1000000 + minor * 1000 + patch;
// The app's versionCode (Play), and F-Droid's per-ABI ones: 10 * versionCode + 1, 2 or 4 (fdroidAbis in build-tauri.mjs)
const fastlaneFiles = [versionCode, ...[1, 2, 4].map((digit) => versionCode * 10 + digit)].map((code) => path.join(fastlaneDir, `${code}.txt`));

if (!existsSync(file)) fail(`Missing release notes: ${rel(file)}`);
const notes = readFileSync(file, 'utf8').trim();
if (!notes || /^bug fixes and improvements\.?$/i.test(notes)) fail(`Release notes for ${version} are empty or still the placeholder: ${rel(file)}`);
if (notes.length > 1500) fail(`Release notes for ${version} are ${notes.length} characters; the Microsoft Store allows 1500.`);

const androidNotes = `${filterForPlatform(notes, 'android')}\n`;
// A symlink is never current: writing through one would overwrite the canonical notes.
const current = (copy) => { try { return lstatSync(copy).isFile() && readFileSync(copy, 'utf8').replace(/\r\n/g, '\n') === androidNotes; } catch { return false; } };
for (const copy of fastlaneFiles) {
  if (write && !current(copy)) {
    mkdirSync(fastlaneDir, { recursive: true });
    try { unlinkSync(copy); } catch {}
    writeFileSync(copy, androidNotes);
  }
  if (!current(copy)) fail(`${rel(copy)} must hold the Android lines of ${rel(file)}; run: node build/release-notes.mjs --write`);
}
console.log(platform ? filterForPlatform(notes, platform) : notes);
