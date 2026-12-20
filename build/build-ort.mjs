// Builds ONNX Runtime from source for the libre arm64 and x86_64 APKs (channels with `ortFromSource` in channels.mjs), which may not
// link the prebuilt library the `ort` crate downloads. build-tauri.mjs calls it and points ort-sys at the result with
// ORT_LIB_PATH. Needs Linux or macOS with git, cmake, ninja, python3, a C++ compiler, curl, tar, unzip and the NDK.
//
// The output must be the same from F-Droid's build and ours, so the build always happens under one fixed folder
// (C++ embeds source paths), from one pinned commit, with the git abbreviation length fixed (it is embedded too).
// ONNX_SOURCE_DIR may name an existing checkout of that commit (F-Droid's srclib); otherwise it is fetched.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// v1.31.0, the version `ort-sys` in separator/Cargo.toml downloads for the other channels: move them together.
const REPOSITORY = 'https://github.com/microsoft/onnxruntime.git';
const COMMIT = '402979ac1bef89dcd55add41eaa7277c407599eb';
// protoc is built from source too (the build would otherwise download a binary): the versions and SHA-1 sums of
// ONNX Runtime's cmake/deps.txt.
const PROTOBUF = {
  url: 'https://github.com/protocolbuffers/protobuf/releases/download/v33.6/protobuf-33.6.tar.gz',
  sha1: '051fee744fcca04dab37eb009d49aa3e9546acda',
  folder: 'protobuf-33.6',
};
const ABSEIL = {
  url: 'https://github.com/abseil/abseil-cpp/archive/refs/tags/20250814.0.zip',
  sha1: 'a9eb1d648cbca4d4d788737e971a6a7a63726b07',
  folder: 'abseil-cpp-20250814.0',
};
// Fixed on purpose (see above), with a folder for each ABI.
const ROOT = '/tmp/majestictab-ort';
const ANDROID_API = '24';

const run = (command, args, options = {}) => execFileSync(command, args, { stdio: 'inherit', ...options });
const output = (command, args, options = {}) => execFileSync(command, args, { encoding: 'utf8', ...options }).trim();

async function fetchArchive({ url, sha1, folder }, into) {
  const file = path.join(into, url.split('/').pop());
  run('curl', ['-sSfL', '--retry', '3', '-o', file, url]);
  const found = createHash('sha1').update(await readFile(file)).digest('hex');
  if (found !== sha1) throw new Error(`${url} has SHA-1 ${found}, expected ${sha1}`);
  if (file.endsWith('.zip')) run('unzip', ['-q', '-o', file, '-d', into]);
  else run('tar', ['-xzf', file, '--no-same-owner', '-C', into]);
  return path.join(into, folder);
}

/** About 2 GB of memory per compile job, so a machine with little memory does not run out. */
const jobs = () => String(Math.max(1, Math.min(os.availableParallelism(), Math.floor(os.totalmem() / 1.9e9))));

/** Returns the folder of the static libraries, building them if this recipe has not already done so. */
export async function buildOrt({ abi, sdk, ndk }) {
  if (!['arm64-v8a', 'x86_64'].includes(abi)) throw new Error(`ONNX Runtime is not built for ${abi}.`);
  if (!sdk || !ndk) throw new Error('Building ONNX Runtime needs ANDROID_HOME and NDK_HOME.');
  const root = path.join(ROOT, abi);
  const source = path.join(root, 'onnxruntime');
  const libraries = path.join(source, 'build', 'Android', 'Release');
  const stamp = path.join(root, 'built');
  const recipe = createHash('sha256').update(await readFile(fileURLToPath(import.meta.url))).update(ndk).digest('hex');
  if (existsSync(path.join(libraries, 'libonnxruntime_session.a'))
    && (await readFile(stamp, 'utf8').catch(() => '')) === recipe) return libraries;

  await rm(root, { recursive: true, force: true });
  await mkdir(source, { recursive: true });
  const git = (...args) => output('git', ['-c', `safe.directory=${source}`, ...args], { cwd: source });
  if (process.env.ONNX_SOURCE_DIR) {
    await cp(process.env.ONNX_SOURCE_DIR, source, { recursive: true, verbatimSymlinks: true });
    git('checkout', '-q', '--detach', COMMIT);
  } else {
    git('init', '-q');
    git('fetch', '-q', '--depth', '1', REPOSITORY, COMMIT);
    git('checkout', '-q', '--detach', 'FETCH_HEAD');
  }
  if (git('rev-parse', 'HEAD') !== COMMIT) throw new Error(`ONNX Runtime source is not at ${COMMIT}`);
  git('config', 'core.abbrev', '10');
  const env = { ...process.env, SOURCE_DATE_EPOCH: git('log', '-1', '--format=%ct') };

  const tools = path.join(root, 'protoc');
  await mkdir(tools, { recursive: true });
  const protobuf = await fetchArchive(PROTOBUF, tools);
  const abseil = await fetchArchive(ABSEIL, tools);
  const protocBuild = path.join(tools, 'out');
  run('cmake', ['-S', protobuf, '-B', protocBuild, '-G', 'Ninja', '-DCMAKE_BUILD_TYPE=Release', '-Dprotobuf_BUILD_TESTS=OFF',
    '-Dprotobuf_FORCE_FETCH_DEPENDENCIES=ON', `-DFETCHCONTENT_SOURCE_DIR_ABSL=${abseil}`], { env });
  run('ninja', ['-C', protocBuild, '-j', jobs(), 'protoc'], { env });

  run('./build.sh', [
    '--config', 'Release', '--android', '--android_abi', abi, '--android_api', ANDROID_API,
    '--android_sdk_path', sdk, '--android_ndk_path', ndk,
    // The app ships libc++_shared.so, and ort-sys links against it
    '--android_cpp_shared', '--use_nnapi', '--skip_tests', '--compile_no_warning_as_error', '--cmake_generator', 'Ninja',
    // On by default in a source build: Microsoft's usage reporting
    '--no_telemetry',
    '--path_to_protoc_exe', path.join(protocBuild, 'protoc'),
    // --skip_tests only skips running them: without this they are still compiled, a large part of the build
    '--cmake_extra_defines', 'onnxruntime_BUILD_UNIT_TESTS=OFF',
    '--parallel', jobs(),
    ...(process.getuid?.() === 0 ? ['--allow_running_as_root'] : []),
  ], { cwd: source, env });
  // ort-sys links re2, which ONNX Runtime only builds when something it builds links it: with the tests off, nothing does
  run('ninja', ['-C', libraries, '-j', jobs(), 're2'], { env });

  await writeFile(stamp, recipe);
  return libraries;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  console.log(await buildOrt({ abi: process.argv[2] || 'arm64-v8a', sdk: process.env.ANDROID_HOME, ndk: process.env.NDK_HOME }));
}
