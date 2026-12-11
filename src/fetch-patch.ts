/// <reference lib="dom" />
// In the Apps Script web app the page is sandboxed away from the signaling server, so /signal/* and /ice
// requests go through the proxyFetch server function (Code.js). Outside Apps Script, fetch is left alone.

interface ScriptRun {
  withSuccessHandler(handler: (value: any) => void): ScriptRun;
  withFailureHandler(handler: (error: Error) => void): ScriptRun;
  [serverFunction: string]: any;
}
declare const google: { script: { run: ScriptRun } } | undefined;

type ProxyResponse = { status: number; body: string; contentType: string | null };

const PROXIED_PATH = /^\/(ice|signal(\/.*)?)$/;
const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

if (typeof google !== "undefined") {
  const run = google.script.run;
  const nativeFetch = window.fetch.bind(window);

  window.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const path = new URL(request.url).pathname;
    if (!PROXIED_PATH.test(path)) return nativeFetch(input, init);

    const { signal } = request;
    signal.throwIfAborted();
    const body =
      request.method === "GET" || request.method === "HEAD"
        ? null
        : await request.text();

    const result = await new Promise<ProxyResponse>((resolve, reject) => {
      // Apps Script calls can't be cancelled, so on abort just stop waiting and drop whatever comes back.
      // An abandoned long poll is released server-side when the client ends the session with DELETE.
      const onAbort = () => reject(signal.reason);
      signal.addEventListener("abort", onAbort, { once: true });
      run
        .withSuccessHandler((value: ProxyResponse) => {
          signal.removeEventListener("abort", onAbort);
          resolve(value);
        })
        .withFailureHandler((error: Error) => {
          signal.removeEventListener("abort", onAbort);
          reject(new TypeError(`proxyFetch failed: ${error.message}`));
        })
        .proxyFetch({ path, method: request.method, body });
    });

    return new Response(
      NULL_BODY_STATUSES.has(result.status) ? null : result.body,
      {
        status: result.status,
        headers: result.contentType ? { "Content-Type": result.contentType } : {},
      },
    );
  }) as typeof fetch;
}
