// audioSync/blobSource.js
// `{ size, read(start, end) }` over bytes that are already in memory and cannot be read in parts where they are kept: they
// go into a Blob, which the webview holds outside the page's own memory, and the page lets go of them.

export function blobSource(data) {
    const blob = new Blob([data]);
    return { size: blob.size, read: async (start, end) => new Uint8Array(await blob.slice(start, end).arrayBuffer()) };
}
