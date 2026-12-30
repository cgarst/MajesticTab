#!/usr/bin/env node
// The iOS and macOS half of .github/workflows/beta.yml, on this Mac, for when GitHub does not pick the Apple jobs up.
// Builds the commit checked out, uploads it to internal TestFlight and, when both went up, moves the testflight-latest tag.
// Keep it in step with beta.yml and store-build.yml.
//
//   node build/beta-apple.mjs              both
//   node build/beta-apple.mjs ios          one of them (the tag stays)
//   node build/beta-apple.mjs --no-upload  build only
//   node build/beta-apple.mjs --check      only say whether everything it needs is here
//
// It reads the git-ignored .env: APPLE_TEAM_ID, ASC_KEY_ID, ASC_ISSUER_ID, ASC_KEY_PATH, APPLE_CERTIFICATE_P12,
// APPLE_CERTIFICATE_PASSWORD, IOS_PROVISIONING_PROFILE, IOS_SHARE_PROVISIONING_PROFILE and MACOS_PROVISIONING_PROFILE.
// The distribution and installer certificates must also be in the login keychain, and `bundle install` done once.
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { parseEnv } from 'node:util';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const flags = args.filter((a) => a.startsWith('--'));
const asked = args.filter((a) => !a.startsWith('--'));
const platforms = asked.length ? asked : ['ios', 'mac'];
const upload = !flags.includes('--no-upload');

const fail = (message) => { console.error(`beta-apple: ${message}`); process.exit(1); };
const output = (cmd, argv) => execFileSync(cmd, argv, { cwd: root, encoding: 'utf8' }).trim();
function run(cmd, argv, env) {
    console.log(`\n> ${cmd} ${argv.join(' ')}`);
    const done = spawnSync(cmd, argv, { cwd: root, stdio: 'inherit', env });
    if (done.status !== 0) fail(`${cmd} failed`);
}

if (process.platform !== 'darwin') fail('this needs a Mac');
if (platforms.some((p) => p !== 'ios' && p !== 'mac') || flags.some((f) => f !== '--no-upload' && f !== '--check')) {
    fail('usage: node build/beta-apple.mjs [ios] [mac] [--no-upload] [--check]');
}

const envFile = path.join(root, '.env');
if (!existsSync(envFile)) fail('.env is missing');
const env = { ...parseEnv(readFileSync(envFile, 'utf8')), ...process.env };
const need = (name) => env[name]?.trim() || fail(`${name} is not set in .env`);
const file = (name) => {
    const at = path.resolve(root, need(name).replace(/^~(?=\/)/, process.env.HOME));
    return existsSync(at) ? at : fail(`${name}: no file at ${at}`);
};

// what goes into the app must be a commit that GitHub has, as the tag and the build's number name it
const changed = output('git', ['status', '--porcelain', '--', 'src', 'build/tauri', 'build/build-tauri.mjs', 'build/channels.mjs']);
if (changed) fail(`commit or set aside these first:\n${changed}`);
output('git', ['fetch', '-q', '--tags', '--force', 'origin']);
const sha = output('git', ['rev-parse', 'HEAD']);
if (spawnSync('git', ['merge-base', '--is-ancestor', sha, 'origin/main'], { cwd: root }).status !== 0) fail('push this commit to main first');

const { version } = JSON.parse(readFileSync(path.join(root, 'build/tauri/src-tauri/tauri.conf.json'), 'utf8'));
const released = output('git', ['tag', '-l', 'v*', '--sort=-v:refname']).split('\n')[0].slice(1);
if (released && version.localeCompare(released, 'en', { numeric: true }) <= 0) {
    fail(`version ${version} is not ahead of the last release ${released}; run node build/bump-version.mjs`);
}

const identities = output('security', ['find-identity', '-v']);
const identity = (kind) => identities.match(new RegExp(`"(${kind}: [^"]*)"`))?.[1] ?? fail(`no "${kind}" certificate in the keychain`);
const stamp = new Date().toISOString();
const buildId = `beta-${stamp.slice(0, 10).replaceAll('-', '')}-${sha.slice(0, 7)}`;
// yydddHHMM, as store-build.yml, so builds from here and from GitHub stay in order
const day = String((Date.parse(stamp.slice(0, 10)) - Date.parse(`${stamp.slice(0, 4)}-01-01`)) / 86400000 + 1).padStart(3, '0');
const buildNumber = `${stamp.slice(2, 4)}${day}${stamp.slice(11, 13)}${stamp.slice(14, 16)}`;

const shared = {
    ...env,
    MAJESTICTAB_CHANNEL: 'stable',
    MAJESTICTAB_BUILD_ID: buildId,
    APPSTORE_BUILD_NUMBER: buildNumber,
    APPLE_DEVELOPMENT_TEAM: need('APPLE_TEAM_ID'),
};
const targets = {
    ios: () => ({
        argv: ['ios', '--channel=appstore-ios'],
        artifact: 'dist/MajesticTab-ios.ipa',
        option: 'ipa',
        env: {
            ...shared,
            IOS_EXPORT_METHOD: 'app-store-connect',
            // the .env holds the .p12's path, where the GitHub secret holds its contents
            IOS_CERTIFICATE: readFileSync(file('APPLE_CERTIFICATE_P12')).toString('base64'),
            IOS_CERTIFICATE_PASSWORD: need('APPLE_CERTIFICATE_PASSWORD'),
            IOS_MOBILE_PROVISION: readFileSync(file('IOS_PROVISIONING_PROFILE')).toString('base64'),
            IOS_SHARE_MOBILE_PROVISION: readFileSync(file('IOS_SHARE_PROVISIONING_PROFILE')).toString('base64'),
        },
    }),
    mac: () => ({
        argv: ['macos', '--channel=appstore-mac', '--appstore'],
        artifact: 'dist/MajesticTab-appstore.pkg',
        option: 'pkg',
        env: {
            ...shared,
            APPLE_SIGNING_IDENTITY: identity('Apple Distribution'),
            MACOS_INSTALLER_IDENTITY: identity('3rd Party Mac Developer Installer'),
            MACOS_PROVISIONING_PROFILE: file('MACOS_PROVISIONING_PROFILE'),
        },
    }),
};
const builds = platforms.map((p) => ({ platform: p, ...targets[p]() }));
if (upload) {
    need('ASC_KEY_ID');
    need('ASC_ISSUER_ID');
    file('ASC_KEY_PATH');
    if (spawnSync('bundle', ['check'], { cwd: root }).status !== 0) fail('run bundle install');
}

console.log(`Beta ${version} (${buildNumber}), ${buildId}: ${platforms.join(' and ')}`);
if (flags.includes('--check')) process.exit(0);

const last = spawnSync('git', ['rev-parse', '-q', '--verify', 'refs/tags/testflight-latest^{commit}'], { cwd: root, encoding: 'utf8' }).stdout.trim();
const notes = `${buildId}\n${output('git', ['log', '--no-merges', '--format=- %s', '-n', '40', last ? `${last}..${sha}` : sha])}`;

for (const b of builds) {
    rmSync(path.join(root, b.artifact), { force: true });   // an old one must not be uploaded
    run('node', ['build/build-tauri.mjs', ...b.argv], b.env);
    if (!existsSync(path.join(root, b.artifact))) fail(`the build left no ${b.artifact}`);
    if (!upload) continue;
    // empty, not unset: nothing goes to external testers or Beta App Review, whatever .env says
    run('bundle', ['exec', 'fastlane', b.platform, 'beta', `${b.option}:${b.artifact}`], { ...b.env, TESTFLIGHT_GROUPS: '', TESTFLIGHT_CHANGELOG: notes });
}

if (upload && builds.length === 2) {
    run('git', ['tag', '-f', 'testflight-latest', sha]);
    run('git', ['push', '-f', 'origin', 'refs/tags/testflight-latest']);
}
console.log('\nDone.');
