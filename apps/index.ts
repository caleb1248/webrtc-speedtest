import type { HTMLBundle } from "bun";
import type { RTCDataChannel } from "werift";

import * as chat from "./chat/server";
import * as speedtest from "./speedtest/server";
import * as terminal from "./terminal/server";

export type App = {
  // Served at /<name>.
  page: HTMLBundle;
  // Receives every data channel the app's clients open.
  server: { onChannel(channel: RTCDataChannel): void };
};

// Register new apps here. The key is both the page's path and the name its client passes to connect().
export const apps: Record<string, App> = {
  chat,
  speedtest,
  terminal,
};
