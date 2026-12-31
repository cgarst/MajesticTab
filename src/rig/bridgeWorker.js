// bridgeWorker.js
// Sends the taps' sound to the rig (src-tauri/src/rig_bridge.rs has the message's layout), off the page's own thread.

let socket = null;

self.onmessage = ({ data, ports }) => {
    if (data.address) {
        socket = new WebSocket(data.address);
        return;
    }
    const { slot, rate } = data;
    ports[0].onmessage = ({ data: samples }) => {
        // Old sound is worse than none, so a backlog is not added to
        if (socket?.readyState !== WebSocket.OPEN || socket.bufferedAmount > 65536) return;
        const message = new Uint8Array(8 + samples.byteLength);
        message[0] = slot;
        new DataView(message.buffer).setUint32(4, rate, true);
        message.set(new Uint8Array(samples.buffer), 8);
        socket.send(message);
    };
};
