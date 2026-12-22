// Distribution channels: the single source of truth for what each build ships.
// Mirrors the feature matrix in the store builds plan. `direct` is the current full-featured build.
//
// This is the store/distribution channel, not the CI release channel (MAJESTICTAB_CHANNEL, stable or
// nightly, written to build-info.js for the updater).

export const DEFAULT_CHANNEL = 'direct';

const FULL = {
  extensions: 'full', // 'full' | 'off'
  selfUpdate: true,
  loginEntry: true, // Open at login on Windows and macOS by a startup entry of the app's own
  // Splitting a recording into stems: Windows x64 (direct and Microsoft Store), macOS on Apple silicon (direct and Mac App Store), Linux
  // (Flatpak and AppImage, x86_64 and arm64), iOS
  // (built from source and the App Store) and Android arm64 and x86_64 (direct and Play). The targets are in
  // tauri/src-tauri/build.rs. The F-Droid channel (Android arm64 and x86_64) compiles ONNX Runtime itself (`ortFromSource`, build-ort.mjs),
  // because F-Droid does not take the prebuilt library, and downloads the model on first use like the other channels.
  // It also compiles Scanic, the page scanner, WASM included (`scanicFromSource`, tauri/build-scanic.mjs).
  stemSplit: false,
};

const STORE_BUILD = {
  selfUpdate: false,
};

// The Microsoft Store and Mac App Store packages may not write one: they use the system's login items (login_item.rs)
const STORE_LOGIN_ITEM = { loginEntry: false };

export const channels = {
  direct: {
    platforms: ['windows', 'macos', 'linux', 'android'],
    capabilities: { ...FULL, stemSplit: true },
  },
  play: {
    platforms: ['android'],
    capabilities: { ...FULL, ...STORE_BUILD, stemSplit: true },
  },
  // No Google Play services, no self-update. F-Droid builds it unsigned; the release workflow also signs it with the
  // release key for the GitHub release (and F-Droid's reproducible-build check).
  fdroid: {
    platforms: ['android'],
    capabilities: { ...FULL, selfUpdate: false, stemSplit: true, ortFromSource: true, scanicFromSource: true },
  },
  // What `node build/build-tauri.mjs ios` builds by default: an iOS app compiled from source for the builder's own device.
  // No self-update, because iOS builds are never published as downloads (only the App Store build is).
  'ios-source': {
    platforms: ['ios'],
    capabilities: { ...FULL, selfUpdate: false, stemSplit: true },
  },
  'appstore-ios': {
    platforms: ['ios'],
    capabilities: { ...FULL, ...STORE_BUILD, stemSplit: true },
  },
  'appstore-mac': {
    platforms: ['macos'],
    capabilities: { ...FULL, ...STORE_BUILD, ...STORE_LOGIN_ITEM, stemSplit: true },
  },
  flatpak: {
    platforms: ['linux'],
    capabilities: { ...FULL, selfUpdate: false, stemSplit: true },
  },
  // The AppImage download from the GitHub release: updates itself (tauri-plugin-updater replaces the file).
  appimage: {
    platforms: ['linux'],
    capabilities: { ...FULL, stemSplit: true },
  },
  msstore: {
    platforms: ['windows'],
    capabilities: { ...FULL, ...STORE_BUILD, ...STORE_LOGIN_ITEM, stemSplit: true },
  },
};

export function isValidChannel(id) {
  return Object.hasOwn(channels, id);
}

export function resolveChannel(id) {
  if (!isValidChannel(id)) throw new Error(`Unknown channel "${id}". Valid channels: ${Object.keys(channels).join(', ')}`);
  const { capabilities } = channels[id];
  return {
    channel: id,
    ...capabilities,
  };
}

/** Cargo features the channel builds with (build/tauri/src-tauri/Cargo.toml replaces its `default` with these). */
export function cargoFeatures(id) {
  const { selfUpdate, stemSplit, bundledModel, loginEntry } = channels[id].capabilities;
  return [
    ...(selfUpdate ? ['self-update'] : []),
    ...(stemSplit ? ['stem-split'] : []),
    ...(bundledModel ? ['bundled-model'] : []),
    ...(loginEntry ? ['login-entry'] : []),
  ];
}
