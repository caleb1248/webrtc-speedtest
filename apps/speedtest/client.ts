/// <reference lib="dom" />

import { connect } from '../../src/signaling';

const CHUNK_SIZE = 16 * 1024;
const HIGH_WATER_MARK = 1024 * 1024;
const PING_COUNT = 20;
const TEST_BYTES = 1 * 1024 * 1024;

const latencyEl = document.getElementById('latency')!;
const downloadEl = document.getElementById('download-speed')!;
const uploadEl = document.getElementById('upload-speed')!;
const startButton = document.getElementById('start') as HTMLButtonElement;
const statusEl = document.getElementById('status')!;

type ServerMessage =
  | { type: 'pong'; t: number }
  | { type: 'download-done'; bytes: number }
  | { type: 'upload-done'; bytes: number; ms: number };

let binaryHandler: ((data: ArrayBuffer) => void) | null = null;
let messageWaiter: ((msg: ServerMessage) => void) | null = null;

function nextMessage(): Promise<ServerMessage> {
  return new Promise((resolve) => (messageWaiter = resolve));
}

async function openChannel(): Promise<RTCDataChannel> {
  const channel = await connect('speedtest');
  channel.binaryType = 'arraybuffer';
  channel.bufferedAmountLowThreshold = HIGH_WATER_MARK / 4;

  channel.onmessage = (e) => {
    if (typeof e.data === 'string') {
      const waiter = messageWaiter;
      messageWaiter = null;
      waiter?.(JSON.parse(e.data));
    } else {
      binaryHandler?.(e.data);
    }
  };
  return channel;
}

async function testLatency(channel: RTCDataChannel): Promise<number> {
  let total = 0;
  for (let i = 0; i < PING_COUNT; i++) {
    const reply = nextMessage();
    channel.send(JSON.stringify({ type: 'ping', t: performance.now() }));
    const msg = await reply;
    if (msg.type !== 'pong') throw new Error(`Unexpected ${msg.type}`);
    total += performance.now() - msg.t;
  }
  return total / PING_COUNT;
}

async function testDownload(channel: RTCDataChannel): Promise<number> {
  let received = 0;
  let start = 0;
  binaryHandler = (data) => {
    if (start === 0) start = performance.now();
    received += data.byteLength;
  };

  const done = nextMessage();
  channel.send(JSON.stringify({ type: 'download', bytes: TEST_BYTES }));
  await done;
  binaryHandler = null;

  const seconds = (performance.now() - start) / 1000;
  return received / 1024 / seconds;
}

async function testUpload(channel: RTCDataChannel): Promise<number> {
  const chunk = new Uint8Array(CHUNK_SIZE).fill(0xcd);
  channel.send(JSON.stringify({ type: 'upload-start' }));

  let sent = 0;
  while (sent < TEST_BYTES) {
    if (channel.bufferedAmount > HIGH_WATER_MARK) {
      await new Promise<void>((resolve) => {
        channel.onbufferedamountlow = () => resolve();
      });
    }
    const size = Math.min(CHUNK_SIZE, TEST_BYTES - sent);
    channel.send(size === CHUNK_SIZE ? chunk : chunk.subarray(0, size));
    sent += size;
  }

  // The data channel is ordered, so the server sees upload-end after every chunk.
  const done = nextMessage();
  channel.send(JSON.stringify({ type: 'upload-end' }));
  const msg = await done;
  if (msg.type !== 'upload-done') throw new Error(`Unexpected ${msg.type}`);
  return msg.bytes / 1024 / (msg.ms / 1000);
}

let channel: RTCDataChannel | null = null;

startButton.onclick = async () => {
  startButton.disabled = true;
  try {
    if (!channel || channel.readyState !== 'open') {
      statusEl.textContent = 'Connecting…';
      channel = await openChannel();
    }

    statusEl.textContent = 'Measuring latency…';
    latencyEl.textContent = (await testLatency(channel)).toFixed(2);

    statusEl.textContent = 'Measuring download…';
    downloadEl.textContent = (await testDownload(channel)).toFixed(0);

    statusEl.textContent = 'Measuring upload…';
    uploadEl.textContent = (await testUpload(channel)).toFixed(0);

    statusEl.textContent = 'Done';
  } catch (err) {
    statusEl.textContent = `Error: ${(err as Error).message}`;
    channel = null;
  } finally {
    startButton.disabled = false;
  }
};
