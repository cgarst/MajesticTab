import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { cp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { rewriteCargoToml, rewriteSeparatorToml } from './cargo-toml.mjs';
import { buildOrt } from './build-ort.mjs';
import { asioEnv } from './asio-sdk.mjs';
import { verifyOrExit } from './verify-channel.mjs';
import { fillManifest } from './flatpak-manifest.mjs';
import { playVersionCode } from './play-version-code.mjs';
import { DEFAULT_CHANNEL, cargoFeatures, channels, isValidChannel } from './channels.mjs';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(scriptDir, '..');
const tauriDir = path.join(scriptDir, 'tauri');
const distDir = path.join(rootDir, 'dist');
const target = process.argv[2];
const channelOption = process.argv.slice(3).find((option) => option.startsWith('--channel='));
const abiOption = process.argv.slice(3).find((option) => option.startsWith('--abi='));
const buildOptions = process.argv.slice(3).filter((option) => option !== channelOption && option !== abiOption);
// The Linux app is a Flatpak, which updates through its repo, so it defaults to the flatpak channel (no self-update).
const channel = channelOption ? channelOption.slice('--channel='.length) : target === 'ios' ? 'ios-source' : target === 'linux' ? 'flatpak' : DEFAULT_CHANNEL;
const channelCapabilities = isValidChannel(channel) ? channels[channel].capabilities : {};
const debugTools = buildOptions.includes('--debug-tools') || buildOptions.includes('--debug');
const macosX64 = buildOptions.includes('--x86_64');
const arm64Only = buildOptions.includes('--arm64');
const windowsArm64 = arm64Only && target === 'windows';
// ASIO is in every Windows build unless --no-asio asks for one that is MPL throughout (LICENSING-WINDOWS.md).
const asio = target === 'windows' && !buildOptions.includes('--no-asio');
const macosAppStore = buildOptions.includes('--appstore') || channel === 'appstore-mac';
// The fdroid channel builds one APK per ABI (F-Droid has no split support of its own: one Builds entry each). The digit
// is added to the versionCode (10 * versionCode + digit, F-Droid's VercodeOperation) so that on a device that runs
// several the highest wins: armeabi-v7a < arm64-v8a < x86 < x86_64.
const fdroidAbis = {
  'armeabi-v7a': { tauriTarget: 'armv7', versionDigit: 1 },
  'arm64-v8a': { tauriTarget: 'aarch64', versionDigit: 2 },
  x86_64: { tauriTarget: 'x86_64', versionDigit: 4 },
};
const abi = abiOption ? abiOption.slice('--abi='.length) : null;
const validTargets = ['windows', 'macos', 'linux', 'android', 'ios'];
async function loadEnvFiles() {
  const possiblePaths = [
    path.join(rootDir, '.env'),
    path.join(scriptDir, '.env'),
    path.join(tauriDir, '.env'),
  ];
  for (const envPath of possiblePaths) {
    try {
      const content = await readFile(envPath, 'utf8');
      for (const line of content.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const match = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(trimmed);
        if (match) {
          const key = match[1];
          let val = match[2].trim();
          if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
            val = val.slice(1, -1);
          }
          if (!process.env[key]) {
            process.env[key] = val;
          }
        }
      }
    } catch {}
  }
}

await loadEnvFiles();

const rustBin = path.join(process.env.HOME ?? '', '.cargo', 'bin');
const env = {
  ...process.env,
  CARGO_TARGET_DIR: path.join(tauriDir, 'target'),
  PATH: [rustBin, process.env.PATH].filter(Boolean).join(path.delimiter),
};

function fail(message) {
  console.error(message);
  process.exit(1);
}

if (!validTargets.includes(target)
  || !isValidChannel(channel)
  || !channels[channel].platforms.includes(target)
  || (buildOptions.includes('--appstore') && channelOption && channel !== 'appstore-mac')
  || buildOptions.some((option) => option !== '--debug-tools' && option !== '--debug' && option !== '--x86_64' && option !== '--arm64' && option !== '--appstore' && option !== '--no-asio' && option !== '--sync-only')
  || new Set(buildOptions).size !== buildOptions.length
  || (buildOptions.includes('--debug-tools') && buildOptions.includes('--debug'))
  || (debugTools && (target === 'android' || target === 'ios') && buildOptions.includes('--debug-tools'))
  || (macosX64 && target !== 'macos')
  || (buildOptions.includes('--no-asio') && target !== 'windows')
  || (buildOptions.includes('--sync-only') && target !== 'ios')
  || (arm64Only && target !== 'windows' && target !== 'android')
  // Play carries every ABI, and fdroid picks its one with --abi.
  || (arm64Only && target === 'android' && (channel === 'play' || channel === 'fdroid'))
  || (macosAppStore && (target !== 'macos' || macosX64))) {
  console.error(`Usage: node build/build-tauri.mjs [${validTargets.join('|')}] [--debug-tools|--debug] [--x86_64 (macos only)] [--arm64 (windows, or an arm64-only android APK; not play or fdroid)] [--no-asio (windows)] [--appstore (macos only, sandboxed Mac App Store build)] [--sync-only (ios: update gen/apple from the templates and stop)] [--channel=<${Object.keys(channels).join('|')}> (default ${DEFAULT_CHANNEL}; must match the target platform)]`);
  process.exit(2);
}

env.MAJESTICTAB_STORE_CHANNEL = channel;
if (target === 'macos') env.MAJESTICTAB_ARCH = macosX64 ? 'x86_64' : 'aarch64';

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: tauriDir,
    env,
    stdio: 'inherit',
    shell: process.platform === 'win32',
    ...options,
  });
  if (result.error) fail(result.error.message);
  if (result.status !== 0) process.exit(result.status ?? 1);
}

function requireHost(expected, name) {
  if (process.platform !== expected) {
    fail(`The ${name} target must be built on ${name}.`);
  }
}

// makeappx.exe and makepri.exe ship with the Windows SDK, which windows-latest runners include.
async function findWindowsSdkTool(exeName) {
  const binRoot = path.join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'Windows Kits', '10', 'bin');
  const versions = (await readdir(binRoot).catch(() => [])).filter((name) => /^10\./.test(name)).sort();
  for (const version of versions.reverse()) {
    const candidate = path.join(binRoot, version, 'x64', exeName);
    if (await stat(candidate).catch(() => null)) return candidate;
  }
  return fail(`${exeName} not found. Install the Windows 10/11 SDK.`);
}

async function findAndroidArtifact(directory, extension) {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const entry of entries) {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      const nested = await findAndroidArtifact(entryPath, extension);
      if (nested) return nested;
    } else if (entry.isFile() && entry.name.endsWith(extension)) {
      return entryPath;
    }
  }
  return null;
}

async function findIpa(directory) {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const entry of entries) {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      const nested = await findIpa(entryPath);
      if (nested) return nested;
    } else if (entry.isFile() && entry.name.endsWith('.ipa')) {
      return entryPath;
    }
  }
  return null;
}

async function findAppBundle(directory) {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const entry of entries) {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      if (entry.name.endsWith('.app')) {
        return entryPath;
      }
      const nested = await findAppBundle(entryPath);
      if (nested) return nested;
    }
  }
  return null;
}

async function packageAppToIpa(appPath, outIpaPath) {
  const tempPayloadDir = path.join(tauriDir, 'target', 'ipa-payload-temp');
  await rm(tempPayloadDir, { recursive: true, force: true });
  const payloadDir = path.join(tempPayloadDir, 'Payload');
  await mkdir(payloadDir, { recursive: true });
  await cp(appPath, path.join(payloadDir, path.basename(appPath)), { recursive: true });
  await rm(outIpaPath, { force: true });
  const zipResult = spawnSync('zip', ['-qr', outIpaPath, 'Payload'], {
    cwd: tempPayloadDir,
    stdio: 'inherit',
  });
  await rm(tempPayloadDir, { recursive: true, force: true });
  if (zipResult.error || zipResult.status !== 0) {
    fail('Failed to package .app bundle into .ipa archive.');
  }
}

async function ensureSwiftPublicCdecl() {
  spawnSync('cargo', ['fetch', '--manifest-path', path.join(tauriDir, 'src-tauri', 'Cargo.toml')], {
    stdio: 'ignore',
  });
  const homeDir = process.env.HOME || process.env.USERPROFILE || '';
  const cargoSrcDir = path.join(homeDir, '.cargo', 'registry', 'src');
  if (!(await stat(cargoSrcDir).catch(() => null))) return;

  async function patchDir(dir) {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const p = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await patchDir(p);
      } else if (entry.isFile() && (entry.name === 'Tauri.swift' || entry.name === 'OpenerPlugin.swift')) {
        try {
          const content = await readFile(p, 'utf8');
          const patched = content.replace(/@_cdecl\((.*?)\)\nfunc /g, '@_cdecl($1)\npublic func ');
          if (patched !== content) {
            await writeFile(p, patched, 'utf8');
            console.log(`[build-tauri] Patched Swift cdecl visibility in: ${p}`);
          }
        } catch {}
      }
    }
  }
  await patchDir(cargoSrcDir);
}

async function copyBundleArtifacts(bundleDir, extension) {
  const files = [];
  async function collect(directory) {
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const entryPath = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        await collect(entryPath);
      } else if (entry.isFile() && entry.name.endsWith(extension) && !entry.name.startsWith('rw.') && !entry.name.startsWith('.')) {
        files.push(entryPath);
      }
    }
  }
  await collect(bundleDir);
  if (files.length === 0) fail(`No ${extension} distributable was created.`);
  for (const file of files) {
    await cp(file, path.join(distDir, path.basename(file)));
  }
}

if (target === 'windows') requireHost('win32', 'Windows');
if (target === 'macos' || target === 'ios') requireHost('darwin', target === 'ios' ? 'iOS' : 'macOS');
if (target === 'linux') requireHost('linux', 'Linux');

await mkdir(distDir, { recursive: true });
// The SDK and what Cargo needs to build against it, and the license files an ASIO build must carry
const asioFeature = asio ? ['--features', 'asio'] : [];
const asioLicenses = asio ? {
  [path.join(rootDir, 'LICENSING-WINDOWS.md')]: 'LICENSING-WINDOWS.md',
  [path.join(rootDir, 'src', 'licenses', 'gpl-3.0.txt')]: 'LICENSE-GPL-3.0.txt',
} : {};
if (asio) Object.assign(env, await asioEnv(path.join(tauriDir, 'target', 'asio-sdk')).catch((error) => fail(error.message)));
const packageManifest = JSON.parse(await readFile(path.join(tauriDir, 'package.json'), 'utf8'));
const requiredPackages = { ...packageManifest.dependencies, ...packageManifest.devDependencies };
const installedVersions = await Promise.all(Object.entries(requiredPackages).map(async ([name, version]) => {
  const packagePath = path.join(tauriDir, 'node_modules', name, 'package.json');
  try {
    const installedPackage = JSON.parse(await readFile(packagePath, 'utf8'));
    return installedPackage.version === version;
  } catch {
    return false;
  }
}));
if (installedVersions.some((installed) => !installed)) {
  run('npm', ['ci']);
}
// tauri.conf.json is the only place the release version is set; everything else derives from it.
const appVersion = JSON.parse(await readFile(path.join(tauriDir, 'src-tauri', 'tauri.conf.json'), 'utf8')).version;

if (abi && !(channel === 'fdroid' && abi in fdroidAbis)) {
  fail(`--abi is only for the fdroid channel, with one of: ${Object.keys(fdroidAbis).join(', ')}.`);
}
if (channel === 'fdroid' && target === 'android' && !abi) {
  fail(`The fdroid channel builds one APK per ABI: pass --abi=${Object.keys(fdroidAbis).join('|')}.`);
}

// Tauri derives the Android versionCode from the version (major * 1000000 + minor * 1000 + patch). F-Droid reads it
// with a regex and cannot run that formula, so tauri.android.conf.json carries it literally; keep it in step here.
const [major, minor, patch] = appVersion.split('.').map(Number);
const expectedVersionCode = major * 1_000_000 + minor * 1_000 + patch;
if (target === 'android') {
  const androidConf = JSON.parse(await readFile(path.join(tauriDir, 'src-tauri', 'tauri.android.conf.json'), 'utf8'));
  if (androidConf.bundle?.android?.versionCode !== expectedVersionCode) {
    fail(`tauri.android.conf.json bundle.android.versionCode is ${androidConf.bundle?.android?.versionCode}, but version ${appVersion} needs ${expectedVersionCode}.`);
  }
}

// App Store Connect wants a new CFBundleVersion for every upload of the same version. It is the version unless IOS_BUILD_NUMBER
// (a plain integer such as 2, raised for each upload of this version) says otherwise. APPSTORE_BUILD_NUMBER sets it for both the iOS
// and the Mac App Store build (CI passes the run number); IOS_BUILD_NUMBER is the older iOS-only name.
const appStoreBuildNumber = (process.env.APPSTORE_BUILD_NUMBER || process.env.IOS_BUILD_NUMBER || '').trim();
if (appStoreBuildNumber && !/^[1-9]\d{0,8}$/.test(appStoreBuildNumber)) fail(`The App Store build number must be a plain integer, got "${appStoreBuildNumber}".`);
const iosBuildNumber = appStoreBuildNumber || appVersion;

async function readVersioned(file) {
  return (await readFile(file, 'utf8')).replaceAll('__APP_VERSION__', appVersion).replaceAll('__BUILD_NUMBER__', iosBuildNumber);
}

// ONNX Runtime's WebGPU backend loads these at run time. The build leaves links to its download cache in the release
// folder; the package is given real copies from a folder of their own, and the release folder keeps real copies too,
// so the next build finds them whether or not it compiles ONNX Runtime again. Returns `[staged path, file name]` pairs.
async function stageStemSplitLibraries(releaseDir) {
  const staging = path.join(tauriDir, 'target', 'stem-split-libraries');
  await mkdir(staging, { recursive: true });
  const libraries = [];
  for (const name of ['dxcompiler.dll', 'webgpu_dawn.dll']) {
    const built = path.join(releaseDir, name);
    const staged = path.join(staging, name);
    const bytes = await readFile(built).catch(() => null);
    if (!bytes) fail(`The stem splitter's ${name} is missing from ${releaseDir}. Delete the ort-sys folders in ${path.join(releaseDir, 'build')} and build again.`);
    await writeFile(staged, bytes);
    await rm(built, { force: true });
    await writeFile(built, bytes);
    libraries.push([staged, name]);
  }
  return libraries;
}

async function ensureCrateTypeForTarget(currentTarget) {
  const cargoTomlPath = path.join(tauriDir, 'src-tauri', 'Cargo.toml');
  let content = await readFile(cargoTomlPath, 'utf8');
  const originalContent = content;
  content = rewriteCargoToml(content, currentTarget, channel);
  if (content !== originalContent) {
    await writeFile(cargoTomlPath, content);
    // Restore the committed Cargo.toml so builds don't leave the tree dirty.
    process.on('exit', () => writeFileSync(cargoTomlPath, originalContent));
  }
  const separatorTomlPath = path.join(tauriDir, 'src-tauri', 'separator', 'Cargo.toml');
  const separatorToml = await readFile(separatorTomlPath, 'utf8');
  const rewritten = rewriteSeparatorToml(separatorToml, channel);
  if (rewritten !== separatorToml) {
    await writeFile(separatorTomlPath, rewritten);
    process.on('exit', () => writeFileSync(separatorTomlPath, separatorToml));
  }
}

// The separation model as separator/src/model.rs names it, checked, for channels that put it in the package.
async function separationModel() {
  const source = await readFile(path.join(tauriDir, 'src-tauri', 'separator', 'src', 'model.rs'), 'utf8');
  const constant = source.slice(source.indexOf('pub const MODEL'));
  const field = (name) => new RegExp(`${name}: "?([^",\\n]+)"?,`).exec(constant)?.[1];
  const [url, file, size, sha256] = ['url', 'file', 'size', 'sha256'].map(field);
  if (!url || !file || !size || !sha256) fail('Could not read the model from separator/src/model.rs.');
  const cached = path.join(tauriDir, 'target', 'model', file);
  const matches = async () => {
    const data = await readFile(cached).catch(() => null);
    return data?.length === Number(size.replaceAll('_', '')) && createHash('sha256').update(data).digest('hex') === sha256;
  };
  if (!(await matches())) {
    await mkdir(path.dirname(cached), { recursive: true });
    run('curl', ['-sSfL', '--retry', '3', '-o', cached, url]);
    if (!(await matches())) fail(`The downloaded ${file} does not have the size and checksum in separator/src/model.rs.`);
  }
  return { path: cached, file };
}

if (channel === 'fdroid') {
  // build-info.js is embedded in the native library, so F-Droid's rebuild (no CI variables) only matches the APK
  // we publish if it records the same channel and build id the release workflow passes, and no git commit.
  env.MAJESTICTAB_CHANNEL ||= 'stable';
  env.MAJESTICTAB_BUILD_ID ||= `v${appVersion}`;
}

run('npm', [
  'run',
  'prepare:frontend',
  ...(target === 'android' ? ['--', '--android'] : []),
  ...(target === 'ios' ? ['--', '--ios'] : []),
]);
run('node', ['generate-icons.mjs', target]);
await ensureCrateTypeForTarget(target);
await verifyOrExit(channel, { cargoToml: path.join(tauriDir, 'src-tauri', 'Cargo.toml'), debugTools });

if (target === 'android') {
  const javaHome = process.env.JAVA_HOME;
  if (!javaHome || !(await stat(javaHome).catch(() => null))) {
    fail('Android builds require JAVA_HOME pointing to JDK 17-26. JDK 17 is recommended.');
  }
  const javaExecutable = path.join(javaHome, 'bin', process.platform === 'win32' ? 'java.exe' : 'java');
  const javaResult = spawnSync(javaExecutable, ['-version'], { encoding: 'utf8' });
  const javaOutput = `${javaResult.stdout ?? ''}\n${javaResult.stderr ?? ''}`;
  const javaVersion = /(?:openjdk|java)(?: version)?\s+"?(\d+)/i.exec(javaOutput);
  const javaMajor = javaVersion ? Number(javaVersion[1]) : null;
  if (javaResult.error || javaResult.status !== 0 || javaMajor === null) {
    fail(`Could not determine the JDK version at JAVA_HOME: ${javaHome}`);
  }
  if (javaMajor < 17 || javaMajor > 26) {
    fail(`Android builds require JDK 17-26 for this Gradle/Android Gradle Plugin setup; found JDK ${javaMajor} at ${javaHome}. Install/select JDK 17 and set JAVA_HOME to it.`);
  }

  const androidSdk = process.env.ANDROID_HOME ?? process.env.ANDROID_SDK_ROOT;
  let androidNdk = process.env.NDK_HOME ?? process.env.ANDROID_NDK_HOME;
  if (!androidSdk || !(await stat(androidSdk).catch(() => null))) {
    fail('Android builds require ANDROID_HOME or ANDROID_SDK_ROOT pointing to the Android SDK.');
  }
  if (!androidNdk || !(await stat(androidNdk).catch(() => null))) {
    const ndkRoot = path.join(androidSdk, 'ndk');
    try {
      const versions = (await readdir(ndkRoot)).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
      if (versions.length > 0) {
        androidNdk = path.join(ndkRoot, versions[versions.length - 1]);
      }
    } catch {}
  }
  if (!androidNdk || !(await stat(androidNdk).catch(() => null))) {
    fail('Install the Android NDK (Side by side) and set NDK_HOME to its installed directory.');
  }
  env.ANDROID_HOME = androidSdk;
  env.ANDROID_SDK_ROOT = androidSdk;
  env.NDK_HOME = androidNdk;
  env.JAVA_HOME = javaHome;
  if (channel === 'fdroid') {
    // F-Droid rebuilds this channel from source and compares it with the APK we publish, byte for byte. rustc and clang
    // embed absolute paths (the checkout and the cargo registry, which differ between CI runners and F-Droid's
    // /home/vagrant), so both are mapped to fixed names.
    const cargoHome = process.env.CARGO_HOME || path.join(process.env.HOME ?? '', '.cargo');
    const prefixMaps = [[rootDir, '/build'], [cargoHome, '/cargo']];
    env.RUSTFLAGS = [env.RUSTFLAGS, ...prefixMaps.map(([from, to]) => `--remap-path-prefix=${from}=${to}`)].filter(Boolean).join(' ');
    env.CFLAGS = [env.CFLAGS, ...prefixMaps.map(([from, to]) => `-ffile-prefix-map=${from}=${to}`)].filter(Boolean).join(' ');
  }
  env.PATH = [
    path.join(androidSdk, 'cmdline-tools', 'latest', 'bin'),
    path.join(androidSdk, 'platform-tools'),
    path.join(javaHome, 'bin'),
    env.PATH,
  ].join(path.delimiter);
  const sdkmanager = path.join(androidSdk, 'cmdline-tools', 'latest', 'bin', process.platform === 'win32' ? 'sdkmanager.bat' : 'sdkmanager');
  // F-Droid's build server provides the SDK and NDK without the command-line tools, and nothing here runs sdkmanager.
  if (channel !== 'fdroid' && !(await stat(sdkmanager).catch(() => null))) {
    fail('Install Android SDK Command-line Tools in Android Studio (SDK Manager).');
  }
  const androidProject = path.join(tauriDir, 'src-tauri', 'gen', 'android');
  const androidPackageDir = path.join(androidProject, 'app', 'src', 'main', 'java', 'net', 'zathu', 'majestictab');
  // A project generated under the old identifier must be regenerated.
  if (!(await stat(androidPackageDir).catch(() => null))) {
    await rm(androidProject, { recursive: true, force: true });
    run('npm', ['run', 'tauri', '--', 'android', 'init', '--ci']);
  }
  // `android init` only copies icons once, so refresh them on every build.
  const androidRes = path.join(androidProject, 'app', 'src', 'main', 'res');
  for (const entry of await readdir(androidRes)) {
    if (entry.startsWith('mipmap-')) await rm(path.join(androidRes, entry), { recursive: true, force: true });
  }
  await rm(path.join(androidRes, 'drawable-v24', 'ic_launcher_foreground.xml'), { force: true });
  await rm(path.join(androidRes, 'drawable', 'ic_launcher_background.xml'), { force: true });
  await cp(path.join(tauriDir, 'src-tauri', 'icons', 'android'), androidRes, { recursive: true });
  // 32-bit ARM cannot split: the fdroid channel's package for it leaves out the service, its permission and the model.
  const splitsHere = Boolean(channelCapabilities.stemSplit) && abi !== 'armeabi-v7a';
  let mainActivity = await readFile(path.join(tauriDir, 'android-MainActivity.kt'), 'utf8');
  if (!channelCapabilities.selfUpdate) {
    mainActivity = mainActivity.replace(/[ \t]*\/\/ @selfUpdate:begin[^\n]*\n[\s\S]*?\/\/ @selfUpdate:end[^\n]*\n?/, '');
  }
  if (!splitsHere) {
    mainActivity = mainActivity.replace(/[ \t]*\/\/ @stemSplit:begin[^\n]*\n[\s\S]*?\/\/ @stemSplit:end[^\n]*\n\n?/, '');
  }
  await writeFile(path.join(androidPackageDir, 'MainActivity.kt'), mainActivity);
  // Splitting a recording into stems runs in a service of its own, on 64-bit devices (src/stem_split.rs).
  const stemServiceFile = path.join(androidPackageDir, 'StemService.kt');
  if (splitsHere) {
    await cp(path.join(tauriDir, 'android-StemService.kt'), stemServiceFile);
  } else {
    await rm(stemServiceFile, { force: true });
  }
  // Tauri already declares a plain FileProvider, and Android keys providers by class name, so the update provider needs
  // its own subclass or the installer's URI grant is resolved against the wrong provider and denied.
  const updateProviderFile = path.join(androidPackageDir, 'UpdateFileProvider.kt');
  if (channelCapabilities.selfUpdate) {
    await writeFile(updateProviderFile, 'package net.zathu.majestictab\n\nclass UpdateFileProvider : androidx.core.content.FileProvider()\n');
  } else {
    await rm(updateProviderFile, { force: true });
  }
  // The library folder in the Files app (read-only): a DocumentsProvider the page configures through the AndroidLibraryFiles bridge.
  await cp(path.join(tauriDir, 'android-LibraryDocumentsProvider.kt'), path.join(androidPackageDir, 'LibraryDocumentsProvider.kt'));
  // The fold of a foldable phone, for the reader's tabletop and book layouts (src/foldState.js). It uses Jetpack
  // WindowManager, which the generated app module does not list, so the dependencies are added here (once).
  await cp(path.join(tauriDir, 'android-FoldMonitor.kt'), path.join(androidPackageDir, 'FoldMonitor.kt'));
  const appGradlePath = path.join(androidProject, 'app', 'build.gradle.kts');
  let appGradle = await readFile(appGradlePath, 'utf8');
  if (!appGradle.includes('androidx.window:window:')) {
    appGradle = appGradle.replace(/^dependencies \{\r?\n/m, (head) => `${head}    implementation("androidx.window:window:1.4.0")\n    implementation("androidx.window:window-java:1.4.0")\n`);
  }
  // `android init` writes the minimum version once, so a project from an earlier build keeps the old one.
  const { minSdkVersion } = JSON.parse(await readFile(path.join(tauriDir, 'src-tauri', 'tauri.android.conf.json'), 'utf8')).bundle.android;
  appGradle = appGradle.replace(/minSdk = \d+/, `minSdk = ${minSdkVersion}`);
  await writeFile(appGradlePath, appGradle);
  // Foreground service for long-running sync, backup/restore, and stem splitting progress notifications.
  await cp(path.join(tauriDir, 'android-BackgroundTaskService.kt'), path.join(androidPackageDir, 'BackgroundTaskService.kt'));
  // Media entry (notification, lock screen and headset buttons) for the sound the page plays.
  await cp(path.join(tauriDir, 'android-MediaPlaybackService.kt'), path.join(androidPackageDir, 'MediaPlaybackService.kt'));
  // Jam mode and Cast: LAN sockets plus mDNS discovery (multicast) for finding hosts and TVs (Android 17 asks the user for
  // ACCESS_LOCAL_NETWORK before an app that targets it may reach the local network); tuner: microphone.
  const manifestPath = path.join(androidProject, 'app', 'src', 'main', 'AndroidManifest.xml');
  let manifest = await readFile(manifestPath, 'utf8');
  for (const permission of [
    'ACCESS_NETWORK_STATE',
    'ACCESS_WIFI_STATE',
    'CHANGE_WIFI_MULTICAST_STATE',
    'ACCESS_LOCAL_NETWORK',
    'RECORD_AUDIO',
    'MODIFY_AUDIO_SETTINGS',
    'POST_NOTIFICATIONS',
    'FOREGROUND_SERVICE',
    'FOREGROUND_SERVICE_DATA_SYNC',
    'FOREGROUND_SERVICE_MEDIA_PLAYBACK',
    'WAKE_LOCK',
  ]) {
    const tag = `<uses-permission android:name="android.permission.${permission}" />`;
    if (!manifest.includes(tag)) {
      manifest = manifest.replace('<uses-permission android:name="android.permission.INTERNET" />', `<uses-permission android:name="android.permission.INTERNET" />\n    ${tag}`);
    }
  }
  const mediaProcessingTag = '<uses-permission android:name="android.permission.FOREGROUND_SERVICE_MEDIA_PROCESSING" />';
  manifest = manifest.replace(new RegExp(`[ \\t]*${mediaProcessingTag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\n?`), '');
  if (splitsHere) {
    manifest = manifest.replace('<uses-permission android:name="android.permission.INTERNET" />', `<uses-permission android:name="android.permission.INTERNET" />\n    ${mediaProcessingTag}`);
  }
  // Android TV: Play hides apps from devices lacking a *required* feature, and the permissions above imply microphone
  // and wifi as required (TVs often have neither a mic nor wifi). Touchscreen is required unless declared otherwise.
  const leanbackTag = '<uses-feature android:name="android.software.leanback" android:required="false" />';
  if (!manifest.includes('android:name="android.software.leanback"')) {
    manifest = manifest.replace('<application', `${leanbackTag}\n\n    <application`);
  }
  const tvFeatures = ['touchscreen', 'microphone', 'wifi']
    .filter((name) => !manifest.includes(`android:name="android.hardware.${name}"`))
    .map((name) => `<uses-feature android:name="android.hardware.${name}" android:required="false" />`);
  if (tvFeatures.length) manifest = manifest.replace(leanbackTag, `${leanbackTag}\n    ${tvFeatures.join('\n    ')}`);
  const launcherCategory = '<category android:name="android.intent.category.LAUNCHER" />';
  const leanbackCategory = '<category android:name="android.intent.category.LEANBACK_LAUNCHER" />';
  if (!manifest.includes(leanbackCategory)) {
    manifest = manifest.replace(launcherCategory, `${launcherCategory}\n                ${leanbackCategory}`);
  }
  if (!manifest.includes('android:banner=')) {
    manifest = manifest.replace('<application\n', '<application\n        android:banner="@drawable/tv_banner"\n');
  }
  await mkdir(path.join(androidRes, 'drawable-xhdpi'), { recursive: true });
  await cp(path.join(tauriDir, 'android-tv-banner.png'), path.join(androidRes, 'drawable-xhdpi', 'tv_banner.png'));
  // Launch window: the default theme is light, so the system splash and the window before the page paints were white
  // for about half a second before the dark app. Paint both with the app's default dark ground (the in-app boot screen
  // draws the logo) and leave the system splash icon empty so only one logo is ever shown.
  const launchTheme = `<resources>
    <!-- Base application theme. Generated by build/build-tauri.mjs. -->
    <style name="Theme.majestictab" parent="Theme.Material3.DayNight.NoActionBar">
        <item name="android:windowBackground">@color/launch_ground</item>
        <item name="android:windowSplashScreenBackground">@color/launch_ground</item>
        <item name="android:windowSplashScreenAnimatedIcon">@android:color/transparent</item>
        <item name="android:statusBarColor">@color/launch_ground</item>
        <item name="android:navigationBarColor">@color/launch_ground</item>
    </style>
</resources>
`;
  await writeFile(path.join(androidRes, 'values', 'themes.xml'), launchTheme);
  await writeFile(path.join(androidRes, 'values-night', 'themes.xml'), launchTheme);
  await writeFile(path.join(androidRes, 'values', 'launch_colors.xml'), '<?xml version="1.0" encoding="utf-8"?>\n<resources>\n    <color name="launch_ground">#111724</color>\n</resources>\n');
  // In-app updates install the downloaded APK, which needs the install permission and a FileProvider for the cache folder.
  // Channels without selfUpdate (play, fdroid) get neither, and any left over from an earlier build is removed.
  const installTag = '<uses-permission android:name="android.permission.REQUEST_INSTALL_PACKAGES" />';
  // The update provider is always dropped here and re-added below, so a manifest from an earlier build is refreshed.
  manifest = manifest.replace(/[ \t]*<provider\s+android:name="[^"]*"\s+android:authorities="[^"]*updateprovider"[\s\S]*?<\/provider>\s*/, '');
  if (!channelCapabilities.selfUpdate) {
    manifest = manifest.replace(new RegExp(`[ \\t]*${installTag}\\n?`), '');
  } else if (!manifest.includes(installTag)) {
    manifest = manifest.replace('<uses-permission android:name="android.permission.INTERNET" />', `<uses-permission android:name="android.permission.INTERNET" />\n    ${installTag}`);
  }
  if (channelCapabilities.selfUpdate && !manifest.includes('.updateprovider')) {
    const provider = `<provider
            android:name=".UpdateFileProvider"
            android:authorities="\${applicationId}.updateprovider"
            android:exported="false"
            android:grantUriPermissions="true">
            <meta-data android:name="android.support.FILE_PROVIDER_PATHS" android:resource="@xml/majestictab_update_paths" />
        </provider>
    `;
    manifest = manifest.replace('</application>', `${provider}</application>`);
  }
  // The stem splitter's service, dropped and re-added like the providers.
  manifest = manifest.replace(/[ \t]*<service\s+android:name="\.StemService"[^>]*\/>\n?/, '');
  if (splitsHere) {
    manifest = manifest.replace('</application>', '    <service android:name=".StemService" android:exported="false" android:process=":split" />\n    </application>');
  }
  // Background task foreground service for sync, backup/restore, and stem splitting progress notifications.
  manifest = manifest.replace(/[ \t]*<service\s+android:name="\.BackgroundTaskService"[^>]*\/>\n?/, '');
  const bgServiceTypes = splitsHere ? 'dataSync|mediaProcessing' : 'dataSync';
  manifest = manifest.replace('</application>', `    <service android:name=".BackgroundTaskService" android:exported="false" android:foregroundServiceType="${bgServiceTypes}" />\n    </application>`);
  // Media entry service (dropped and re-added like the other services).
  manifest = manifest.replace(/[ \t]*<service\s+android:name="\.MediaPlaybackService"[^>]*\/>\n?/, '');
  manifest = manifest.replace('</application>', '    <service android:name=".MediaPlaybackService" android:exported="false" android:foregroundServiceType="mediaPlayback" />\n    </application>');
  // The documents provider is dropped and re-added like the update provider, so a manifest from an earlier build is refreshed.
  manifest = manifest.replace(/[ \t]*<provider\s+android:name="\.LibraryDocumentsProvider"[\s\S]*?<\/provider>\s*/, '');
  manifest = manifest.replace('</application>', `<provider
            android:name=".LibraryDocumentsProvider"
            android:authorities="\${applicationId}.library"
            android:exported="true"
            android:grantUriPermissions="true"
            android:permission="android.permission.MANAGE_DOCUMENTS">
            <intent-filter>
                <action android:name="android.content.action.DOCUMENTS_PROVIDER" />
            </intent-filter>
        </provider>
    </application>`);
  // The view filters are dropped and re-added like the providers. Chrome, Drive and most file managers do not know .mpak
  // and hand it over as application/octet-stream with a URI that need not name the file, so that type is listed too;
  // MainActivity ignores anything that turns out not to be a pack.
  manifest = manifest.replace(/\s*<intent-filter>(?:(?!<\/intent-filter>)[\s\S])*?android:(?:scheme="majestictab"|scheme="content")[\s\S]*?<\/intent-filter>/g, '');
  const viewFilters = `
            <intent-filter>
                <action android:name="android.intent.action.VIEW" />
                <category android:name="android.intent.category.DEFAULT" />
                <category android:name="android.intent.category.BROWSABLE" />
                <data android:scheme="majestictab" />
            </intent-filter>
            <intent-filter>
                <action android:name="android.intent.action.VIEW" />
                <category android:name="android.intent.category.DEFAULT" />
                <category android:name="android.intent.category.BROWSABLE" />
                <data android:scheme="content" />
                <data android:scheme="file" />
                <data android:mimeType="application/x-majestictab-song" />
                <data android:mimeType="application/vnd.mpak+zip" />
                <data android:mimeType="application/octet-stream" />
            </intent-filter>
            <intent-filter>
                <action android:name="android.intent.action.VIEW" />
                <category android:name="android.intent.category.DEFAULT" />
                <category android:name="android.intent.category.BROWSABLE" />
                <data android:scheme="content" />
                <data android:scheme="file" />
                <data android:host="*" />
                <data android:mimeType="*/*" />
                <data android:pathPattern=".*\\.mpak" />
            </intent-filter>
        `;
  // Tauri's own file-association filter lists a pathPattern but no host, which Android ignores, so it matches only the type
  // application/x-guitar-pro, and file managers and Drive give a .gp3 as octet-stream or another type. These match by
  // name (VIEW, needs a host) and take a shared generic file (SEND); MainActivity refuses what it cannot read.
  manifest = manifest.replace(/\s*<!-- majestictab-open-generic -->[\s\S]*?<!-- \/majestictab-open-generic -->/g, '');
  const gpPaths = ['gp', 'gp3', 'gp4', 'gp5', 'gpx'].flatMap((e) => [e, e.toUpperCase()])
    .map((e) => `                <data android:pathPattern=".*\\.${e}" />`).join('\n');
  const genericFilters = `
            <!-- majestictab-open-generic -->
            <intent-filter>
                <action android:name="android.intent.action.VIEW" />
                <category android:name="android.intent.category.DEFAULT" />
                <category android:name="android.intent.category.BROWSABLE" />
                <data android:scheme="content" />
                <data android:scheme="file" />
                <data android:host="*" />
                <data android:mimeType="*/*" />
${gpPaths}
            </intent-filter>
            <intent-filter>
                <action android:name="android.intent.action.SEND" />
                <action android:name="android.intent.action.SEND_MULTIPLE" />
                <category android:name="android.intent.category.DEFAULT" />
                <data android:mimeType="application/octet-stream" />
            </intent-filter>
            <intent-filter>
                <action android:name="android.intent.action.VIEW" />
                <category android:name="android.intent.category.DEFAULT" />
                <category android:name="android.intent.category.BROWSABLE" />
                <data android:scheme="content" />
                <data android:scheme="file" />
                <data android:mimeType="audio/*" />
            </intent-filter>
            <intent-filter>
                <action android:name="android.intent.action.SEND" />
                <action android:name="android.intent.action.SEND_MULTIPLE" />
                <category android:name="android.intent.category.DEFAULT" />
                <data android:mimeType="audio/*" />
            </intent-filter>
            <!-- /majestictab-open-generic -->
        `;
  manifest = manifest.replace('</activity>', `${viewFilters}${genericFilters}</activity>`);
  await writeFile(manifestPath, manifest);
  // `tauri android build` rewrites these from the plugins compiled in, so ones left by an earlier build are dropped
  // here and the finished project is verified again after the build.
  await rm(path.join(androidProject, 'tauri.settings.gradle'), { force: true });
  await rm(path.join(androidProject, 'app', 'tauri.build.gradle.kts'), { force: true });
  await verifyOrExit(channel, { androidProject });
  if (channelCapabilities.selfUpdate) {
    await mkdir(path.join(androidRes, 'xml'), { recursive: true });
    await writeFile(
      path.join(androidRes, 'xml', 'majestictab_update_paths.xml'),
      '<?xml version="1.0" encoding="utf-8"?>\n<paths>\n    <cache-path name="updates" path="updates/" />\n</paths>\n',
    );
  } else {
    await rm(path.join(androidRes, 'xml', 'majestictab_update_paths.xml'), { force: true });
  }
  const keystore = process.env.ANDROID_KEYSTORE_FILE;
  const keystorePassword = process.env.ANDROID_KEYSTORE_PASSWORD;
  const keyAlias = process.env.ANDROID_KEY_ALIAS;
  const keyPassword = process.env.ANDROID_KEY_PASSWORD ?? keystorePassword;
  // F-Droid has no keystore and signs the APK with its own key, so its build comes out unsigned. With the release
  // keystore set (the GitHub release build) the fdroid channel is signed like the others.
  // `--debug` forces a local debuggable build (dist/MajesticTab-android-debug.apk, WebView attachable over CDP) even
  // when the keystore is configured. CI never passes it.
  const signRelease = Boolean(keystore) && !buildOptions.includes('--debug');
  if (signRelease && (!keystorePassword || !keyAlias)) {
    fail('ANDROID_KEYSTORE_FILE requires ANDROID_KEYSTORE_PASSWORD and ANDROID_KEY_ALIAS.');
  }
  // Google Play only accepts an AAB, so the play channel also bundles one beside the APK.
  // The play channel carries arm64, armv7 and x86_64 (emulators, ChromeOS, x86 tablets) in one APK and AAB. The fdroid
  // channel builds one ABI per run (--abi), with its own versionCode.
  const abiConfig = abi ? fdroidAbis[abi] : null;
  // `--arm64` is the local scripts' shortcut: one ABI, for the phone or tablet being installed to.
  const androidTargets = abiConfig ? [abiConfig.tauriTarget] : arm64Only ? ['aarch64'] : ['aarch64', 'armv7', 'x86_64'];
  // The play channel has its own versionCode so betas and releases of one version can all be uploaded (build/play-version-code.mjs).
  const androidVersionCode = abiConfig
    ? expectedVersionCode * 10 + abiConfig.versionDigit
    : channel === 'play'
      ? playVersionCode(expectedVersionCode, process.env.PLAY_BUILD_SLOT)
      : null;
  const versionCodeArgs = androidVersionCode
    ? ['--config', JSON.stringify({ bundle: { android: { versionCode: androidVersionCode } } })]
    : [];
  const buildAab = channel === 'play';
  // Without a keystore the fdroid channel builds an unsigned release (not the debug build used for local runs).
  const unsignedRelease = channel === 'fdroid' && !signRelease;
  if (buildAab && !signRelease) {
    fail('The play channel requires ANDROID_KEYSTORE_FILE, ANDROID_KEYSTORE_PASSWORD and ANDROID_KEY_ALIAS to sign the AAB.');
  }
  const outputsDir = path.join(androidProject, 'app', 'build', 'outputs');
  await rm(path.join(outputsDir, 'apk'), { recursive: true, force: true });
  await rm(path.join(outputsDir, 'bundle'), { recursive: true, force: true });
  const modelAssets = path.join(androidProject, 'app', 'src', 'main', 'assets');
  // One left by an earlier build must not ride along
  for (const name of await readdir(modelAssets).catch(() => [])) {
    if (name.endsWith('.onnx')) await rm(path.join(modelAssets, name));
  }
  if (splitsHere && channelCapabilities.bundledModel) {
    const model = await separationModel();
    await mkdir(modelAssets, { recursive: true });
    await cp(model.path, path.join(modelAssets, model.file));
  }
  if (splitsHere && channelCapabilities.ortFromSource) {
    env.ORT_LIB_PATH = await buildOrt({ abi, sdk: androidSdk, ndk: env.NDK_HOME });
  }
  run('npm', ['run', 'tauri', '--', 'android', 'build', '--apk', ...(buildAab ? ['--aab'] : []), ...(signRelease || unsignedRelease ? [] : ['--debug']), ...versionCodeArgs, '--target', ...androidTargets]);
  await verifyOrExit(channel, { androidProject });
  const apk = await findAndroidArtifact(path.join(outputsDir, 'apk'), '.apk');
  if (!apk) fail('Tauri completed without producing an Android APK.');
  if (signRelease) {
    const buildToolsRoot = path.join(androidSdk, 'build-tools');
    const versions = (await readdir(buildToolsRoot)).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    const buildTools = path.join(buildToolsRoot, versions[versions.length - 1]);
    const ext = process.platform === 'win32' ? '.bat' : '';
    const aligned = path.join(distDir, 'MajesticTab-android-aligned.apk');
    // The fdroid channel (no Google Play services, no self-update) is the GitHub release's libre APK.
    const signed = path.join(distDir, channel === 'fdroid' ? `MajesticTab-android-libre-no-update-${abi}.apk` : 'MajesticTab-android.apk');
    run(path.join(buildTools, 'zipalign' + (process.platform === 'win32' ? '.exe' : '')), ['-f', '-p', '4', apk, aligned], { shell: false });
    // apksigner is a .bat on Windows, so it needs the shell, which splits an unquoted path at its spaces.
    const quote = (value) => (process.platform === 'win32' ? `"${value}"` : value);
    run(quote(path.join(buildTools, 'apksigner' + ext)), [
      // Keep zipalign's layout: apksigner would otherwise realign the entries, and F-Droid's reproducible-build check
      // (apksigcopier) could no longer copy the signature onto its own unsigned build.
      'sign', '--alignment-preserved', '--ks', quote(keystore), '--ks-key-alias', quote(keyAlias),
      '--ks-pass', 'env:ANDROID_KEYSTORE_PASSWORD', '--key-pass', 'env:ANDROID_KEY_PASSWORD',
      '--out', quote(signed), quote(aligned),
    ], { env: { ...env, ANDROID_KEYSTORE_PASSWORD: keystorePassword, ANDROID_KEY_PASSWORD: keyPassword } });
    await rm(aligned, { force: true });
    await rm(signed + '.idsig', { force: true });
    if (buildAab) {
      const aab = await findAndroidArtifact(path.join(outputsDir, 'bundle'), '.aab');
      if (!aab) fail('Tauri completed without producing an Android App Bundle.');
      const signedAab = path.join(distDir, 'MajesticTab-android.aab');
      await cp(aab, signedAab);
      // Play's "native debug symbols" upload: the unstripped libraries, laid out by ABI.
      const symbolsStage = path.join(tauriDir, 'target', 'android-symbols');
      await rm(symbolsStage, { recursive: true, force: true });
      for (const [triple, abi] of [['aarch64-linux-android', 'arm64-v8a'], ['armv7-linux-androideabi', 'armeabi-v7a'], ['x86_64-linux-android', 'x86_64']]) {
        await mkdir(path.join(symbolsStage, abi), { recursive: true });
        await cp(path.join(tauriDir, 'target', triple, 'release', 'libmajestictab_lib.so'), path.join(symbolsStage, abi, 'libmajestictab_lib.so'));
      }
      const symbolsZip = path.join(distDir, 'MajesticTab-android-symbols.zip');
      await rm(symbolsZip, { force: true });
      run('zip', ['-r', '-q', symbolsZip, 'arm64-v8a', 'armeabi-v7a', 'x86_64'], { cwd: symbolsStage });
      // Play wants a jarsigner signature (the upload key); apksigner only handles APKs.
      run(path.join(javaHome, 'bin', 'jarsigner' + (process.platform === 'win32' ? '.exe' : '')), [
        '-keystore', keystore, '-storepass:env', 'ANDROID_KEYSTORE_PASSWORD', '-keypass:env', 'ANDROID_KEY_PASSWORD',
        '-sigalg', 'SHA256withRSA', '-digestalg', 'SHA-256', signedAab, keyAlias,
      ], { shell: false, env: { ...env, ANDROID_KEYSTORE_PASSWORD: keystorePassword, ANDROID_KEY_PASSWORD: keyPassword } });
    }
  } else {
    await mkdir(distDir, { recursive: true });
    await cp(apk, path.join(distDir, unsignedRelease ? 'MajesticTab-android-unsigned.apk' : 'MajesticTab-android-debug.apk'));
  }
} else if (target === 'ios') {
  await ensureSwiftPublicCdecl();
  const iosProject = path.join(tauriDir, 'src-tauri', 'gen', 'apple');
  const iosSources = path.join(iosProject, 'Sources');
  if (!(await stat(iosSources).catch(() => null))) {
    run('npm', ['run', 'tauri', '--', 'ios', 'init', '--ci']);
  }
  // Sync version-controlled iOS configuration and manifest templates
  const templateProjectYml = path.join(tauriDir, 'ios-project.yml');
  // Manual signing (CI) takes a provisioning profile for each target. Tauri knows only the app's, IOS_MOBILE_PROVISION, so the
  // share extension's is set on its target here and the export is run below.
  const appProfile = (process.env.IOS_MOBILE_PROVISION || '').trim();
  const shareProfile = (process.env.IOS_SHARE_MOBILE_PROVISION || '').trim();
  if (appProfile && !shareProfile) fail('IOS_MOBILE_PROVISION needs IOS_SHARE_MOBILE_PROVISION too (the share extension\'s profile, base64).');
  const profileUuid = (base64) => Buffer.from(base64, 'base64').toString('latin1').match(/<key>UUID<\/key>\s*<string>([^<]+)<\/string>/)?.[1]
    ?? fail('A provisioning profile in the environment is not a .mobileprovision file.');
  let projectYml = await readVersioned(path.join(tauriDir, 'ios-project.yml'));
  if (appProfile) {
    const uuid = profileUuid(shareProfile);
    for (const dir of ['Library/MobileDevice/Provisioning Profiles', 'Library/Developer/Xcode/UserData/Provisioning Profiles']) {
      await mkdir(path.join(homedir(), dir), { recursive: true });
      await writeFile(path.join(homedir(), dir, `${uuid}.mobileprovision`), Buffer.from(shareProfile, 'base64'));
    }
    const marker = '        PRODUCT_NAME: ShareExtension\n';
    if (!projectYml.includes(marker)) fail('ios-project.yml no longer has the share extension\'s PRODUCT_NAME line.');
    projectYml = projectYml.replace(marker, `${marker}        CODE_SIGN_STYLE: Manual
        CODE_SIGN_IDENTITY: Apple Distribution
        DEVELOPMENT_TEAM: ${process.env.APPLE_DEVELOPMENT_TEAM}
        PROVISIONING_PROFILE_SPECIFIER: ${uuid}
`);
  }
  await writeFile(path.join(iosProject, 'project.yml'), projectYml);
  const templateInfoPlist = path.join(tauriDir, 'ios-Info.plist');
  if (await stat(templateInfoPlist).catch(() => null)) {
    await writeFile(path.join(iosProject, 'majestictab_iOS', 'Info.plist'), await readVersioned(templateInfoPlist));
  }
  // Launch screen in the default theme's ground (#111724, the same as Android's launch_ground), not the system white/black, so the launch does not flash before the boot screen
  const templateLaunchScreen = path.join(tauriDir, 'ios-LaunchScreen.storyboard');
  if (await stat(templateLaunchScreen).catch(() => null)) {
    await cp(templateLaunchScreen, path.join(iosProject, 'LaunchScreen.storyboard'));
  }
  const templatePrivacyManifest = path.join(tauriDir, 'ios-PrivacyInfo.xcprivacy');
  if (await stat(templatePrivacyManifest).catch(() => null)) {
    await cp(templatePrivacyManifest, path.join(iosProject, 'majestictab_iOS', 'PrivacyInfo.xcprivacy'));
  }
  // The share extension's sources; xcodegen writes its Info.plist and entitlements beside them
  await cp(path.join(tauriDir, 'ios-share-extension'), path.join(iosProject, 'ShareExtension'), { recursive: true });
  run('xcodegen', ['generate'], { cwd: iosProject });
  // Refresh iOS AppIcon assets from src-tauri/icons/ios
  const iosAppIcon = path.join(iosProject, 'Assets.xcassets', 'AppIcon.appiconset');
  if (await stat(iosAppIcon).catch(() => null)) {
    // Replaced whole: Contents.json lists the light, dark and tinted images, and leftovers would be unassigned.
    await rm(iosAppIcon, { recursive: true, force: true });
    await cp(path.join(tauriDir, 'src-tauri', 'icons', 'ios'), iosAppIcon, { recursive: true });
  }
  // for `tauri ios dev` and a direct `tauri ios build`, which read gen/apple as it is
  if (buildOptions.includes('--sync-only')) process.exit(0);
  const buildArgs = ['run', 'tauri', '--', 'ios', 'build', '--target', 'aarch64', '--ci'];
  if (debugTools) {
    buildArgs.push('--debug');
  }
  // Tauri rewrites CFBundleVersion to the app version after the build unless bundle.iOS.bundleVersion says otherwise.
  if (appStoreBuildNumber) {
    const iosBuildConfig = path.join(tauriDir, 'target', 'ios-build-number-config.json');
    await mkdir(path.dirname(iosBuildConfig), { recursive: true });
    await writeFile(iosBuildConfig, JSON.stringify({ bundle: { iOS: { bundleVersion: appStoreBuildNumber } } }));
    buildArgs.push('--config', iosBuildConfig);
  }
  // IOS_EXPORT_METHOD=app-store-connect gives the .ipa that fastlane's `ios beta` lane uploads. It signs with Xcode's automatic signing
  // for the team in APPLE_DEVELOPMENT_TEAM (an Apple Distribution certificate and the App Store profile are made on demand). CI has no cloud signing, so it sets
  // IOS_CERTIFICATE, IOS_CERTIFICATE_PASSWORD and IOS_MOBILE_PROVISION (base64 .p12 and .mobileprovision), which Tauri installs and signs with.
  if (process.env.IOS_SIGNING_IDENTITY || process.env.IOS_EXPORT_METHOD) {
    buildArgs.push('--export-method', process.env.IOS_EXPORT_METHOD || 'debugging');
  } else {
    buildArgs.push('--no-sign');
  }
  if (appProfile) buildArgs.push('--archive-only');
  run('npm', buildArgs);

  const exportDir = path.join(iosProject, 'build', 'arm64');
  if (appProfile) {
    const exportOptions = path.join(tauriDir, 'target', 'ios-export-options.plist');
    await mkdir(path.dirname(exportOptions), { recursive: true });
    await writeFile(exportOptions, `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>method</key><string>${process.env.IOS_EXPORT_METHOD || 'debugging'}</string>
  <key>signingStyle</key><string>manual</string>
  <key>signingCertificate</key><string>Apple Distribution</string>
  <key>teamID</key><string>${process.env.APPLE_DEVELOPMENT_TEAM}</string>
  <key>provisioningProfiles</key><dict>
    <key>net.zathu.majestictab</key><string>${profileUuid(appProfile)}</string>
    <key>net.zathu.majestictab.share</key><string>${profileUuid(shareProfile)}</string>
  </dict>
</dict></plist>
`);
    await rm(exportDir, { recursive: true, force: true });
    run('xcodebuild', ['-exportArchive', '-archivePath', path.join(iosProject, 'build', 'majestictab_iOS.xcarchive'),
      '-exportPath', exportDir, '-exportOptionsPlist', exportOptions]);
  }

  const ipa = (appProfile ? await findIpa(exportDir) : await findIpa(path.join(tauriDir, 'src-tauri', 'gen', 'apple')))
    || (await findIpa(path.join(tauriDir, 'target')));
  if (ipa) {
    await cp(ipa, path.join(distDir, 'MajesticTab-ios.ipa'));
  } else {
    const appBundle = (await findAppBundle(path.join(tauriDir, 'src-tauri', 'gen', 'apple')))
      || (await findAppBundle(path.join(tauriDir, 'target')));
    if (appBundle) {
      await packageAppToIpa(appBundle, path.join(distDir, 'MajesticTab-ios.ipa'));
    } else {
      fail('Tauri completed without producing an iOS IPA or .app bundle.');
    }
  }
} else if (target === 'linux' && channel !== 'appimage') {
  for (const command of ['flatpak-builder', 'flatpak']) {
    const result = spawnSync(command, ['--version'], { env, stdio: 'ignore' });
    if (result.error) fail(`The Linux target requires ${command}.`);
  }
  // The app is compiled inside the Flatpak build itself (the GNOME SDK, with network access for npm and Cargo).
  // The manifest gets this build's channel and CI values, and sits beside its source files.
  const flatpakDir = path.join(tauriDir, 'flatpak');
  const manifestPath = path.join(flatpakDir, 'manifest.local.yml');
  await writeFile(manifestPath, fillManifest(await readFile(path.join(flatpakDir, 'manifest.yml'), 'utf8'), {
    channel,
    ciChannel: env.MAJESTICTAB_CHANNEL,
    buildId: env.MAJESTICTAB_BUILD_ID,
    debugTools,
  }));
  process.on('exit', () => rmSync(manifestPath, { force: true }));
  // Two branches of the one app id: alpha builds go to `alpha`, everything else (releases, local builds) to `stable`.
  // The Zathu Flatpak repo imports the bundle onto the branch it was built with.
  const flatpakBranch = env.MAJESTICTAB_CHANNEL === 'alpha' ? 'alpha' : 'stable';
  const repoDir = path.join(tauriDir, 'target', 'flatpak-repo');
  const buildDir = path.join(tauriDir, 'target', 'flatpak-build');
  const flatpakCacheDir = path.join(rootDir, '.flatpak-builder');
  // Clear any cached Flatpak build/repo directories to avoid stale artifacts
  await rm(repoDir, { recursive: true, force: true });
  await rm(buildDir, { recursive: true, force: true });
  await rm(flatpakCacheDir, { recursive: true, force: true });
  run('flatpak-builder', [
    '--force-clean',
    '--disable-cache',
    '--user',
    '--install-deps-from=flathub',
    `--default-branch=${flatpakBranch}`,
    `--repo=${repoDir}`,
    buildDir,
    manifestPath,
  ], { cwd: rootDir });
  run('flatpak', [
    'build-bundle',
    repoDir,
    path.join(distDir, `MajesticTab-${process.arch === 'arm64' ? 'aarch64' : 'x86_64'}.flatpak`),
    'net.zathu.majestictab',
    flatpakBranch,
  ], { cwd: rootDir });
  // The same /app files as a plain archive, for packagers that download a prebuilt app (the bundle cannot be unpacked
  // that way). Built against the manifest's GNOME runtime, so it needs that runtime to run.
  run('tar', [
    '-czf',
    path.join(distDir, `MajesticTab-${process.arch === 'arm64' ? 'aarch64' : 'x86_64'}.tar.gz`),
    '-C',
    path.join(buildDir, 'files'),
    'bin',
    // The stem splitter's graphics library (flatpak/manifest.yml)
    ...(process.arch === 'x64' ? ['lib'] : []),
    'share',
  ], { cwd: rootDir });
} else if (target === 'windows' && channel === 'msstore') {
  // The Store signs MSIX packages itself, so this one is left unsigned. The identity values come from
  // Partner Center (Product identity) and must match it exactly.
  const identity = {
    IDENTITY_NAME: process.env.MSSTORE_IDENTITY_NAME,
    PUBLISHER: process.env.MSSTORE_PUBLISHER,
    PUBLISHER_DISPLAY_NAME: process.env.MSSTORE_PUBLISHER_DISPLAY_NAME,
  };
  const missing = Object.entries(identity).filter(([, value]) => !value).map(([key]) => `MSSTORE_${key}`);
  if (missing.length > 0) fail(`The msstore channel needs ${missing.join(', ')} (Partner Center, Product identity).`);
  const makeappx = await findWindowsSdkTool('makeappx.exe');
  const makepri = await findWindowsSdkTool('makepri.exe');
  const version = appVersion;
  if (!/^\d+\.\d+\.\d+$/.test(version)) fail(`Cannot make an MSIX version from "${version}".`);
  const arch = windowsArm64 ? 'arm64' : 'x64';
  run('npm', ['run', 'tauri', '--', 'build', '--no-bundle', ...asioFeature, ...(windowsArm64 ? ['--target', 'aarch64-pc-windows-msvc'] : [])]);
  const releaseDir = windowsArm64
    ? path.join(tauriDir, 'target', 'aarch64-pc-windows-msvc', 'release')
    : path.join(tauriDir, 'target', 'release');

  const layout = path.join(tauriDir, 'target', `msix-layout-${arch}`);
  await rm(layout, { recursive: true, force: true });
  await mkdir(path.join(layout, 'Assets'), { recursive: true });
  await cp(path.join(releaseDir, 'majestictab.exe'), path.join(layout, 'majestictab.exe'));
  if (!windowsArm64 && channelCapabilities.stemSplit) {
    for (const [staged, name] of await stageStemSplitLibraries(releaseDir)) await cp(staged, path.join(layout, name));
  }
  for (const [source, name] of Object.entries(asioLicenses)) await cp(source, path.join(layout, name));
  const iconDir = path.join(tauriDir, 'src-tauri', 'icons', 'windows');
  for (const [size, name] of [[44, 'Square44x44Logo'], [50, 'StoreLogo'], [150, 'Square150x150Logo']]) {
    await cp(path.join(iconDir, `${size}x${size}.png`), path.join(layout, 'Assets', `${name}.png`));
  }
  // Target-size and unplated variants (dark + light taskbar) keep Windows from drawing the accent-color plate.
  for (const size of [16, 24, 32, 48, 256]) {
    for (const suffix of ['', '_altform-unplated', '_altform-lightunplated']) {
      await cp(path.join(iconDir, `${size}x${size}.png`), path.join(layout, 'Assets', `Square44x44Logo.targetsize-${size}${suffix}.png`));
    }
  }
  // The Store requires a four-part version whose last part is 0.
  const tokens = { ...identity, VERSION: `${version}.0`, ARCH: arch };
  const manifest = (await readFile(path.join(tauriDir, 'msix', 'AppxManifest.xml'), 'utf8'))
    .replace(/\{\{(\w+)\}\}/g, (_, key) => String(tokens[key]).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;'));
  const manifestPath = path.join(layout, 'AppxManifest.xml');
  await writeFile(manifestPath, manifest);
  // Windows only resolves targetsize / altform-unplated asset qualifiers when indexed in resources.pri.
  const priConfig = path.join(tauriDir, 'target', `msix-priconfig-${arch}.xml`);
  run(makepri, ['createconfig', '/cf', priConfig, '/dq', 'en-US', '/pv', '10.0.0', '/o'], { shell: false });
  run(makepri, ['new', '/pr', layout, '/cf', priConfig, '/mn', manifestPath, '/of', path.join(layout, 'resources.pri'), '/o'], { shell: false });
  const msix = path.join(distDir, windowsArm64 ? 'MajesticTab-msstore-arm64.msix' : 'MajesticTab-msstore.msix');
  await rm(msix, { force: true });
  run(makeappx, ['pack', '/o', '/d', layout, '/p', msix], { shell: false });
} else {
  // Signed update bundles (.sig plus .app.tar.gz on macOS) are only produced when the updater
  // signing key is available, so local builds without it still work.
  // The public key comes from TAURI_UPDATER_PUBKEY and is merged over the placeholder in tauri.conf.json.
  const updaterPubkey = macosAppStore || !channelCapabilities.selfUpdate ? '' : (process.env.TAURI_UPDATER_PUBKEY ?? '').trim();
  const signUpdates = Boolean(process.env.TAURI_SIGNING_PRIVATE_KEY || process.env.TAURI_SIGNING_PRIVATE_KEY_PATH)
    && updaterPubkey !== '';
  if (!macosAppStore && channelCapabilities.selfUpdate && (process.env.TAURI_SIGNING_PRIVATE_KEY || process.env.TAURI_SIGNING_PRIVATE_KEY_PATH) && !updaterPubkey) {
    console.warn('[build-tauri] Skipping update bundles: TAURI_UPDATER_PUBKEY is not set.');
  }
  const bundles = macosAppStore ? ['app'] : target === 'macos' ? ['dmg', 'app'] : target === 'linux' ? ['appimage'] : ['nsis'];
  const buildEnv = target === 'macos' ? { ...env, CI: 'true' } : { ...env };
  // The AppImage bundler has to find the stem splitter's libwebgpu_dawn.so, which the build leaves in the release folder,
  // to copy it in: it looks from the app's place in the AppDir.
  if (target === 'linux') {
    buildEnv.LD_LIBRARY_PATH = [path.join(tauriDir, 'target', 'release'), env.LD_LIBRARY_PATH].filter(Boolean).join(':');
  }
  // The stem splitter's graphics libraries have to sit beside the app, so that build compiles first and bundles second.
  const stemSplit = target === 'windows' && !windowsArm64 && channelCapabilities.stemSplit;
  const buildArgs = ['run', 'tauri', '--', 'build', ...(stemSplit ? ['--no-bundle'] : ['--bundles', ...bundles])];
  if (updaterPubkey) {
    const updaterConfig = path.join(tauriDir, 'target', 'updater-config.json');
    await mkdir(path.dirname(updaterConfig), { recursive: true });
    await writeFile(updaterConfig, JSON.stringify({
      plugins: { updater: { pubkey: updaterPubkey } },
      ...(signUpdates ? { bundle: { createUpdaterArtifacts: true } } : {}),
    }));
    buildArgs.push('--config', updaterConfig);
  }
  if (macosAppStore) {
    // Sandbox entitlements. The identity comes from APPLE_SIGNING_IDENTITY (an Apple Distribution certificate).
    buildArgs.push('--config', path.join(tauriDir, 'src-tauri', 'tauri.macos.appstore.conf.json'));
    // The Mac App Store also needs the app's identifier and team in its entitlements, and the provisioning profile inside the
    // bundle. Both come from the environment (APPLE_TEAM_ID, MACOS_PROVISIONING_PROFILE), never from the repo.
    const teamId = (process.env.APPLE_TEAM_ID ?? '').trim();
    const profile = (process.env.MACOS_PROVISIONING_PROFILE ?? '').trim();
    if (teamId || profile || appStoreBuildNumber) {
      const macOS = {};
      // CFBundleVersion: raised per upload while CFBundleShortVersionString stays the app version.
      if (appStoreBuildNumber) macOS.bundleVersion = appStoreBuildNumber;
      if (teamId) {
        const base = await readFile(path.join(tauriDir, 'src-tauri', 'Entitlements.appstore.plist'), 'utf8');
        const extra = `\t<key>com.apple.application-identifier</key>\n\t<string>${teamId}.net.zathu.majestictab</string>\n\t<key>com.apple.developer.team-identifier</key>\n\t<string>${teamId}</string>\n`;
        const generated = path.join(tauriDir, 'target', 'Entitlements.appstore.generated.plist');
        await mkdir(path.dirname(generated), { recursive: true });
        await writeFile(generated, base.replace('</dict>', `${extra}</dict>`));
        macOS.entitlements = generated;
      }
      if (profile) {
        if (!(await stat(profile).catch(() => null))) fail(`MACOS_PROVISIONING_PROFILE does not exist: ${profile}`);
        macOS.files = { 'embedded.provisionprofile': path.resolve(profile) };
      }
      const appstoreEnv = path.join(tauriDir, 'target', 'appstore-mac-config.json');
      await writeFile(appstoreEnv, JSON.stringify({ bundle: { macOS } }));
      buildArgs.push('--config', appstoreEnv);
    }
  } else if (target === 'macos') {
    const devIdIdentity = (process.env.MACOS_DEVELOPER_ID_IDENTITY ?? '').trim()
      || ((process.env.APPLE_SIGNING_IDENTITY ?? '').trim().startsWith('Developer ID Application:')
        ? process.env.APPLE_SIGNING_IDENTITY.trim()
        : '');
    if (devIdIdentity) {
      buildEnv.APPLE_SIGNING_IDENTITY = devIdIdentity;
      // Map the App Store Connect API key vars from .env to the APPLE_API_* names Tauri's macOS bundler expects for notarization.
      const ascKeyId = (process.env.ASC_KEY_ID ?? '').trim();
      const ascIssuerId = (process.env.ASC_ISSUER_ID ?? '').trim();
      const ascKeyPath = (process.env.ASC_KEY_PATH ?? '').trim();
      if (!buildEnv.APPLE_API_KEY && !buildEnv.APPLE_API_ISSUER && !buildEnv.APPLE_API_KEY_PATH
        && ascKeyId && ascIssuerId && ascKeyPath) {
        buildEnv.APPLE_API_KEY = ascKeyId;
        buildEnv.APPLE_API_ISSUER = ascIssuerId;
        buildEnv.APPLE_API_KEY_PATH = path.resolve(rootDir, ascKeyPath);
      }
      // tauri.macos.conf.json defaults signingIdentity to "-" for unsigned local builds; clear it so APPLE_SIGNING_IDENTITY applies.
      const macOS = { signingIdentity: null };
      const devIdProfile = (process.env.MACOS_DEVELOPER_ID_PROVISIONING_PROFILE ?? '').trim();
      if (devIdProfile) {
        if (!(await stat(devIdProfile).catch(() => null))) fail(`MACOS_DEVELOPER_ID_PROVISIONING_PROFILE does not exist: ${devIdProfile}`);
        const teamId = (process.env.APPLE_TEAM_ID ?? process.env.APPLE_DEVELOPMENT_TEAM ?? '').trim();
        if (!teamId) fail('MACOS_DEVELOPER_ID_PROVISIONING_PROFILE requires APPLE_TEAM_ID (or APPLE_DEVELOPMENT_TEAM).');
        const base = await readFile(path.join(tauriDir, 'src-tauri', 'Entitlements.plist'), 'utf8');
        const extra = [
          `\t<key>com.apple.application-identifier</key>`,
          `\t<string>${teamId}.net.zathu.majestictab</string>`,
          `\t<key>com.apple.developer.team-identifier</key>`,
          `\t<string>${teamId}</string>`,
          `\t<key>com.apple.developer.icloud-services</key>`,
          `\t<array>`,
          `\t\t<string>CloudDocuments</string>`,
          `\t</array>`,
          `\t<key>com.apple.developer.icloud-container-identifiers</key>`,
          `\t<array>`,
          `\t\t<string>iCloud.net.zathu.majestictab</string>`,
          `\t</array>`,
          `\t<key>com.apple.developer.ubiquity-container-identifiers</key>`,
          `\t<array>`,
          `\t\t<string>iCloud.net.zathu.majestictab</string>`,
          `\t</array>`,
        ].join('\n') + '\n';
        const generated = path.join(tauriDir, 'target', 'Entitlements.direct.generated.plist');
        await mkdir(path.dirname(generated), { recursive: true });
        await writeFile(generated, base.replace('</dict>', `${extra}</dict>`));
        macOS.entitlements = generated;
        macOS.files = { 'embedded.provisionprofile': path.resolve(devIdProfile) };
      }
      const macosSigningConfig = path.join(tauriDir, 'target', 'macos-signing-config.json');
      await mkdir(path.dirname(macosSigningConfig), { recursive: true });
      await writeFile(macosSigningConfig, JSON.stringify({ bundle: { macOS } }));
      buildArgs.push('--config', macosSigningConfig);
    } else {
      delete buildEnv.APPLE_SIGNING_IDENTITY;
    }
  }
  // ONNX Runtime, which the stem splitter links on Apple silicon, is built for macOS 13.4 and newer.
  if (target === 'macos' && !macosX64 && channelCapabilities.stemSplit) {
    buildArgs.push('--config', JSON.stringify({ bundle: { macOS: { minimumSystemVersion: '13.4' } } }));
  }
  if (debugTools) buildArgs.push('--features', 'debug-tools');
  buildArgs.push(...asioFeature);
  // Where stem splitting adds its libraries below, these go in the same list
  // A file, not inline JSON: npm runs through a shell on Windows
  if (asio && !stemSplit) {
    const licenses = path.join(tauriDir, 'target', 'asio-config.json');
    await mkdir(path.dirname(licenses), { recursive: true });
    await writeFile(licenses, JSON.stringify({ bundle: { resources: asioLicenses } }));
    buildArgs.push('--config', licenses);
  }
  if (macosX64) buildArgs.push('--target', 'x86_64-apple-darwin');
  if (windowsArm64) buildArgs.push('--target', 'aarch64-pc-windows-msvc');
  run('npm', buildArgs, { env: buildEnv });
  if (stemSplit) {
    const libraries = await stageStemSplitLibraries(path.join(tauriDir, 'target', 'release'));
    const resources = path.join(tauriDir, 'target', 'stem-split-config.json');
    await writeFile(resources, JSON.stringify({ bundle: { resources: { ...Object.fromEntries(libraries), ...asioLicenses } } }));
    // Bundling takes what the build took, less the build-only options
    const bundleArgs = ['run', 'tauri', '--', 'bundle', '--bundles', ...bundles, ...buildArgs.slice(5), '--config', resources];
    run('npm', bundleArgs, { env: buildEnv });
  }
  const bundleRoot = macosX64
    ? path.join(tauriDir, 'target', 'x86_64-apple-darwin', 'release', 'bundle')
    : windowsArm64
      ? path.join(tauriDir, 'target', 'aarch64-pc-windows-msvc', 'release', 'bundle')
      : path.join(tauriDir, 'target', 'release', 'bundle');
  if (macosAppStore) {
    const builtApp = path.join(bundleRoot, 'macos', 'MajesticTab.app');
    await rm(path.join(distDir, 'MajesticTab-appstore.app'), { recursive: true, force: true });
    await mkdir(distDir, { recursive: true });
    await cp(builtApp, path.join(distDir, 'MajesticTab-appstore.app'), { recursive: true });
    // The Mac App Store takes a signed installer package, not the .app. MACOS_INSTALLER_IDENTITY is the "3rd Party Mac Developer
    // Installer" (Mac Installer Distribution) certificate's name.
    const installerIdentity = (process.env.MACOS_INSTALLER_IDENTITY ?? '').trim();
    if (installerIdentity) {
      const pkg = path.join(distDir, 'MajesticTab-appstore.pkg');
      await rm(pkg, { force: true });
      // Pass the MajesticTab.app bundle (not the -appstore copy) so productbuild installs /Applications/MajesticTab.app.
      run('productbuild', ['--component', builtApp, '/Applications', '--sign', installerIdentity, pkg]);
    }
  } else {
    await copyBundleArtifacts(path.join(bundleRoot, target === 'macos' ? 'dmg' : target === 'linux' ? 'appimage' : 'nsis'), target === 'macos' ? '.dmg' : target === 'linux' ? '.AppImage' : '.exe');
  }
  if (signUpdates) {
    if (target === 'macos') {
      // Both architectures produce MajesticTab.app.tar.gz, so the arch goes into the name.
      const arch = macosX64 ? 'x86_64' : 'aarch64';
      for (const suffix of ['.app.tar.gz', '.app.tar.gz.sig']) {
        const source = path.join(bundleRoot, 'macos', `MajesticTab${suffix}`);
        if (!(await stat(source).catch(() => null))) fail(`Missing update artifact: ${source}`);
        await cp(source, path.join(distDir, `MajesticTab_${arch}${suffix}`));
      }
    } else if (target === 'linux') {
      await copyBundleArtifacts(path.join(bundleRoot, 'appimage'), '.AppImage.sig');
    } else {
      await copyBundleArtifacts(path.join(bundleRoot, 'nsis'), '.exe.sig');
    }
  }
}

console.log(`Build output: ${distDir}`);