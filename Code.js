// Apps Script side of the web app. The sandboxed page can't reach the signaling server directly,
// so src/fetch-patch.ts routes its /signal/* and /ice requests through proxyFetch.
// Set the SERVER_URL script property to the server's public base URL, e.g. https://speedtest.example.com

// Only the signaling and TURN credential routes may be proxied, so this can't be used as an open proxy.
var PROXY_PATHS = /^\/(ice|signal(\/[A-Za-z0-9-]+(\/(candidate|poll|delete))?)?)$/;

// Serves the bundled page (index.html in the Apps Script project).
function doGet() {
  // HtmlService drops the page's own <title> and viewport meta tag, so they're set here instead.
  return HtmlService.createHtmlOutputFromFile("index")
    .setTitle("WebRTC speed test")
    .addMetaTag("viewport", "width=device-width, initial-scale=1.0");
}

/**
 * Forwards a request to the signaling server.
 * Apps Script calls can't be cancelled; the client ignores the result of an aborted call instead.
 * @param {{ path: string, method: string, body: string | null }} request
 * @return {{ status: number, body: string, contentType: string | null }}
 */
function proxyFetch(request) {
  if (!PROXY_PATHS.test(request.path)) {
    throw new Error("Path not allowed: " + request.path);
  }
  var base = PropertiesService.getScriptProperties().getProperty("SERVER_URL");
  if (!base) throw new Error("SERVER_URL script property is not set");

  var options = {
    method: request.method.toLowerCase(),
    muteHttpExceptions: true,
  };
  if (request.body != null) {
    options.payload = request.body;
    options.contentType = "application/json";
  }

  var res = UrlFetchApp.fetch(base.replace(/\/+$/, "") + request.path, options);
  var headers = res.getHeaders();
  return {
    status: res.getResponseCode(),
    body: res.getContentText(),
    contentType: headers["Content-Type"] || headers["content-type"] || null,
  };
}
