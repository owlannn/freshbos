/**
 * BosBooks was called Freshbos until v0.8.26, and its cookies and headers were named after it
 * (`freshbos_session`, `freshbos.two_factor`, `X-Freshbos-Business`, …). They are named
 * `bosbooks…` now. So nobody is signed out and no tab loses its business:
 *
 * - every /api request is read with the new names (withCurrentNames): an old cookie or header
 *   is copied to its new name when the request doesn't carry the new one;
 * - every /api answer that sets or clears a `bosbooks…` cookie also expires the old-named cookie
 *   the browser sent (withLegacyNames), so browsers move to the new names as cookies are rewritten;
 * - answer headers a page reads (X-BosBooks-Business-Switched, X-BosBooks-Not-Member) are sent
 *   under the old names too, for a page an older build still has open.
 */

/** `freshbos_x` / `freshbos.x` (optionally `__Secure-`/`__Host-` prefixed) and its new name. */
const LEGACY_COOKIE = /^(__Secure-|__Host-)?freshbos([._].+)$/;
const CURRENT_COOKIE = /^(__Secure-|__Host-)?bosbooks([._].+)$/;

/** Request headers renamed, new name → old name. */
const RENAMED_REQUEST_HEADERS: Record<string, string> = {
  "x-bosbooks-business": "x-freshbos-business",
};

/** Answer headers also sent under their old name, new name → old name. */
const RENAMED_RESPONSE_HEADERS: Record<string, string> = {
  "X-BosBooks-Business-Switched": "X-Freshbos-Business-Switched",
  "X-BosBooks-Not-Member": "X-Freshbos-Not-Member",
};

/** The old name of a cookie BosBooks sets, or null when it never had one. */
export function legacyCookieName(name: string): string | null {
  const m = CURRENT_COOKIE.exec(name);
  return m ? `${m[1] ?? ""}freshbos${m[2]}` : null;
}

function cookiePairs(cookie: string): Array<[string, string]> {
  return cookie
    .split(";")
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const eq = part.indexOf("=");
      return eq < 0 ? [part, ""] : [part.slice(0, eq).trim(), part.slice(eq + 1)];
    });
}

/**
 * The Cookie header with each old-named cookie also under its new name (unless the new name is
 * there already), or null when nothing changes.
 */
export function cookieWithCurrentNames(cookie: string | null): string | null {
  if (!cookie || !cookie.includes("freshbos")) return null;
  const pairs = cookiePairs(cookie);
  const names = new Set(pairs.map(([name]) => name));
  const added: string[] = [];
  for (const [name, value] of pairs) {
    const m = LEGACY_COOKIE.exec(name);
    if (!m) continue;
    const current = `${m[1] ?? ""}bosbooks${m[2]}`;
    if (names.has(current)) continue;
    names.add(current);
    added.push(`${current}=${value}`);
  }
  return added.length ? [cookie.trim().replace(/;\s*$/, ""), ...added].join("; ") : null;
}

/** The request as BosBooks reads it now: old-named cookies and headers under their new names. */
export function withCurrentNames(request: Request): Request {
  const cookie = cookieWithCurrentNames(request.headers.get("cookie"));
  const headers: Array<[string, string]> = [];
  for (const [current, legacy] of Object.entries(RENAMED_REQUEST_HEADERS)) {
    const value = request.headers.get(legacy);
    if (value !== null && !request.headers.has(current)) headers.push([current, value]);
  }
  if (!cookie && !headers.length) return request;
  const next = new Headers(request.headers);
  if (cookie) next.set("cookie", cookie);
  for (const [name, value] of headers) next.set(name, value);
  return new Request(request, { headers: next });
}

/** The cookie names a Cookie header carries. */
function cookieNames(cookie: string | null): Set<string> {
  return new Set(cookie ? cookiePairs(cookie).map(([name]) => name) : []);
}

/**
 * Adds the old names to an answer (mutates `headers`): each `bosbooks…` cookie it sets or clears
 * also expires the old-named cookie the request carried, and renamed answer headers are repeated
 * under their old names.
 */
export function addLegacyNames(headers: Headers, request: Request): void {
  for (const [current, legacy] of Object.entries(RENAMED_RESPONSE_HEADERS)) {
    const value = headers.get(current);
    if (value !== null && !headers.has(legacy)) headers.set(legacy, value);
  }
  const setCookies = headers.getSetCookie();
  if (!setCookies.length) return;
  const sent = cookieNames(request.headers.get("cookie"));
  if (![...sent].some((name) => LEGACY_COOKIE.test(name))) return;
  const expired = new Set<string>();
  for (const header of setCookies) {
    const [pair = "", ...attributes] = header.split(";");
    const name = pair.slice(0, pair.indexOf("=")).trim();
    const legacy = legacyCookieName(name);
    if (!legacy || !sent.has(legacy) || expired.has(legacy)) continue;
    expired.add(legacy);
    // Same Path (and Domain, Secure) as the new cookie, so it names the same cookie the old one was.
    const kept = attributes
      .map((a) => a.trim())
      .filter((a) => /^(path|domain|secure|samesite|httponly)\b/i.test(a));
    headers.append("Set-Cookie", [`${legacy}=`, ...kept, "Max-Age=0"].join("; "));
  }
}
