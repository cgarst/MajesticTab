// storage/packStore.js
// Reading a stored file (contract.js) as an mpak ByteSource, so a pack kept in a store is read by the same code as a .mpak file.

/** A ByteSource over one stored file: each read is a range request where the store has them. */
export function storeSource(store, path, size, version) {
    return { size, read: async (start, end) => store.read(path, { range: { start, end: Math.min(end, size) }, ...(version ? { version, size } : {}) }) };
}
