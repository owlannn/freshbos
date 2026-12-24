// Cloudflare config for the BosBooks website (website/public), read by the `cf` CLI.
// See docs/website.md. It's a Worker with static assets only: no Worker code, no bindings.
// Deploy from the repository root with `pnpm run deploy:website`.
import { defineConfig } from "cf/config";

export default defineConfig({
  worker: {
    name: "freshbos-website",
    compatibilityDate: "2026-12-01",
    assets: {
      // /features serves features.html; unknown paths get 404.html with a 404 status.
      htmlHandling: "auto-trailing-slash",
      notFoundHandling: "404-page",
    },
  },
});
