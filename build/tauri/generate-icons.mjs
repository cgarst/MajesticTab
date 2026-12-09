// Builds per-platform app icons from support/branding/icon_v3.svg via `tauri icon`.
// Output goes to src-tauri/icons/<platform>/ (generated, gitignored).
import { cp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const sourceSvg = path.resolve(scriptDir, '..', '..', 'support', 'branding', 'icon_v3.svg');
const iconsDir = path.join(scriptDir, 'src-tauri', 'icons');
const workDir = path.join(scriptDir, 'target', 'icon-build');

const CANVAS = 1024;
// White ground (the pick is Slate Blue ink), no gradient.
const BACKGROUND = '#ffffff';
const TILE_GRADIENT = '';

// Art box = longest side of the artwork, in 1024-unit canvas coordinates.
const PLATFORMS = {
  // Windows: transparent, art nearly fills the canvas.
  windows: { box: 940 },
  // Linux/freedesktop: transparent, slight padding so it sits well beside other hicolor icons.
  linux: { box: 900 },
  // macOS: tile 824px of 1024, the system template; measured in the Dock it matches Safari, Edge and Telegram. Art ~70% of it.
  macos: { box: 580, tile: { inset: 100, radius: 185 } },
  // iOS: opaque full-bleed square (the OS applies the mask); art kept inside the grid.
  ios: { box: 668, tile: { inset: 0, radius: 0 } },
  // Android adaptive foreground: art stays inside the 66/108 safe zone; the background layer is a solid color.
  androidFg: { box: 590 },
  // Android themed icon: smaller, so the outline stays inside a circular mask.
  androidMono: { box: 510 },
};

const source = await readFile(sourceSvg, 'utf8');
const viewBox = /viewBox="([^"]+)"/.exec(source)?.[1];
const inner = /<svg[^>]*>([\s\S]*)<\/svg>/.exec(source)?.[1];
if (!viewBox || inner === undefined) throw new Error(`Could not parse ${sourceSvg}`);

// The iOS icons outline the pick in the letters' color. The dark and tinted variants (iOS 18+) are transparent, so the
// system draws its own dark ground, which is nearly as dark as the pick body. The light icon stays opaque on white:
// the App Store refuses a large icon with transparency.
// Width is what shows outside the pick, in source viewBox units.
const OUTLINE_WIDTH = 8;
const OUTLINE_COLOR = '#b0bfda';
// The tinted variant must be grayscale; the system colors it by brightness.
const TINTED_COLORS = { '#2f4066': '#6e6e6e', '#111724': '#1f1f1f', '#b0bfda': '#ffffff' };
const pickPath = /<clipPath[^>]*><path d="([^"]+)"/.exec(inner)?.[1];
if (!pickPath) throw new Error(`No pick outline in ${sourceSvg}`);

// Stroked under the art at twice the width, so only the outer half shows.
const outlined = (art, color) => `<path d="${pickPath}" fill="none" stroke="${color}" stroke-width="${OUTLINE_WIDTH * 2}"/>${art}`;
const tinted = (art) => Object.entries(TINTED_COLORS).reduce((out, [from, to]) => out.replaceAll(from, to), art);

// Android 13+ themed icon: the launcher reads only the alpha and picks the color, so the art is the pick's outline and the
// letters in one solid color. Width is the whole stroke, centered on the pick's edge.
const MONO_OUTLINE_WIDTH = 14;
const letters = /<path fill="#b0bfda"[^>]*\/>/.exec(inner)?.[0];
if (!letters) throw new Error(`No letters in ${sourceSvg}`);
const monochrome = `<path d="${pickPath}" fill="none" stroke="#ffffff" stroke-width="${MONO_OUTLINE_WIDTH}"/>`
  + letters.replace('#b0bfda', '#ffffff');

// Status-bar icon: Android draws it from the alpha only, at 24dp, so it is the pick alone, with a heavy stroke and no letters.
const NOTIFICATION_OUTLINE_WIDTH = 40;
const notification = `<path d="${pickPath}" fill="none" stroke="#ffffff" stroke-width="${NOTIFICATION_OUTLINE_WIDTH}"/>`;
// Pixel size of each density's 24dp icon.
const NOTIFICATION_DENSITIES = { mdpi: 24, hdpi: 36, xhdpi: 48, xxhdpi: 72, xxxhdpi: 96 };

function composeSvg({ box, tile, art: artwork = inner }, backgroundOnly = false) {
  const offset = (CANVAS - box) / 2;
  const size = tile ? CANVAS - tile.inset * 2 : 0;
  const background = tile
    ? `${TILE_GRADIENT}<rect x="${tile.inset}" y="${tile.inset}" width="${size}" height="${size}" rx="${tile.radius}" fill="${BACKGROUND}"/>`
    : '';
  const art = backgroundOnly
    ? ''
    : `<svg x="${offset}" y="${offset}" width="${box}" height="${box}" viewBox="${viewBox}" overflow="visible">${artwork}</svg>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${CANVAS}" height="${CANVAS}" viewBox="0 0 ${CANVAS} ${CANVAS}">`
    + `${background}${art}</svg>`;
}

function tauriIcon(input, output, extraArgs = []) {
  const result = spawnSync('npm', ['run', 'tauri', '--', 'icon', input, '--output', output, ...extraArgs], {
    cwd: scriptDir,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

async function copyTopLevel(from, to, accept) {
  await mkdir(to, { recursive: true });
  for (const entry of await readdir(from, { withFileTypes: true })) {
    if (entry.isFile() && accept(entry.name)) {
      await cp(path.join(from, entry.name), path.join(to, entry.name));
    }
  }
}

async function generate(name, svgSpec, manifest, extraArgs = []) {
  const sourceDir = path.join(workDir, `${name}-src`);
  const outDir = path.join(workDir, name);
  await mkdir(sourceDir, { recursive: true });
  const svgPath = path.join(sourceDir, 'icon.svg');
  await writeFile(svgPath, composeSvg(svgSpec));
  let input = svgPath;
  if (manifest) {
    await writeFile(path.join(sourceDir, 'android-fg.svg'), composeSvg(PLATFORMS.androidFg));
    await writeFile(path.join(sourceDir, 'android-bg.svg'), composeSvg(PLATFORMS.ios, true));
    await writeFile(path.join(sourceDir, 'android-mono.svg'), composeSvg({ ...PLATFORMS.androidMono, art: monochrome }));
    input = path.join(sourceDir, 'manifest.json');
    await writeFile(input, JSON.stringify(manifest, null, 2));
  }
  tauriIcon(input, outDir, extraArgs);
  return outDir;
}

// `tauri icon --png` skips every other format, so desktop targets only rasterize what they need.
function generatePngs(name, svgSpec, sizes) {
  return generate(name, svgSpec, undefined, ['--png', sizes.join(',')]);
}

const pngSize = (dir, size) => readFile(path.join(dir, `${size}x${size}.png`));

// ICO entries may embed PNG data directly (Vista+).
async function buildIco(dir, sizes) {
  const images = await Promise.all(sizes.map((size) => pngSize(dir, size)));
  const header = Buffer.alloc(6 + 16 * sizes.length);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(sizes.length, 4);
  let offset = header.length;
  sizes.forEach((size, i) => {
    const entry = 6 + 16 * i;
    header.writeUInt8(size >= 256 ? 0 : size, entry);
    header.writeUInt8(size >= 256 ? 0 : size, entry + 1);
    header.writeUInt16LE(1, entry + 4);
    header.writeUInt16LE(32, entry + 6);
    header.writeUInt32LE(images[i].length, entry + 8);
    header.writeUInt32LE(offset, entry + 12);
    offset += images[i].length;
  });
  return Buffer.concat([header, ...images]);
}

// Each ICNS chunk type maps to a PNG pixel size (the @2x types reuse the next size up).
const ICNS_TYPES = [
  ['icp4', 16], ['ic11', 32], ['icp5', 32], ['ic12', 64], ['ic07', 128],
  ['ic13', 256], ['ic08', 256], ['ic14', 512], ['ic09', 512], ['ic10', 1024],
];

async function buildIcns(dir) {
  const chunks = await Promise.all(ICNS_TYPES.map(async ([type, size]) => {
    const data = await pngSize(dir, size);
    const header = Buffer.alloc(8);
    header.write(type, 0, 'ascii');
    header.writeUInt32BE(data.length + 8, 4);
    return Buffer.concat([header, data]);
  }));
  const body = Buffer.concat(chunks);
  const header = Buffer.alloc(8);
  header.write('icns', 0, 'ascii');
  header.writeUInt32BE(body.length + 8, 4);
  return Buffer.concat([header, body]);
}

const ICO_SIZES = [16, 24, 32, 48, 64, 128, 256];
// Microsoft Store package logos (Square44x44Logo, StoreLogo, Square150x150Logo); the MSIX build copies them.
const MSIX_SIZES = [44, 50, 150];
// Sizes the MSIX also ships as Square44x44Logo.targetsize-N_altform-unplated.png. Without them Windows draws
// the accent-color plate behind the taskbar and title bar icon.
const MSIX_UNPLATED_SIZES = [16, 24, 32, 48, 256];

// Each generator writes only its own icons/<platform>/ directory.
const GENERATORS = {
  async windows() {
    const out = await generatePngs('windows', PLATFORMS.windows, [...ICO_SIZES, ...MSIX_SIZES]);
    const target = path.join(iconsDir, 'windows');
    await mkdir(target, { recursive: true });
    await writeFile(path.join(target, 'icon.ico'), await buildIco(out, ICO_SIZES));
    console.log(`  ICO Creating icon.ico (${ICO_SIZES.join(', ')})`);
    for (const size of [...new Set([...MSIX_UNPLATED_SIZES, 128, ...MSIX_SIZES])]) {
      await cp(path.join(out, `${size}x${size}.png`), path.join(target, `${size}x${size}.png`));
    }
  },
  async linux() {
    const out = await generatePngs('linux', PLATFORMS.linux, [16, 24, 32, 48, 64, 128, 256, 512]);
    const target = path.join(iconsDir, 'linux');
    await copyTopLevel(out, target, (file) => file.endsWith('.png'));
    await writeFile(path.join(target, 'net.zathu.majestictab.svg'), composeSvg(PLATFORMS.linux));
  },
  async macos() {
    const sizes = [...new Set(ICNS_TYPES.map(([, size]) => size))];
    const out = await generatePngs('macos', PLATFORMS.macos, sizes);
    const target = path.join(iconsDir, 'macos');
    await mkdir(target, { recursive: true });
    await writeFile(path.join(target, 'icon.icns'), await buildIcns(out));
    console.log('  ICNS Creating icon.icns');
    await cp(path.join(out, '512x512.png'), path.join(target, '512x512.png'));
  },
  // `tauri icon` always emits both mobile sets; keep only the one requested.
  async android() {
    const out = await generateMobile();
    await cp(path.join(out, 'android'), path.join(iconsDir, 'android'), { recursive: true });
    // Dedicated status-bar glyph (ic_stat_majestictab): the monochrome launcher layer is padded for the adaptive mask and
    // shows tiny at 24dp. build-tauri.mjs copies this folder into the project's res/.
    const stat = await generatePngs('android-stat', { box: 850, art: notification }, Object.values(NOTIFICATION_DENSITIES));
    for (const [density, size] of Object.entries(NOTIFICATION_DENSITIES)) {
      const target = path.join(iconsDir, 'android', `drawable-${density}`);
      await mkdir(target, { recursive: true });
      await cp(path.join(stat, `${size}x${size}.png`), path.join(target, 'ic_stat_majestictab.png'));
    }
  },
  // One 1024px image per appearance; Xcode derives every size from it.
  async ios() {
    const target = path.join(iconsDir, 'ios');
    await mkdir(target, { recursive: true });
    const light = await generateMobile({ ...PLATFORMS.ios, art: outlined(inner, OUTLINE_COLOR) });
    await cp(path.join(light, 'ios', 'AppIcon-512@2x.png'), path.join(target, 'AppIcon.png'));
    const variants = {
      dark: outlined(inner, OUTLINE_COLOR),
      tinted: outlined(tinted(inner), TINTED_COLORS[OUTLINE_COLOR]),
    };
    for (const [appearance, art] of Object.entries(variants)) {
      const out = await generatePngs(`ios-${appearance}`, { box: PLATFORMS.ios.box, art }, [1024]);
      await cp(path.join(out, '1024x1024.png'), path.join(target, `AppIcon-${appearance}.png`));
    }
    await writeFile(path.join(target, 'Contents.json'), `${JSON.stringify(iosIconContents(), null, 2)}\n`);
    const genAppleAssets = path.join(scriptDir, 'src-tauri', 'gen', 'apple', 'Assets.xcassets');
    if (await stat(genAppleAssets).catch(() => null)) {
      const genAppleAppIcon = path.join(genAppleAssets, 'AppIcon.appiconset');
      await rm(genAppleAppIcon, { recursive: true, force: true });
      await cp(target, genAppleAppIcon, { recursive: true });
    }
  },
};

function iosIconContents() {
  const image = (filename, appearance) => ({
    ...(appearance ? { appearances: [{ appearance: 'luminosity', value: appearance }] } : {}),
    filename,
    idiom: 'universal',
    platform: 'ios',
    size: '1024x1024',
  });
  return {
    images: [image('AppIcon.png'), image('AppIcon-dark.png', 'dark'), image('AppIcon-tinted.png', 'tinted')],
    info: { author: 'xcode', version: 1 },
  };
}

function generateMobile(spec = PLATFORMS.ios) {
  return generate('mobile', spec, {
    default: 'icon.svg',
    bg_color: BACKGROUND,
    ios_color: BACKGROUND,
    android_fg: 'android-fg.svg',
    android_bg: 'android-bg.svg',
    android_monochrome: 'android-mono.svg',
    android_fg_scale: 100,
  });
}

const HOST_PLATFORMS = { win32: 'windows', darwin: 'macos', linux: 'linux' };
const requested = process.argv.slice(2);
const platforms = requested.length > 0 ? requested : [HOST_PLATFORMS[process.platform]].filter(Boolean);
for (const name of platforms) {
  if (!GENERATORS[name]) {
    console.error(`Unknown icon platform "${name}". Use: ${Object.keys(GENERATORS).join(', ')}`);
    process.exit(2);
  }
}

for (const name of platforms) {
  await rm(workDir, { recursive: true, force: true });
  await rm(path.join(iconsDir, name), { recursive: true, force: true });
  await GENERATORS[name]();
}

await rm(workDir, { recursive: true, force: true });
console.log(`Icons for ${platforms.join(', ')} written to ${iconsDir}`);
