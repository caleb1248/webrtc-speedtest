/// <reference lib="dom" />

import { FitAddon } from '@xterm/addon-fit';
import { WebglAddon } from '@xterm/addon-webgl';
import { Terminal } from '@xterm/xterm';
import { connect } from '../../src/signaling';

const loginForm = document.getElementById('login') as HTMLFormElement;
const passwordInput = document.getElementById('password') as HTMLInputElement;
const connectButton = document.getElementById('connect') as HTMLButtonElement;
const statusEl = document.getElementById('status')!;
const terminalEl = document.getElementById('terminal')!;

type ServerMessage = { type: 'auth-ok' } | { type: 'auth-failed' } | { type: 'exit'; code: number };

const term = new Terminal({
  cursorBlink: true,
  fontFamily: '"JetBrains Mono", monospace',
  // Matches the VS Code terminal theme.
  theme: {
    foreground: '#cccccc',
    selectionInactiveBackground: '#3a3d41',
    black: '#000000',
    red: '#cd3131',
    green: '#0dbc79',
    yellow: '#e5e510',
    blue: '#2472c8',
    magenta: '#bc3fbc',
    cyan: '#11a8cd',
    white: '#e5e5e5',
    brightBlack: '#666666',
    brightRed: '#f14c4c',
    brightGreen: '#23d18b',
    brightYellow: '#f5f543',
    brightBlue: '#3b8eea',
    brightMagenta: '#d670d6',
    brightCyan: '#29b8db',
    brightWhite: '#e5e5e5',
  },
});
const fit = new FitAddon();
term.loadAddon(fit);

const encoder = new TextEncoder();

function showLogin(status: string) {
  terminalEl.style.display = 'none';
  loginForm.style.display = '';
  statusEl.textContent = status;
  connectButton.disabled = false;
  passwordInput.focus();
}

// The WebGL renderer needs an opened terminal. Without WebGL, or if the GPU context is lost,
// xterm falls back to its default DOM renderer.
function loadWebgl() {
  try {
    const webgl = new WebglAddon();
    webgl.onContextLoss(() => webgl.dispose());
    term.loadAddon(webgl);
  } catch (err) {
    console.warn('WebGL renderer unavailable, using the DOM renderer', err);
  }
}

// Only called once: the shell lives as long as the channel, and a new one needs a page reload.
function startTerminal(channel: RTCDataChannel) {
  loginForm.style.display = 'none';
  // The terminal has to be visible before it's opened, or it can't measure its character size.
  terminalEl.style.display = 'block';
  term.open(terminalEl);
  loadWebgl();

  const send = (data: string | Uint8Array<ArrayBuffer>) => {
    if (channel.readyState !== 'open') return;
    if (typeof data === 'string') channel.send(data);
    else channel.send(data);
  };
  const sendSize = () => send(JSON.stringify({ type: 'resize', cols: term.cols, rows: term.rows }));

  term.onData((data) => send(encoder.encode(data)));
  // Some mouse reports are raw bytes packed into a string, one byte per character.
  term.onBinary((data) => send(Uint8Array.from(data, (c) => c.charCodeAt(0))));
  term.onResize(sendSize);
  window.addEventListener('resize', () => fit.fit());

  fit.fit();
  sendSize();
  term.focus();
}

loginForm.onsubmit = async (e) => {
  e.preventDefault();
  connectButton.disabled = true;
  statusEl.textContent = 'Connecting…';

  let channel: RTCDataChannel;
  try {
    channel = await connect('terminal');
  } catch (err) {
    showLogin(`Error: ${(err as Error).message}`);
    return;
  }

  let authenticated = false;
  let failed = false;
  channel.binaryType = 'arraybuffer';

  channel.onmessage = (e) => {
    if (typeof e.data !== 'string') {
      term.write(new Uint8Array(e.data));
      return;
    }
    const msg = JSON.parse(e.data) as ServerMessage;
    switch (msg.type) {
      case 'auth-ok':
        authenticated = true;
        startTerminal(channel);
        break;
      case 'auth-failed':
        failed = true;
        showLogin('Wrong password');
        break;
      case 'exit':
        term.write(`\r\n[Process exited with code ${msg.code}]\r\n`);
        break;
    }
  };

  channel.onclose = () => {
    if (authenticated) term.write('\r\n[Disconnected. Reload to reconnect.]\r\n');
    else if (!failed) showLogin('Connection closed');
  };

  statusEl.textContent = 'Checking password…';
  channel.send(JSON.stringify({ type: 'auth', password: passwordInput.value }));
  passwordInput.value = '';
};
