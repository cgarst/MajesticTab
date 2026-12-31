// The library's file rules in node: the app's Rust (library-read's rules.rs), asked through library-read-cli, one process a call.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setLibraryRulesRunner } from '../../src/storage/libraryRules.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CRATE = path.join(ROOT, 'build/tauri/library-read');
const CLI = path.join(CRATE, 'target/debug', process.platform === 'win32' ? 'library-read-cli.exe' : 'library-read-cli');

let built = false;
export function ensureCli() {
    if (built && fs.existsSync(CLI)) return CLI;
    // Cargo is asked every run, so a binary left from before a change to the Rust is rebuilt, not tested
    try {
        execFileSync('cargo', ['build', '--manifest-path', path.join(CRATE, 'Cargo.toml'), '--target-dir', path.join(CRATE, 'target'), '--bin', 'library-read-cli'], { stdio: 'inherit' });
    } catch (err) {
        if (err.code !== 'ENOENT' || !fs.existsSync(CLI)) throw err;
        console.warn('cargo not found: using the library-read-cli already built, which may be out of date');
    }
    built = true;
    return CLI;
}

export function runRule(op, args) {
    const run = spawnSync(ensureCli(), ['rules'], { input: JSON.stringify({ op, args }), encoding: 'utf8', maxBuffer: 1 << 28 });
    if (run.status !== 0) throw (run.stderr || `library-read-cli exited ${run.status}`).trim();   // a command refuses with a string
    return JSON.parse(run.stdout);
}

setLibraryRulesRunner(runRule);
