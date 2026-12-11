// Bundles the server (and the app pages it imports) into dist/, then builds each app's page on its own and
// inlines its local scripts and stylesheets into dist/gas/<app>/index.html, a single file that can be pasted
// into that app's Apps Script project as `index`.
import { rm } from "node:fs/promises";
import { dirname, join } from "node:path";
const DIST = "dist";

async function build(config: Bun.BuildConfig) {
  const result = await Bun.build(config);
  if (!result.success) {
    for (const log of result.logs) console.error(log);
    process.exit(1);
  }
  return result;
}

const isLocal = (url: string) => !/^([a-z]+:)?\/\//i.test(url);

// Inline content can't contain its own closing tag, or the browser ends the element early.
const escapeClosingTag = (code: string, tag: string) =>
  code.replaceAll(new RegExp(`</${tag}`, "gi"), `<\\/${tag}`);

async function inlineAssets(htmlPath: string) {
  const html = await Bun.file(htmlPath).text();

  // HTMLRewriter handlers are synchronous, so read every local asset the page references up front.
  const assets = new Map<string, string>();
  for (const [, url] of html.matchAll(/(?:src|href)="([^"]+)"/g)) {
    if (url && isLocal(url) && !assets.has(url)) {
      assets.set(url, await Bun.file(join(dirname(htmlPath), url)).text());
    }
  }

  return new HTMLRewriter()
    .on("script[src]", {
      element(el) {
        const code = assets.get(el.getAttribute("src")!);
        if (code === undefined) return;
        el.removeAttribute("src");
        el.removeAttribute("crossorigin");
        el.setInnerContent(escapeClosingTag(code, "script"), { html: true });
      },
    })
    .on('link[rel="stylesheet"][href]', {
      element(el) {
        const css = assets.get(el.getAttribute("href")!);
        if (css === undefined) return;
        el.replace(`<style>${escapeClosingTag(css, "style")}</style>`, {
          html: true,
        });
      },
    })
    .transform(html);
}

await rm(DIST, { recursive: true, force: true });
await build({
  entrypoints: ["./server.ts"],
  outdir: DIST,
  target: "bun",
  env: "inline",
});

// Each page is bundled separately so its script is self-contained, with no shared chunks to import.
const pagesDir = join(DIST, ".gas-pages");
for await (const page of new Bun.Glob("apps/*/index.html").scan()) {
  const app = page.split("/")[1]!;
  const outdir = join(pagesDir, app);
  await build({
    entrypoints: [page],
    outdir,
    target: "browser",
    env: "inline",
    minify: true,
  });

  const out = join(DIST, "gas", app, "index.html");
  await Bun.write(out, await inlineAssets(join(outdir, "index.html")));
  console.log(`Apps Script page written to ${out}`);
}
await rm(pagesDir, { recursive: true, force: true });
