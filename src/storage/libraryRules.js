// storage/libraryRules.js
// The page's way to the library's file rules, which are written once, in Rust (build/tauri/library-read/src/rules.rs, whose header has the merge
// rules and lists the operations): reading and checking song.json, book.json and stems.json, merging two writers' changes, the text they are saved
// as, a stem group's recording id and the stubs of a pack's sync maps. Rust only answers; the page writes through its own store.
//
// The app runs them as a command; a browser that uses another computer's library asks that computer (webRemote.js). A browser keeps no library of
// its own (libraryHere.js), so there are none there. The node tests give a runner of their own (tests/helpers/libraryRules.mjs).
import { StorageError } from './contract.js';

let runner = null;
/** Tests only: `run(op, args)` answers instead of the app. */
export const setLibraryRulesRunner = (run) => { runner = run; };

export async function libraryRule(op, args) {
    const remote = globalThis.window?.__MT_REMOTE__;
    const invoke = globalThis.window?.__TAURI__?.core?.invoke;
    try {
        if (runner) return await runner(op, args);
        if (remote) return await remote.libraryRules(op, args);
        if (invoke) return await invoke('library_rules', { op, args });
    } catch (err) {
        throw new StorageError(String(err?.message || err));   // a command refuses with a string
    }
    throw new StorageError('A library is kept by the app only');
}
