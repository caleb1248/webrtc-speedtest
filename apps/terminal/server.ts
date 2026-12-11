import { timingSafeEqual } from "node:crypto";
import type { RTCDataChannel } from "werift";
export { default as page } from "./index.html";

// Shell to run for each session; override with TERMINAL_SHELL.
const SHELL = process.env.TERMINAL_SHELL || "bash";
// Wrong passwords are answered slowly, and each connection gets one attempt, to slow down guessing.
const AUTH_FAILURE_DELAY_MS = 2000;
const MAX_SIZE = 1000;

// Channel protocol: binary messages are raw terminal bytes in both directions; text messages are JSON control
// messages. Nothing reaches a shell until the client has sent the right password.
type ClientMessage =
  | { type: "auth"; password: string }
  | { type: "resize"; cols: number; rows: number };

const sha256 = (s: string) => new Bun.CryptoHasher("sha256").update(s).digest();

function checkPassword(password: unknown) {
  const expected = process.env.TERMINAL_PASSWORD;
  // Fail closed: with no password configured, nobody gets in.
  if (!expected || typeof password !== "string") return false;
  // Comparing fixed-length digests keeps the check constant-time whatever the guess's length.
  return timingSafeEqual(sha256(password), sha256(expected));
}

const clampSize = (n: unknown) =>
  Math.min(MAX_SIZE, Math.max(1, Math.floor(Number(n)) || 1));

// The shell shouldn't inherit the terminal's own password from the server's environment.
const { TERMINAL_PASSWORD: _, ...shellEnv } = process.env;

export const server = {
  onChannel(channel: RTCDataChannel) {
    let proc: Bun.Subprocess | null = null;
    let attempted = false;

    const sendJson = (msg: object) => {
      if (channel.readyState === "open") channel.send(JSON.stringify(msg));
    };

    const startShell = () => {
      proc = Bun.spawn([SHELL], {
        cwd: process.env.HOME,
        env: { ...shellEnv, TERM: "xterm-256color" },
        terminal: {
          data(_, output) {
            if (channel.readyState === "open") channel.send(Buffer.from(output));
          },
        },
      });
      proc.exited.then((code) => {
        sendJson({ type: "exit", code });
        channel.close();
      });
    };

    channel.onMessage.subscribe(async (data) => {
      if (typeof data !== "string") {
        // Keystrokes; dropped until the client has authenticated.
        proc?.terminal?.write(data);
        return;
      }

      let msg: ClientMessage;
      try {
        msg = JSON.parse(data);
      } catch {
        return;
      }

      switch (msg.type) {
        case "auth":
          if (attempted) return;
          attempted = true;
          if (!checkPassword(msg.password)) {
            await Bun.sleep(AUTH_FAILURE_DELAY_MS);
            sendJson({ type: "auth-failed" });
            channel.close();
            return;
          }
          // Sent before spawning so the client is ready before the shell's first output.
          sendJson({ type: "auth-ok" });
          startShell();
          break;

        case "resize":
          proc?.terminal?.resize(clampSize(msg.cols), clampSize(msg.rows));
          break;
      }
    });

    channel.stateChanged.subscribe((state) => {
      // Interactive bash ignores SIGTERM; SIGHUP is what a terminal closing sends.
      if (state === "closed") proc?.kill("SIGHUP");
    });
  },
};
