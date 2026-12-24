/**
 * The business this tab shows (#290). Each tab keeps its own (sessionStorage), and every staff API
 * request it makes names it (`X-BosBooks-Business`), so switching business in one tab never moves
 * another tab's saves. The `bosbooks_business` cookie remembers the business switched to last, for
 * new tabs and for requests that can't carry a header (links, images, downloads).
 *
 * Client pages (/view, /sign, /portal, /c) use their own link's business instead
 * (src/client/pages/documents/portal-data.ts).
 */
const KEY = "bosbooks.business";
const ID = /^biz_[a-f0-9]{10}$/;
const COOKIE = "bosbooks_business";
/** The query parameter a switch loads the app with (switchBusiness). */
const SWITCH = "switchBusiness";
/** The names before the rename to BosBooks: still read, and moved to the new names. */
const LEGACY_KEY = "freshbos.business";
const LEGACY_COOKIE = "freshbos_business";

// Another history entry can change sessionStorage before this page even gets pagehide.
let pageBusiness: string | null = null;

function cookieBusiness(): string | null {
  const match =
    /(?:^|;\s*)bosbooks_business=([^;]+)/.exec(document.cookie) ??
    /(?:^|;\s*)freshbos_business=([^;]+)/.exec(document.cookie);
  const value = match?.[1] ? decodeURIComponent(match[1]) : null;
  return value && ID.test(value) ? value : null;
}

/** Writes the remembered business under the new cookie name and drops the old one. */
function writeCookie(businessId: string | null): void {
  document.cookie = businessId
    ? `${COOKIE}=${encodeURIComponent(businessId)}; Path=/; SameSite=Lax; Max-Age=31536000`
    : `${COOKIE}=; Path=/; SameSite=Lax; Max-Age=0`;
  document.cookie = `${LEGACY_COOKIE}=; Path=/; SameSite=Lax; Max-Age=0`;
}

/** The tab's business id, or null (the install's first business). */
export function tabBusiness(): string | null {
  if (typeof window === "undefined") return null;
  if (pageBusiness) return pageBusiness;
  try {
    let stored = window.sessionStorage.getItem(KEY);
    if (stored === null) {
      // A tab opened before the rename keeps its business.
      stored = window.sessionStorage.getItem(LEGACY_KEY);
      if (stored !== null) {
        window.sessionStorage.setItem(KEY, stored);
        window.sessionStorage.removeItem(LEGACY_KEY);
      }
    }
    return stored && ID.test(stored) ? stored : null;
  } catch {
    return null;
  }
}

/** The storage key for something of the tab's business: record ids repeat between them (#747). */
export function businessStorageKey(key: string): string {
  const business = tabBusiness();
  return business ? `${key}:${business}` : key;
}

/** Makes `businessId` this tab's business from now on (no reload), e.g. right after signing in. */
export function setTabBusiness(businessId: string): void {
  if (!ID.test(businessId)) return;
  if (installed) pageBusiness = businessId;
  try {
    window.sessionStorage.setItem(KEY, businessId);
  } catch {
    // The cookie the server set still says.
  }
}

/**
 * Opens a business in this tab (null: whichever the server picks) with a fresh load. Only that load
 * records it (takeSwitch), for the tab and as the last one: with unsaved changes the person can
 * still choose to stay, and this page's saves must then go on to the business it shows.
 */
export function switchBusiness(businessId: string | null): void {
  window.location.assign(`/?${SWITCH}=${encodeURIComponent(businessId ?? "")}`);
}

/** Records the switch this page was loaded for, and takes it out of the address. */
function takeSwitch(): void {
  const url = new URL(window.location.href);
  const to = url.searchParams.get(SWITCH);
  if (to === null) return;
  url.searchParams.delete(SWITCH);
  window.history.replaceState(window.history.state, "", url);
  if (to && !ID.test(to)) return;
  writeCookie(to || null);
  if (to) window.sessionStorage.setItem(KEY, to);
  else window.sessionStorage.removeItem(KEY);
}

/** Staff API paths (not the client pages' public and portal APIs). */
function isStaffApi(url: URL): boolean {
  return (
    url.origin === window.location.origin &&
    url.pathname.startsWith("/api/") &&
    !url.pathname.startsWith("/api/public/") &&
    !url.pathname.startsWith("/api/portal")
  );
}

/**
 * `url` naming the tab's business (`?business=`), for anything opened without the tab's header: a
 * link, a download, a print window, an image. Without it the request would follow the cookie (the
 * business switched to last in any tab), and record ids repeat between businesses (#747).
 */
export function tabUrl(url: string): string {
  const business = tabBusiness();
  if (!business || typeof window === "undefined") return url;
  let parsed: URL;
  try {
    parsed = new URL(url, window.location.href);
  } catch {
    return url;
  }
  if (!isStaffApi(parsed) || parsed.searchParams.has("business")) return url;
  parsed.searchParams.set("business", business);
  return parsed.origin === window.location.origin
    ? `${parsed.pathname}${parsed.search}${parsed.hash}`
    : parsed.toString();
}

let installed = false;

/**
 * Remembers the tab's business on its first load (the cookie's, as it was when the tab opened) and
 * adds `X-Freshbos-Business` to the tab's staff API requests.
 */
export function installTabBusiness(): void {
  if (installed || typeof window === "undefined") return;
  installed = true;
  try {
    takeSwitch();
    const fromUrl = new URLSearchParams(window.location.search).get("business");
    if (fromUrl && ID.test(fromUrl)) window.sessionStorage.setItem(KEY, fromUrl);
    else if (!window.sessionStorage.getItem(KEY)) {
      const fromCookie = cookieBusiness();
      if (fromCookie) window.sessionStorage.setItem(KEY, fromCookie);
    }
  } catch {
    // No sessionStorage: requests follow the cookie.
  }
  pageBusiness = tabBusiness();
  window.addEventListener("pageshow", (e) => {
    if (e.persisted && pageBusiness) setTabBusiness(pageBusiness);
  });
  // Links, downloads and print windows opened anywhere in the app name the tab's business too.
  const anchorClick = HTMLAnchorElement.prototype.click;
  HTMLAnchorElement.prototype.click = function click(this: HTMLAnchorElement) {
    const href = this.getAttribute("href");
    if (href) this.setAttribute("href", tabUrl(href));
    return anchorClick.call(this);
  };
  document.addEventListener(
    "click",
    (e) => {
      const a = (e.target as Element | null)?.closest?.("a[href]");
      const href = a?.getAttribute("href");
      if (a && href) a.setAttribute("href", tabUrl(href));
    },
    true,
  );
  const open = window.open.bind(window);
  window.open = (url?: string | URL, ...rest) =>
    open(typeof url === "string" ? tabUrl(url) : url, ...rest);
  const original = window.fetch.bind(window);
  window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
      window.location.href,
    );
    if (!isStaffApi(url)) return original(input, init);
    const business = tabBusiness();
    let response: Response;
    if (!business) response = await original(input, init);
    else {
      const headers = new Headers(
        init?.headers ?? (input instanceof Request ? input.headers : undefined),
      );
      if (!headers.has("X-BosBooks-Business")) headers.set("X-BosBooks-Business", business);
      response = await original(input, { ...init, headers });
    }
    await followBusinessChange(response, business);
    if (!business && movingFrom === null && url.pathname === "/api/auth/session" && response.ok)
      rememberSessionBusiness(
        await response
          .clone()
          .json()
          .catch(() => null),
      );
    return response;
  };
}

/**
 * A tab that opened without a business of its own (business #1, before anyone switched) keeps the
 * one its session answered from (#860). Otherwise its requests would follow the cookie, and a
 * switch in another tab would move this tab's saves to that business.
 */
export function rememberSessionBusiness(session: unknown): void {
  const id = (session as { businessId?: unknown } | null)?.businessId;
  if (typeof id !== "string" || !ID.test(id) || tabBusiness()) return;
  setTabBusiness(id);
}

/**
 * The tab's business is gone, or the person no longer belongs to it (#748): the server answered
 * from a business they do belong to (X-BosBooks-Business-Switched), or refused the tab's one. The
 * tab forgets it and starts again on the business the server chose.
 */
async function followBusinessChange(response: Response, business: string | null): Promise<void> {
  const switched =
    response.headers.get("X-BosBooks-Business-Switched") ??
    response.headers.get("X-Freshbos-Business-Switched");
  if (switched !== null) {
    if ((switched || null) === business) return;
    moveTab(switched || null);
    return;
  }
  // 410: the tab's demo has ended (docs/demo.md).
  if (!business || ![403, 404, 410].includes(response.status)) return;
  const body = (await response
    .clone()
    .json()
    .catch(() => null)) as { error?: string; business?: string; demo?: string } | null;
  if (
    body?.error === "Unknown business" ||
    body?.business === "denied" ||
    (response.status === 410 && body?.demo === "ended")
  )
    moveTab(null);
}

/**
 * Starts the tab again on `business` (null: whichever the server picks). Asked once per page: someone
 * who stays for their unsaved changes moves when they go to another page.
 */
function moveTab(business: string | null): void {
  if (movingFrom === window.location.pathname) return;
  movingFrom = window.location.pathname;
  switchBusiness(business);
}

let movingFrom: string | null = null;
