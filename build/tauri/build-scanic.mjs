// Builds Scanic (finds and flattens a photographed page, for Scan pages) from source for the libre APKs (channels with
// `scanicFromSource` in channels.mjs), whose npm package carries a prebuilt WASM module. prepare-tauri-frontend.mjs calls it
// and writes the result over the vendored npm file. Needs git, rustup with cargo, and a C linker.
//
// The output must be the same from F-Droid's build and ours, so everything, Cargo's home included, sits in one fixed folder
// (Rust embeds source paths), and the source is one pinned commit. Only the classical detector is built: the ML one, which
// downloads a model from a CDN, stays out of the bundle.
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';

// v1.8.0: move it together with `scanic` in package.json and the version in src/pageScan/scanner.js.
const REPOSITORY = 'https://github.com/marquaye/scanic.git';
const COMMIT = '126c65293a07cf4ad1cfcd45c0659481ec7bae54';
const VERSION = '1.8.0';
const ROOT = '/tmp/majestictab-scanic';

/** @param {{outfile: string, bundle: function}} options  `bundle` is esbuild's build */
export async function buildScanic({ outfile, bundle }) {
  const root = path.resolve(ROOT);
  const source = path.join(root, 'scanic');
  const crate = path.join(source, 'wasm_blur');
  await rm(root, { recursive: true, force: true });
  await mkdir(source, { recursive: true });

  const env = {
    ...process.env,
    CARGO_HOME: path.join(root, 'cargo'),
    CARGO_TARGET_DIR: path.join(root, 'target'),
    RUSTFLAGS: '',
  };
  delete env.CARGO_ENCODED_RUSTFLAGS;
  const run = (command, args, cwd = source) => execFileSync(command, args, { cwd, env, stdio: 'inherit' });
  const git = (...args) => execFileSync('git', ['-c', `safe.directory=${source}`, ...args], { cwd: source, encoding: 'utf8' }).trim();

  git('init', '-q');
  git('fetch', '-q', '--depth', '1', REPOSITORY, COMMIT);
  git('checkout', '-q', '--detach', 'FETCH_HEAD');
  if (git('rev-parse', 'HEAD') !== COMMIT) throw new Error(`Scanic source is not at ${COMMIT}`);
  const { version } = JSON.parse(await readFile(path.join(source, 'package.json'), 'utf8'));
  if (version !== VERSION) throw new Error(`Scanic source is version ${version}, expected ${VERSION}`);

  // The bindings tool must be the version of the wasm-bindgen crate the module is compiled with
  const lock = await readFile(path.join(crate, 'Cargo.lock'), 'utf8');
  const bindgen = lock.match(/name = "wasm-bindgen"\r?\nversion = "([^"]+)"/)?.[1];
  if (!bindgen) throw new Error('Scanic\'s Cargo.lock names no wasm-bindgen version');

  run('rustup', ['target', 'add', 'wasm32-unknown-unknown']);
  run('cargo', ['build', '--release', '--locked', '--target', 'wasm32-unknown-unknown'], crate);
  const tools = path.join(root, 'tools');
  run('cargo', ['install', 'wasm-bindgen-cli', '--version', bindgen, '--locked', '--root', tools]);
  run(path.join(tools, 'bin', 'wasm-bindgen'), ['--target', 'web', '--out-dir', path.join(crate, 'pkg'),
    path.join(env.CARGO_TARGET_DIR, 'wasm32-unknown-unknown', 'release', 'wasm_blur.wasm')]);
  // Upstream's own step: inlines the module as base64 and takes the fetch path out of the bindings
  run(process.execPath, [path.join('scripts', 'postprocess-wasm.mjs')]);

  await bundle({
    absWorkingDir: source,
    entryPoints: ['src/index.js'],
    outfile,
    bundle: true,
    format: 'esm',
    target: 'es2022',
    minify: true,
    legalComments: 'none',
    drop: ['console', 'debugger'],
    external: ['./mlDetector.js'],
  });
}
