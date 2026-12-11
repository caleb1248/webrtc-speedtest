// Server half of HTTP long polling: messages queue in a mailbox until a client poll collects them.

// Must stay under the server's idleTimeout, or Bun drops the request before we answer it.
export const POLL_TIMEOUT_MS = 20_000;

export type PollResponse<T> = { messages: T[]; closed: boolean };

export class Mailbox<T> {
  private queue: T[] = [];
  private waiter: (() => void) | null = null;
  private closed = false;

  push(message: T) {
    if (this.closed) return;
    this.queue.push(message);
    this.waiter?.();
  }

  // Tells the client to stop polling once it has drained what's left.
  close() {
    this.closed = true;
    this.waiter?.();
  }

  // Answers as soon as messages are queued or the mailbox closes, or with an empty batch after the timeout.
  async poll(req: Request, timeoutMs = POLL_TIMEOUT_MS): Promise<Response> {
    if (this.queue.length === 0 && !this.closed) {
      // Only one poll waits at a time; release any earlier one empty-handed.
      this.waiter?.();
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          req.signal.removeEventListener("abort", done);
          if (this.waiter === done) this.waiter = null;
          resolve();
        };
        const timer = setTimeout(done, timeoutMs);
        req.signal.addEventListener("abort", done);
        this.waiter = done;
      });
    }

    // Leave messages queued for the next poll if this client already hung up.
    if (req.signal.aborted) return new Response(null, { status: 499 });

    const body: PollResponse<T> = {
      messages: this.queue.splice(0),
      closed: this.closed,
    };
    return Response.json(body);
  }
}
