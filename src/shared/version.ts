/** The running release (package.json version) and build commit, set at build time in vite.config.ts. */
declare const __BOSBOOKS_VERSION__: string;
declare const __BOSBOOKS_COMMIT__: string;
declare const __BOSBOOKS_REPOSITORY__: string;

export const APP_VERSION: string =
  typeof __BOSBOOKS_VERSION__ === "string" ? __BOSBOOKS_VERSION__ : "0.0.0";
export const APP_COMMIT: string =
  typeof __BOSBOOKS_COMMIT__ === "string" ? __BOSBOOKS_COMMIT__ : "dev";

/** The GitHub repository ("owner/name") this build came from, when known (vite.config.ts). */
export const APP_REPOSITORY: string =
  typeof __BOSBOOKS_REPOSITORY__ === "string" ? __BOSBOOKS_REPOSITORY__ : "";

/** Compares "1.2.3" style versions (a leading "v" is ignored). Negative when a < b. */
export function compareVersions(a: string, b: string): number {
  const parts = (v: string) =>
    v
      .trim()
      .replace(/^v/i, "")
      .split(/[.+-]/)
      .slice(0, 3)
      .map((n) => Number.parseInt(n, 10) || 0);
  const [pa, pb] = [parts(a), parts(b)];
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/**
 * How this front end compares with the server that answered (the database Durable Object), which can
 * run older code for a few minutes after a deploy (#1212). "server-updating": the server is older;
 * "page-outdated": this page was loaded before an update. Null when they match or a version is unknown.
 * Commits aren't compared: two commits of one version don't say which is newer.
 */
export function versionSkew(
  page: string,
  server: string | undefined,
): "server-updating" | "page-outdated" | null {
  if (!server || page === "0.0.0" || server === "0.0.0") return null;
  const d = compareVersions(server, page);
  return d < 0 ? "server-updating" : d > 0 ? "page-outdated" : null;
}
