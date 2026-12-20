// Which channels the current version is released to. A version listed in release-scope.json is a limited release
// (a hotfix for some channels): release.yml skips every other channel. A version that is not listed goes to all.
// Usage: node build/release-scope.mjs   (prints the outputs release.yml reads, as name=value lines)
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// The channels a limited release can name. The desktop, Play and Linux downloads only ship in a full release.
export const STORES = ['msstore', 'appstore-ios', 'appstore-mac'];
const CHANNELS = ['fdroid', ...STORES];

export function releaseScope(version, scopes) {
  if (!Object.hasOwn(scopes, version)) return { full: true, fdroid: true, stores: STORES };
  const channels = scopes[version];
  if (!Array.isArray(channels) || !channels.length || channels.some((c) => !CHANNELS.includes(c))) {
    throw new Error(`release-scope.json: ${version} must list one or more of ${CHANNELS.join(', ')}`);
  }
  return { full: false, fdroid: channels.includes('fdroid'), stores: STORES.filter((s) => channels.includes(s)) };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const json = (file) => JSON.parse(readFileSync(path.join(rootDir, file), 'utf8'));
  const scope = releaseScope(json('build/tauri/src-tauri/tauri.conf.json').version, json('build/release-scope.json'));
  console.log(`full=${scope.full}\nfdroid=${scope.fdroid}\nstores=${JSON.stringify(scope.stores)}`);
}
