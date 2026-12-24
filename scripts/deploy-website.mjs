#!/usr/bin/env node
/**
 * Deploys the website (website/public) as the `freshbos-website` Worker (docs/website.md).
 *
 *   BOSBOOKS_DEMO_URL=https://freshbos-demo.<subdomain>.workers.dev/ pnpm run deploy:website
 *
 * The repository keeps a placeholder demo address in website/public/_redirects, so no account's
 * subdomain is committed. This copies the site to .cloudflare/website, writes the given address into
 * the copy's /demo rule, and deploys the copy. Without BOSBOOKS_DEMO_URL it refuses to deploy.
 */
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(import.meta.dirname, "..");
const source = path.join(root, "website", "public");
const out = path.join(root, "website", ".cloudflare", "website");
// FRESHBOS_DEMO_URL: its name before the rename to BosBooks.
const demoUrl = (process.env.BOSBOOKS_DEMO_URL ?? process.env.FRESHBOS_DEMO_URL)?.trim();

if (!demoUrl || !/^https:\/\/[a-z0-9.-]+(\/\S*)?$/i.test(demoUrl)) {
  console.error(
    "Set BOSBOOKS_DEMO_URL to the demo's https address, e.g.\n" +
      "  BOSBOOKS_DEMO_URL=https://freshbos-demo.<your-subdomain>.workers.dev/ pnpm run deploy:website",
  );
  process.exit(1);
}

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
cpSync(source, out, { recursive: true });
const redirects = path.join(out, "_redirects");
const rules = readFileSync(redirects, "utf-8").replace(
  /^\/demo \S+ 302$/m,
  `/demo ${demoUrl.endsWith("/") ? demoUrl : `${demoUrl}/`} 302`,
);
if (!rules.includes(`/demo ${demoUrl}`)) {
  console.error("website/public/_redirects has no /demo rule to fill in.");
  process.exit(1);
}
writeFileSync(redirects, rules);
console.log(`Deploying the website with /demo -> ${demoUrl}`);

const result = spawnSync(
  "cf",
  ["deploy", path.relative(path.join(root, "website"), out), ...process.argv.slice(2)],
  {
    cwd: path.join(root, "website"),
    stdio: "inherit",
    shell: process.platform === "win32",
  },
);
process.exit(result.status ?? 1);
