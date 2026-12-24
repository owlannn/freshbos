/**
 * Checks for the static website in website/public (docs/website.md): every page is accessible
 * enough to ship (language, title, main landmark, alt text), internal links and images resolve,
 * the demo link goes through the one /demo redirect, and FreshBooks is never presented as a partner.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vite-plus/test";

const PUBLIC = path.join(__dirname, "public");
const pages = readdirSync(PUBLIC).filter((f) => f.endsWith(".html"));
const read = (file: string) => readFileSync(path.join(PUBLIC, file), "utf-8");

/** The file a site path is served from, with the assets' auto-trailing-slash HTML handling. */
function fileFor(urlPath: string): string | null {
  const clean = urlPath.replace(/^\//, "");
  const candidates =
    clean === "" ? ["index.html"] : [clean, `${clean}.html`, `${clean}/index.html`];
  return candidates.find((c) => existsSync(path.join(PUBLIC, c))) ?? null;
}

const ids = (html: string) => new Set([...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]));

describe("website", () => {
  it("has the landing, features and 404 pages", () => {
    expect([...pages].sort()).toEqual(["404.html", "features.html", "index.html"]);
  });

  it.each(pages)("%s has a language, title, main landmark and skip link", (page) => {
    const html = read(page);
    expect(html).toMatch(/<html lang="en">/);
    expect(html).toMatch(/<title>[^<]+<\/title>/);
    expect(html).toMatch(/<main id="main">/);
    expect(html).toContain('href="#main"');
    expect(html.match(/<h1[\s>]/g)).toHaveLength(1);
  });

  it.each(pages)("%s gives every image alt text, a size and a file that exists", (page) => {
    for (const [tag] of read(page).matchAll(/<img\b[^>]*>/g)) {
      expect(tag, tag).toMatch(/\salt="/);
      expect(tag, tag).toMatch(/\swidth="\d+"/);
      expect(tag, tag).toMatch(/\sheight="\d+"/);
      const src = /\ssrc="([^"]+)"/.exec(tag)?.[1] ?? "";
      if (src.startsWith("/")) expect(fileFor(src), src).not.toBeNull();
    }
    for (const [, src] of read(page).matchAll(/srcset="([^"]+)"/g)) {
      expect(fileFor(src), src).not.toBeNull();
    }
  });

  it.each(pages)("%s links only to pages and anchors that exist", (page) => {
    const html = read(page);
    for (const [, href] of html.matchAll(/href="([^"]+)"/g)) {
      if (/^https:\/\//.test(href)) continue;
      expect(href, `${page}: ${href}`).toMatch(/^[/#]/);
      if (href === "/demo") continue; // the redirect in _redirects
      const [pathPart, hash] = href.split("#");
      const target = pathPart ? fileFor(pathPart) : page;
      expect(target, `${page}: ${href}`).not.toBeNull();
      if (hash) expect(ids(read(target!)).has(hash), `${page}: ${href}`).toBe(true);
    }
  });

  it("sends every demo link through the one /demo redirect", () => {
    const rules = read("_redirects")
      .split("\n")
      .filter((line) => line.trim() && !line.startsWith("#"));
    expect(rules).toHaveLength(1);
    expect(rules[0]).toMatch(/^\/demo https:\/\/[a-z0-9.-]+\/\S* 302$/);
    for (const page of ["index.html", "features.html"]) {
      expect(read(page)).toContain('href="/demo"');
      // No page hard-codes the demo's address.
      expect(read(page)).not.toContain("freshbos-demo");
    }
  });

  it.each(pages)(
    "%s says BosBooks isn't affiliated with FreshBooks wherever it names it",
    (page) => {
      const html = read(page);
      if (!html.includes("FreshBooks")) return;
      expect(html).toMatch(/not\s+affiliated\s+with\s+(or\s+endorsed\s+by\s+)?FreshBooks/);
    },
  );
});
