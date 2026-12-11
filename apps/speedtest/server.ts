import type { RTCDataChannel } from "werift";
export { default as page } from "./index.html";

// Must match the client's chunk size; kept small so werift's SCTP stack doesn't fragment heavily.
const CHUNK_SIZE = 16 * 1024;
const HIGH_WATER_MARK = 1024 * 1024;

export const server = {
 onChannel(channel: RTCDataChannel) {
  channel.bufferedAmountLowThreshold = HIGH_WATER_MARK / 4;

  let uploadBytes = 0;
  let uploadStart = 0;

  channel.onMessage.subscribe(async (data) => {
    if (typeof data !== "string") {
      if (uploadStart === 0) uploadStart = performance.now();
      uploadBytes += data.length;
      return;
    }

    const msg = JSON.parse(data);
    switch (msg.type) {
      case "ping":
        channel.send(JSON.stringify({ type: "pong", t: msg.t }));
        break;

      case "download": {
        const chunk = Buffer.alloc(CHUNK_SIZE, 0xab);
        let sent = 0;
        while (sent < msg.bytes) {
          if (channel.bufferedAmount > HIGH_WATER_MARK) {
            await channel.bufferedAmountLow.asPromise();
          }
          const size = Math.min(CHUNK_SIZE, msg.bytes - sent);
          channel.send(size === CHUNK_SIZE ? chunk : chunk.subarray(0, size));
          sent += size;
        }
        channel.send(JSON.stringify({ type: "download-done", bytes: sent }));
        break;
      }

      case "upload-start":
        uploadBytes = 0;
        uploadStart = 0;
        break;

      case "upload-end":
        channel.send(
          JSON.stringify({
            type: "upload-done",
            bytes: uploadBytes,
            ms: performance.now() - uploadStart,
          }),
        );
        break;
    }
  });
}
}