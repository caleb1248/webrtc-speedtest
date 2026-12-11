/// <reference lib="dom" />

// 
const { bundledLanguages, codeToHtml } =
  // @ts-expect-error: loaded from the CDN at runtime, so there are no local types.
  await import("https://esm.run/shiki@3.0.0");
import { connect } from "../../src/signaling";

const loginForm = document.getElementById("login") as HTMLFormElement;
const passwordInput = document.getElementById("password") as HTMLInputElement;
const connectButton = document.getElementById("connect") as HTMLButtonElement;
const statusEl = document.getElementById("status")!;
const chatEl = document.getElementById("chat")!;
const messagesEl = document.getElementById("messages")!;
const composer = document.getElementById("composer") as HTMLFormElement;
const input = document.getElementById("input") as HTMLTextAreaElement;
const sendButton = document.getElementById("send") as HTMLButtonElement;
const attachButton = document.getElementById("attach") as HTMLButtonElement;
const fileInput = document.getElementById("file") as HTMLInputElement;
const attachmentsEl = document.getElementById("attachments")!;
const searchButton = document.getElementById("search") as HTMLButtonElement;

// Whether messages may search the web; kept across reloads. Each search costs a little on the server's key.
let webSearch = localStorage.getItem("chat.webSearch") === "1";
function renderSearchToggle() {
  searchButton.setAttribute("aria-pressed", String(webSearch));
  searchButton.title = webSearch ? "Web search on" : "Web search off";
}
renderSearchToggle();
searchButton.onclick = () => {
  webSearch = !webSearch;
  localStorage.setItem("chat.webSearch", webSearch ? "1" : "0");
  renderSearchToggle();
  input.focus();
};

// Must match the server's limits in server.ts.
const MAX_IMAGES_PER_MESSAGE = 4;
const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
// Larger images are scaled down and re-encoded before upload; the model downsamples them anyway.
const MAX_IMAGE_SIDE = 2048;
const MAX_UNCHANGED_BYTES = 2 * 1024 * 1024;
// The server advertises a 64 KiB message limit, so image bytes go in chunks well under it.
const CHUNK_SIZE = 16 * 1024;
const HIGH_WATER_MARK = 1024 * 1024;

// marked, marked-highlight and DOMPurify are loaded from jsDelivr by index.html.
declare const marked: {
  parse(markdown: string, options: { async: true }): Promise<string>;
  use(ext: object): void;
};
declare const markedHighlight: { markedHighlight(options: object): object };
declare const DOMPurify: { sanitize(html: string, options?: object): string };
declare const katex: {
  renderToString(tex: string, options: { displayMode: boolean; throwOnError: boolean }): string;
};

const escapeHtml = (s: string) =>
  s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

// throwOnError: false shows bad TeX in red in place, but some errors (e.g. from macros) still throw.
function renderMath(tex: string, displayMode: boolean) {
  try {
    return katex.renderToString(tex, { displayMode, throwOnError: false });
  } catch (err) {
    return `<code class="math-error" title="${escapeHtml(String(err))}">${escapeHtml(tex)}</code>`;
  }
}

type MathToken = { type: string; raw: string; text: string; display: boolean };

// Display math on lines of its own, possibly spanning several lines: $$...$$ or \[...\].
const BLOCK_MATH = [/^ {0,3}\$\$([\s\S]+?)\$\$[ \t]*(?:\n|$)/, /^ {0,3}\\\[([\s\S]+?)\\\][ \t]*(?:\n|$)/];
// Math within a paragraph: \(...\), \[...\], $$...$$ or $...$. A single $ must hug its content and
// the closing one mustn't be followed by a digit, so prices like "$5 and $10" stay text.
const INLINE_MATH = [
  { re: /^\\\(([\s\S]+?)\\\)/, display: false },
  { re: /^\\\[([\s\S]+?)\\\]/, display: true },
  { re: /^\$\$([^$]+?)\$\$/, display: true },
  { re: /^\$(?!\s)((?:\\.|[^\\$\n])+?)(?<!\s)\$(?!\d)/, display: false },
];

// Math is tokenized before Markdown sees it, so underscores and backslashes in TeX aren't mangled.
marked.use({
  extensions: [
    {
      name: "blockMath",
      level: "block",
      start: (src: string) => src.match(/(?:^|\n) {0,3}(?:\$\$|\\\[)/)?.index,
      tokenizer(src: string): MathToken | undefined {
        for (const re of BLOCK_MATH) {
          const m = re.exec(src);
          if (m) return { type: "blockMath", raw: m[0], text: m[1]!.trim(), display: true };
        }
      },
      renderer: (token: MathToken) => renderMath(token.text, true) + "\n",
    },
    {
      name: "inlineMath",
      level: "inline",
      start: (src: string) => src.match(/\$|\\[([]/)?.index,
      tokenizer(src: string): MathToken | undefined {
        for (const { re, display } of INLINE_MATH) {
          const m = re.exec(src);
          if (m) return { type: "inlineMath", raw: m[0], text: m[1]!.trim(), display };
        }
      },
      renderer: (token: MathToken) => renderMath(token.text, token.display),
    },
  ],
});

marked.use(
  markedHighlight.markedHighlight({
    async: true,
    // "inline" leaves out shiki's own <pre>, since marked-highlight already wraps the result in one.
    // Each token carries both themes' colors as CSS variables, and index.html picks one.
    highlight: (code: string, lang: string) =>
      codeToHtml(code, {
        lang: lang in bundledLanguages ? lang : "text",
        themes: { light: "github-light", dark: "github-dark" },
        defaultColor: false,
        structure: "inline",
      }),
  }),
);

// Model output is untrusted, so the rendered HTML is sanitized before it reaches the page.
// KaTeX's MathML keeps the source TeX in <semantics>/<annotation>, which DOMPurify drops by default.
const renderMarkdown = async (text: string) =>
  DOMPurify.sanitize(await marked.parse(text, { async: true }), {
    ADD_TAGS: ["semantics", "annotation"],
    ADD_ATTR: ["encoding"],
  });

// Copy button icons (Lucide's "copy", "check" and "x"), drawn in the button's text color.
const icon = (paths: string) =>
  `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
const COPY_ICON = icon('<rect x="8" y="8" width="14" height="14" rx="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>');
const COPIED_ICON = icon('<path d="M20 6 9 17l-5-5"/>');
const FAILED_ICON = icon('<path d="M18 6 6 18M6 6l12 12"/>');

function setCopyState(button: Element, svg: string, label: string) {
  button.innerHTML = svg;
  button.setAttribute("aria-label", label);
  button.setAttribute("title", label);
}

// Rendering is async, so a slow render could land after a newer one; only the latest for each element is kept.
const renderIds = new WeakMap<HTMLElement, number>();
async function renderInto(el: HTMLElement, text: string) {
  const id = (renderIds.get(el) ?? 0) + 1;
  renderIds.set(el, id);
  const html = await renderMarkdown(text);
  if (renderIds.get(el) !== id) return;
  el.innerHTML = html;
  // Added after sanitizing, since each render replaces the whole reply.
  for (const pre of el.querySelectorAll("pre")) {
    const button = document.createElement("button");
    button.className = "copy";
    button.type = "button";
    setCopyState(button, COPY_ICON, "Copy code");
    pre.append(button);
  }
  messagesEl.scrollTop = messagesEl.scrollHeight;
}

messagesEl.addEventListener("click", async (e) => {
  const button = (e.target as HTMLElement).closest("button.copy");
  const code = button?.parentElement?.querySelector("code");
  if (!button || !code) return;
  try {
    // innerText rather than textContent, so shiki's <br> line breaks come through as newlines.
    await navigator.clipboard.writeText(code.innerText);
    setCopyState(button, COPIED_ICON, "Copied");
  } catch {
    setCopyState(button, FAILED_ICON, "Couldn't copy");
  }
  setTimeout(() => setCopyState(button, COPY_ICON, "Copy code"), 1500);
});

type ServerMessage =
  | { type: "auth-ok" }
  | { type: "auth-failed" }
  | { type: "delta"; text: string }
  | { type: "done" }
  | { type: "error"; message: string };

let channel: RTCDataChannel | null = null;
// Images waiting to go with the next message. Their object URLs live on in the sent message's thumbnails.
let pending: { file: File; url: string }[] = [];
// True while the next message's images are being encoded and sent.
let uploading = false;

function renderAttachments() {
  attachmentsEl.replaceChildren(
    ...pending.map((item) => {
      const wrap = document.createElement("div");
      wrap.className = "attachment";
      const img = document.createElement("img");
      img.src = item.url;
      img.alt = item.file.name;
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "remove";
      remove.textContent = "×";
      remove.setAttribute("aria-label", `Remove ${item.file.name}`);
      remove.onclick = () => {
        URL.revokeObjectURL(item.url);
        pending = pending.filter((p) => p !== item);
        renderAttachments();
      };
      wrap.append(img, remove);
      return wrap;
    }),
  );
  attachmentsEl.style.display = pending.length ? "" : "none";
}

function addImages(files: Iterable<File>) {
  for (const file of files) {
    if (!file.type.startsWith("image/")) continue;
    if (pending.length >= MAX_IMAGES_PER_MESSAGE) {
      addMessage("error", `At most ${MAX_IMAGES_PER_MESSAGE} images per message.`);
      break;
    }
    pending.push({ file, url: URL.createObjectURL(file) });
  }
  renderAttachments();
}

// Returns the bytes to upload: the file itself when the server accepts it as is, else a smaller JPEG.
async function encodeImage(file: File): Promise<{ mime: string; bytes: ArrayBuffer }> {
  const bitmap = await createImageBitmap(file);
  try {
    const scale = Math.min(1, MAX_IMAGE_SIDE / Math.max(bitmap.width, bitmap.height));
    if (IMAGE_TYPES.has(file.type) && scale === 1 && file.size <= MAX_UNCHANGED_BYTES) {
      return { mime: file.type, bytes: await file.arrayBuffer() };
    }
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    const ctx = canvas.getContext("2d")!;
    // JPEG has no transparency, so transparent areas would otherwise turn black.
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.85));
    if (!blob) throw new Error("Couldn't encode image");
    return { mime: "image/jpeg", bytes: await blob.arrayBuffer() };
  } finally {
    bitmap.close();
  }
}

async function sendImage(ch: RTCDataChannel, image: { mime: string; bytes: ArrayBuffer }) {
  ch.send(JSON.stringify({ type: "image", mime: image.mime, size: image.bytes.byteLength }));
  for (let sent = 0; sent < image.bytes.byteLength; sent += CHUNK_SIZE) {
    if (ch.bufferedAmount > HIGH_WATER_MARK) {
      await new Promise<void>((resolve) => (ch.onbufferedamountlow = () => resolve()));
    }
    if (ch.readyState !== "open") throw new Error("Disconnected");
    ch.send(image.bytes.slice(sent, sent + CHUNK_SIZE));
  }
}
// The assistant message being streamed into, or null when no reply is in progress.
let replyEl: HTMLDivElement | null = null;
// The reply's Markdown so far; re-rendered whole on each delta, since a chunk can end mid-syntax.
let replyText = "";

function showLogin(status: string) {
  chatEl.style.display = "none";
  loginForm.style.display = "";
  statusEl.textContent = status;
  connectButton.disabled = false;
  passwordInput.focus();
}

function addMessage(className: string, text: string, imageUrls: string[] = []) {
  const el = document.createElement("div");
  el.className = className;
  if (imageUrls.length) {
    const images = document.createElement("div");
    images.className = "images";
    for (const url of imageUrls) {
      const img = document.createElement("img");
      img.src = url;
      img.alt = "";
      images.append(img);
    }
    el.append(images);
    if (text) {
      const textEl = document.createElement("div");
      textEl.textContent = text;
      el.append(textEl);
    }
  } else el.textContent = text;
  messagesEl.append(el);
  messagesEl.scrollTop = messagesEl.scrollHeight;
  return el;
}

function setBusy(busy: boolean) {
  sendButton.textContent = busy ? "Stop" : "Send";
  if (!busy) {
    replyEl = null;
    replyText = "";
  }
}

async function send() {
  const ch = channel;
  if (!ch || ch.readyState !== "open" || uploading) return;
  if (replyEl) {
    ch.send(JSON.stringify({ type: "stop" }));
    return;
  }
  const text = input.value.trim();
  const images = pending;
  if (!text && !images.length) return;
  input.value = "";
  pending = [];
  renderAttachments();
  addMessage("user", text, images.map((i) => i.url));
  replyEl = addMessage("assistant", "");
  setBusy(true);

  if (images.length) {
    uploading = true;
    sendButton.disabled = true;
    try {
      // Everything is encoded before anything is sent, so a file that can't be read leaves nothing
      // half-uploaded on the server.
      let encoded;
      try {
        encoded = await Promise.all(images.map(({ file }) => encodeImage(file)));
      } catch (err) {
        console.error("couldn't read image", err);
        replyEl?.remove();
        addMessage("error", "Couldn't read one of the images.");
        setBusy(false);
        return;
      }
      // If the channel closes partway, onclose reports it.
      for (const image of encoded) await sendImage(ch, image);
    } catch (err) {
      console.error("image upload failed", err);
      return;
    } finally {
      uploading = false;
      sendButton.disabled = ch.readyState !== "open";
    }
  }
  if (ch.readyState === "open") ch.send(JSON.stringify({ type: "send", text, webSearch }));
}

attachButton.onclick = () => fileInput.click();
fileInput.onchange = () => {
  addImages(fileInput.files ?? []);
  fileInput.value = "";
};
input.addEventListener("paste", (e) => {
  const files = [...(e.clipboardData?.files ?? [])].filter((f) => f.type.startsWith("image/"));
  if (!files.length) return;
  e.preventDefault();
  addImages(files);
});
chatEl.addEventListener("dragover", (e) => {
  if (!e.dataTransfer?.types.includes("Files")) return;
  e.preventDefault();
  chatEl.classList.add("dragging");
});
chatEl.addEventListener("dragleave", (e) => {
  if (!chatEl.contains(e.relatedTarget as Node | null)) chatEl.classList.remove("dragging");
});
chatEl.addEventListener("drop", (e) => {
  chatEl.classList.remove("dragging");
  if (!e.dataTransfer?.files.length) return;
  e.preventDefault();
  addImages(e.dataTransfer.files);
  input.focus();
});

composer.onsubmit = (e) => {
  e.preventDefault();
  send();
};
// Enter sends; Shift+Enter adds a newline.
input.onkeydown = (e) => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    if (!replyEl) send();
  }
};

loginForm.onsubmit = async (e) => {
  e.preventDefault();
  connectButton.disabled = true;
  statusEl.textContent = "Connecting…";

  let ch: RTCDataChannel;
  try {
    ch = await connect("chat");
  } catch (err) {
    showLogin(`Error: ${(err as Error).message}`);
    return;
  }
  ch.binaryType = "arraybuffer";
  ch.bufferedAmountLowThreshold = HIGH_WATER_MARK / 4;
  channel = ch;

  let authenticated = false;
  let failed = false;

  ch.onmessage = (e) => {
    const msg = JSON.parse(e.data) as ServerMessage;
    switch (msg.type) {
      case "auth-ok":
        authenticated = true;
        loginForm.style.display = "none";
        chatEl.style.display = "flex";
        input.focus();
        break;
      case "auth-failed":
        failed = true;
        showLogin("Wrong password");
        break;
      case "delta":
        if (!replyEl) return;
        replyText += msg.text;
        renderInto(replyEl, replyText);
        break;
      case "done":
        setBusy(false);
        break;
      case "error":
        if (replyEl && !replyText) replyEl.remove();
        addMessage("error", msg.message);
        setBusy(false);
        break;
    }
  };

  ch.onclose = () => {
    channel = null;
    if (authenticated) {
      addMessage("error", "Disconnected. Reload to reconnect.");
      setBusy(false);
      sendButton.disabled = true;
    } else if (!failed) showLogin("Connection closed");
  };

  statusEl.textContent = "Verifying…";
  ch.send(JSON.stringify({ type: "auth", password: passwordInput.value }));
  passwordInput.value = "";
};
