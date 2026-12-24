/**
 * Files the dev server must never serve. Vite answers a request for any file under the checkout
 * before the Worker sees it (so without sign-in), and a quick tunnel (*.trycloudflare.com, used for
 * the FreshBooks redirect and PayPal webhooks) makes the dev server public. The command-line tools
 * keep the whole local database and the FreshBooks OAuth token in `data/`, and `pnpm run backup`
 * writes to `backups/`.
 *
 * The folders are absolute paths of this checkout, so src/routes/api/backups/ and a checkout that
 * sits inside a folder named "data" aren't caught. Setting `server.fs.deny` replaces Vite's own
 * defaults, so they are repeated here.
 */
export function devServerDeniedFiles(root: string): string[] {
  const base = root.replaceAll("\\", "/").replace(/\/+$/, "");
  return [
    // Vite's defaults.
    ".env",
    ".env.*",
    "*.{crt,pem}",
    "**/.git/**",
    `${base}/data`,
    `${base}/data/**`,
    `${base}/backups`,
    `${base}/backups/**`,
    "*.sqlite*",
    "*token*.json",
  ];
}
