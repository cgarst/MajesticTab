// mpak/byteSource.js
// What a pack can be read from: a ByteSource is `{ name, size, read(start, end) -> Uint8Array }`, so no reader needs the whole file.

async function toUint8(chunk) {
    if (chunk instanceof Uint8Array) return chunk;
    if (chunk instanceof ArrayBuffer) return new Uint8Array(chunk);
    if (ArrayBuffer.isView(chunk)) return new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    if (chunk && typeof chunk.arrayBuffer === 'function') return new Uint8Array(await chunk.arrayBuffer());
    return new Uint8Array(0);
}

/** A File, Blob, Uint8Array, ArrayBuffer, `{ name, size, slice }` or `{ name, size, read(start, end) }` as a ByteSource. */
export function asByteSource(input) {
    if (!input) return { name: '', size: 0, read: async () => new Uint8Array(0) };
    if (typeof input.read === 'function') {
        return {
            name: input.name || '',
            size: input.size ?? 0,
            read: async (start, end) => toUint8(await input.read(start, end)),
        };
    }
    if (input instanceof Uint8Array || input instanceof ArrayBuffer || ArrayBuffer.isView(input)) {
        const u8 = input instanceof Uint8Array
            ? input
            : (input instanceof ArrayBuffer ? new Uint8Array(input) : new Uint8Array(input.buffer, input.byteOffset, input.byteLength));
        return {
            name: input.name || '',
            size: u8.byteLength,
            read: async (start, end) => u8.subarray(start, Math.min(end, u8.byteLength)),
        };
    }
    return {
        name: input.name || '',
        size: input.size ?? 0,
        read: async (start, end) => new Uint8Array(await input.slice(start, end).arrayBuffer()),
    };
}
