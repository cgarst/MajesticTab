// tests/noLibrary.mjs
// Runs `fn` as on a device that keeps no library (libraryHere.js): a web browser without its library flag. The folder library is then off
// everywhere, as the earlier per-device switch used to make it in tests. Restores the globals afterwards.
export async function noLibrary(fn) {
    const saved = { window: Object.getOwnPropertyDescriptor(globalThis, 'window'), ls: Object.getOwnPropertyDescriptor(globalThis, 'localStorage') };
    Object.defineProperty(globalThis, 'window', { value: {}, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'localStorage', { value: { getItem: () => null, setItem: () => {}, removeItem: () => {} }, configurable: true, writable: true });
    try { return await fn(); } finally {
        if (saved.window) Object.defineProperty(globalThis, 'window', saved.window); else delete globalThis.window;
        if (saved.ls) Object.defineProperty(globalThis, 'localStorage', saved.ls); else delete globalThis.localStorage;
    }
}
