/// <reference lib="dom" />
// Client half of HTTP long polling: keeps a request open to a Mailbox and hands messages over in order.

import type { PollResponse } from "./server";

// Resolves when the server closes the mailbox or `signal` aborts; rejects if a poll fails.

export async function longPoll<T>(
  url: string,
  onMessage: (message: T) => unknown,
  signal: AbortSignal,
): Promise<void> {
  while (!signal.aborted) {
    let body: PollResponse<T>;
    try {
      const res = await fetch(url, { signal });
      if (!res.ok) throw new Error(`Poll failed with ${res.status}`);
      body = await res.json();
    } catch (e) {
      if (signal.aborted) return;
      throw e;
    }

    for (const message of body.messages) await onMessage(message);
    if (body.closed) return;
  }
}
