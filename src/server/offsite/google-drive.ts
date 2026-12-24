/**
 * Google Drive client for off-site backups (#939), built on `fetch` so it runs inside the
 * business Durable Object.
 *
 * - Uses the non-sensitive `drive.file` scope (BosBooks only sees folders and files it creates).
 * - Resumable uploads (`uploadType=resumable`) in multiples of 256 KiB, holding only one chunk in
 *   memory at a time so the 128 MB Durable Object limit holds.
 * - Maps logical keys (`backups/bosbooks-<time>/database.sql.enc`, `files/<key>.enc`) to nested
 *   Drive folders under the chosen root folder ID, caching folder IDs per client instance.
 * - Enforces HTTPS + public host SSRF guards + no-redirect protections (allowing only HTTP 308
 *   "Resume Incomplete" during resumable chunk uploads).
 * - Refreshes access tokens via the stored refresh token; treats `invalid_grant` as a reconnect
 *   required error so backups fail clearly and notify the owner once.
 */
import {
  BodyTooLargeError,
  readBodyPrefix,
  readLimitedBytes,
  readLimitedText,
} from "../request-body";
import { isIpv4, publicHostProblem, resolvedHostProblem } from "../webhooks/destination";
import type { HostResolver } from "../webhooks/destination";
import { OffsiteStorageError } from "./destination";
import type { OffsiteDestination, OffsiteUploadWriter } from "./destination";
import { MAX_RESPONSE_BYTES } from "./s3-client";
import type { Fetch } from "./s3-client";

export const GOOGLE_DRIVE_SCOPE = "https://www.googleapis.com/auth/drive.file";
export const GOOGLE_AUTHORIZE_URL = "https://accounts.google.com/o/oauth2/v2/auth";
export const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
export const GOOGLE_DRIVE_API_BASE = "https://www.googleapis.com/drive/v3";
export const GOOGLE_DRIVE_UPLOAD_BASE = "https://www.googleapis.com/upload/drive/v3";

const DRIVE_FOLDER_MIME = "application/vnd.google-apps.folder";
const REQUEST_TIMEOUT_MS = 120_000;
const ERROR_BODY_BYTES = 16 * 1024;
/** Google Drive resumable upload chunks MUST be a multiple of 256 KiB. */
export const DRIVE_CHUNK_GRANULARITY = 256 * 1024;
/** Default resumable upload chunk size (8 MiB = 32 * 256 KiB). One chunk is held in memory at a time. */
export const DRIVE_CHUNK_BYTES = 8 * 1024 * 1024;
/** Refresh cached access token this many ms before it expires. */
const TOKEN_REFRESH_SKEW_MS = 60_000;

export const DEFAULT_GOOGLE_FOLDER_NAME = "BosBooks Backups";
/**
 * The default folder name before the rename to BosBooks. Connecting with the default name keeps
 * using a folder with this name when one exists, so earlier backups stay where restore looks.
 */
export const LEGACY_GOOGLE_FOLDER_NAME = "Freshbos Backups";

export type GoogleHosts = {
  authorizeUrl: string;
  tokenUrl: string;
  driveApiBase: string;
  driveUploadBase: string;
  allowLocal: boolean;
};

export const GOOGLE_HOSTS: GoogleHosts = {
  authorizeUrl: GOOGLE_AUTHORIZE_URL,
  tokenUrl: GOOGLE_TOKEN_URL,
  driveApiBase: GOOGLE_DRIVE_API_BASE,
  driveUploadBase: GOOGLE_DRIVE_UPLOAD_BASE,
  allowLocal: false,
};

export type GoogleOAuthApp = {
  clientId: string;
  clientSecret: string;
};

/** Reads GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET from runtime env vars, or returns null. */
export function googleOAuthApp(env?: { vars?: Record<string, unknown> }): GoogleOAuthApp | null {
  const clientId =
    typeof env?.vars?.GOOGLE_CLIENT_ID === "string" ? env.vars.GOOGLE_CLIENT_ID.trim() : "";
  const clientSecret =
    typeof env?.vars?.GOOGLE_CLIENT_SECRET === "string" ? env.vars.GOOGLE_CLIENT_SECRET.trim() : "";
  if (!clientId || !clientSecret) return null;
  return { clientId, clientSecret };
}

function parseHttpOrigin(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  try {
    const url = new URL(value.trim());
    return url.protocol === "http:" || url.protocol === "https:" ? url.origin : null;
  } catch {
    return null;
  }
}

/**
 * Resolves Google OAuth & Drive API hosts. `GOOGLE_OAUTH_BASE_URL` and
 * `GOOGLE_DRIVE_API_BASE_URL` are honoured ONLY when `production` is false (`ENVIRONMENT=development`);
 * production always uses real Google endpoints.
 */
export function googleHosts(env?: {
  production?: boolean;
  vars?: Record<string, unknown>;
}): GoogleHosts {
  if (!env || env.production !== false) return GOOGLE_HOSTS;
  const oauthOrigin = parseHttpOrigin(env.vars?.GOOGLE_OAUTH_BASE_URL);
  const driveOrigin = parseHttpOrigin(env.vars?.GOOGLE_DRIVE_API_BASE_URL);
  if (!oauthOrigin && !driveOrigin) return GOOGLE_HOSTS;
  return {
    authorizeUrl: oauthOrigin ? `${oauthOrigin}/o/oauth2/v2/auth` : GOOGLE_AUTHORIZE_URL,
    tokenUrl: oauthOrigin ? `${oauthOrigin}/token` : GOOGLE_TOKEN_URL,
    driveApiBase: driveOrigin ? `${driveOrigin}/drive/v3` : GOOGLE_DRIVE_API_BASE,
    driveUploadBase: driveOrigin ? `${driveOrigin}/upload/drive/v3` : GOOGLE_DRIVE_UPLOAD_BASE,
    allowLocal: true,
  };
}

export class GoogleDriveError extends OffsiteStorageError {
  override name = "GoogleDriveError";
  constructor(
    message: string,
    status: number,
    code: string | null = null,
    options?: { reconnectRequired?: boolean },
  ) {
    super(message, status, code, options);
  }
}

const safeCode = (code: string | undefined) =>
  code && /^[A-Za-z0-9._-]{1,64}$/.test(code) ? code : null;

const safeMessage = (message: string | undefined) =>
  (message ?? "")
    .replaceAll(/<[^>]*>/g, "")
    .replaceAll(/[\u0000-\u001f\u007f]+/g, " ")
    .trim()
    .slice(0, 200);

function isLocalHost(host: string): boolean {
  return host === "localhost" || host === "127.0.0.1" || host === "[::1]";
}

/** Escapes a string literal for Google Drive API `q=` single-quoted strings. */
function escapeDriveQuery(value: string): string {
  return value.replaceAll("\\", String.raw`\\`).replaceAll("'", String.raw`\'`);
}

/** Aligns a requested chunk size up to a positive multiple of 256 KiB. */
export function alignDriveChunkBytes(requested: number): number {
  const n = Math.max(DRIVE_CHUNK_GRANULARITY, Math.floor(requested));
  return Math.ceil(n / DRIVE_CHUNK_GRANULARITY) * DRIVE_CHUNK_GRANULARITY;
}

/** Validates an outbound URL against HTTPS, public-host SSRF, and optional DNS resolution. */
function createUrlChecker(options: { resolve?: HostResolver; allowLocal?: boolean }) {
  const checkedHosts = new Map<string, Promise<void>>();

  return async function checkUrl(rawUrl: string): Promise<URL> {
    let url: URL;
    try {
      url = new URL(rawUrl);
    } catch {
      throw new GoogleDriveError("Invalid Google Drive URL", 0);
    }
    const host = url.hostname;
    const devLocal = Boolean(options.allowLocal && isLocalHost(host));
    if (url.protocol !== "https:" && !(devLocal && url.protocol === "http:")) {
      throw new GoogleDriveError("Google Drive URL must use https://", 0);
    }
    if (devLocal) return url;
    let pending = checkedHosts.get(host);
    if (!pending) {
      pending = (async () => {
        const problem = publicHostProblem(host);
        if (problem) throw new GoogleDriveError(`The host isn't allowed: ${problem}`, 0);
        if (!options.resolve || host.startsWith("[") || isIpv4(host)) return;
        let resolved: Awaited<ReturnType<typeof resolvedHostProblem>>;
        try {
          resolved = await resolvedHostProblem(host.replace(/\.$/, ""), options.resolve);
        } catch (err) {
          checkedHosts.delete(host);
          throw new GoogleDriveError(
            `Couldn't look up ${host}: ${err instanceof Error ? err.message : String(err)}`,
            0,
          );
        }
        if (resolved) {
          checkedHosts.delete(host);
          throw new GoogleDriveError(`The host isn't allowed: ${resolved.error}`, 0);
        }
      })();
      checkedHosts.set(host, pending);
    }
    await pending;
    return url;
  };
}

function parseGoogleErrorBody(text: string): { code: string | null; message: string } {
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    // OAuth token error format: { error: "invalid_grant", error_description: "..." }
    if (typeof parsed.error === "string") {
      return {
        code: safeCode(parsed.error),
        message: safeMessage(
          typeof parsed.error_description === "string" ? parsed.error_description : undefined,
        ),
      };
    }
    // Drive API error format: { error: { code, message, errors: [{ reason }] } }
    if (parsed.error && typeof parsed.error === "object") {
      const e = parsed.error as Record<string, unknown>;
      const firstReason =
        Array.isArray(e.errors) && e.errors[0] && typeof e.errors[0] === "object"
          ? (e.errors[0] as Record<string, unknown>).reason
          : undefined;
      return {
        code: safeCode(typeof firstReason === "string" ? firstReason : undefined),
        message: safeMessage(typeof e.message === "string" ? e.message : undefined),
      };
    }
  } catch {
    // Non-JSON error body: fall through without exposing raw HTML/body.
  }
  return { code: null, message: "" };
}

/** Builds the Google OAuth 2.0 authorization URL using the non-sensitive `drive.file` scope. */
export function buildGoogleAuthorizeUrl(params: {
  clientId: string;
  redirectUri: string;
  state: string;
  hosts?: GoogleHosts;
}): string {
  const url = new URL((params.hosts ?? GOOGLE_HOSTS).authorizeUrl);
  url.searchParams.set("client_id", params.clientId);
  url.searchParams.set("redirect_uri", params.redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", GOOGLE_DRIVE_SCOPE);
  url.searchParams.set("access_type", "offline");
  url.searchParams.set("prompt", "consent");
  url.searchParams.set("include_granted_scopes", "true");
  url.searchParams.set("state", params.state);
  return url.toString();
}

export type GoogleTokenResponse = {
  accessToken: string;
  refreshToken: string | null;
  expiresAt: number;
};

async function requestGoogleToken(
  body: URLSearchParams,
  fetchImpl: Fetch,
  options: { hosts?: GoogleHosts; resolve?: HostResolver; now?: () => number },
): Promise<GoogleTokenResponse> {
  const hosts = options.hosts ?? GOOGLE_HOSTS;
  const checkUrl = createUrlChecker({ resolve: options.resolve, allowLocal: hosts.allowLocal });
  const url = await checkUrl(hosts.tokenUrl);
  let res: Response;
  try {
    res = await fetchImpl(url.toString(), {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: body.toString(),
      redirect: "manual",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (err) {
    throw new GoogleDriveError(
      `Couldn't reach Google OAuth: ${err instanceof Error ? err.message : String(err)}`,
      0,
    );
  }
  if (res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400)) {
    await res.body?.cancel().catch(() => undefined);
    throw new GoogleDriveError(
      `Google OAuth answered with a redirect (${res.status || "3xx"}), which isn't followed.`,
      res.status,
    );
  }
  if (!res.ok) {
    const text = await readBodyPrefix(res, ERROR_BODY_BYTES);
    const { code, message } = parseGoogleErrorBody(text);
    if (code === "invalid_grant") {
      throw new GoogleDriveError(
        "Google Drive access expired or was revoked. Reconnect Google Drive in Settings → Backups.",
        res.status,
        "invalid_grant",
        { reconnectRequired: true },
      );
    }
    throw new GoogleDriveError(
      `Google OAuth token request failed: ${res.status}${code ? ` ${code}` : ""}${message ? `: ${message}` : ""}`,
      res.status,
      code,
    );
  }
  let text: string;
  try {
    text = await readLimitedText(res, MAX_RESPONSE_BYTES);
  } catch (err) {
    if (err instanceof BodyTooLargeError) {
      throw new GoogleDriveError("Google OAuth's answer was too large", res.status);
    }
    throw err;
  }
  let json: Record<string, unknown>;
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new GoogleDriveError("Google OAuth returned invalid JSON", res.status);
  }
  const accessToken = typeof json.access_token === "string" ? json.access_token : "";
  if (!accessToken) {
    throw new GoogleDriveError("Google OAuth did not return an access token", res.status);
  }
  const expiresIn =
    typeof json.expires_in === "number" && json.expires_in > 0 ? json.expires_in : 3600;
  const refreshToken =
    typeof json.refresh_token === "string" && json.refresh_token ? json.refresh_token : null;
  const now = options.now ?? Date.now;
  return {
    accessToken,
    refreshToken,
    expiresAt: now() + expiresIn * 1000,
  };
}

/** Exchanges an OAuth authorization code for an access token and refresh token. */
export async function exchangeGoogleCode(
  params: {
    clientId: string;
    clientSecret: string;
    code: string;
    redirectUri: string;
  },
  fetchImpl: Fetch = (input, init) => fetch(input, init),
  options: { hosts?: GoogleHosts; resolve?: HostResolver; now?: () => number } = {},
): Promise<GoogleTokenResponse> {
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    client_id: params.clientId,
    client_secret: params.clientSecret,
    code: params.code,
    redirect_uri: params.redirectUri,
  });
  return requestGoogleToken(body, fetchImpl, options);
}

/** Best-effort lookup of the connected Google Drive user's email address using `drive.file`. */
export async function fetchGoogleDriveAccountEmail(
  accessToken: string,
  fetchImpl: Fetch = (input, init) => fetch(input, init),
  options: { hosts?: GoogleHosts; resolve?: HostResolver } = {},
): Promise<string | null> {
  const hosts = options.hosts ?? GOOGLE_HOSTS;
  const checkUrl = createUrlChecker({ resolve: options.resolve, allowLocal: hosts.allowLocal });
  try {
    const url = await checkUrl(`${hosts.driveApiBase}/about?fields=user(emailAddress)`);
    const res = await fetchImpl(url.toString(), {
      method: "GET",
      headers: { authorization: `Bearer ${accessToken}` },
      redirect: "manual",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      return null;
    }
    const text = await readLimitedText(res, ERROR_BODY_BYTES);
    const json = JSON.parse(text) as { user?: { emailAddress?: unknown } };
    return typeof json.user?.emailAddress === "string" && json.user.emailAddress.trim()
      ? json.user.emailAddress.trim().slice(0, 200)
      : null;
  } catch {
    return null;
  }
}

/**
 * Finds an existing top-level backup folder created by BosBooks (visible under `drive.file`), or
 * creates one with `folderName` in Drive root.
 */
export async function findOrCreateGoogleBackupFolder(
  accessToken: string,
  folderName: string,
  fetchImpl: Fetch = (input, init) => fetch(input, init),
  options: { hosts?: GoogleHosts; resolve?: HostResolver } = {},
): Promise<{ id: string; name: string }> {
  const hosts = options.hosts ?? GOOGLE_HOSTS;
  const checkUrl = createUrlChecker({ resolve: options.resolve, allowLocal: hosts.allowLocal });
  const name = folderName.trim().slice(0, 100) || DEFAULT_GOOGLE_FOLDER_NAME;
  const lookup = { hosts, checkUrl };

  // The default name finds a folder made before the rename first, so a reconnect keeps its backups.
  const candidates =
    name === DEFAULT_GOOGLE_FOLDER_NAME ? [LEGACY_GOOGLE_FOLDER_NAME, name] : [name];
  for (const candidate of candidates) {
    const existing = await findTopLevelFolder(accessToken, candidate, fetchImpl, lookup);
    if (existing) return existing;
  }

  const createUrl = new URL(`${hosts.driveApiBase}/files`);
  createUrl.searchParams.set("fields", "id,name");
  await checkUrl(createUrl.toString());
  const createRes = await fetchImpl(createUrl.toString(), {
    method: "POST",
    headers: {
      authorization: `Bearer ${accessToken}`,
      "content-type": "application/json; charset=UTF-8",
    },
    body: JSON.stringify({ name, mimeType: DRIVE_FOLDER_MIME }),
    redirect: "manual",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (createRes.type === "opaqueredirect" || (createRes.status >= 300 && createRes.status < 400)) {
    await createRes.body?.cancel().catch(() => undefined);
    throw new GoogleDriveError(
      "Google Drive answered with a redirect, which isn't followed.",
      createRes.status,
    );
  }
  if (!createRes.ok) {
    const text = await readBodyPrefix(createRes, ERROR_BODY_BYTES);
    const { code, message } = parseGoogleErrorBody(text);
    throw new GoogleDriveError(
      `Couldn't create Google Drive folder: ${createRes.status}${code ? ` ${code}` : ""}${message ? `: ${message}` : ""}`,
      createRes.status,
      code,
    );
  }
  const created = JSON.parse(await readLimitedText(createRes, MAX_RESPONSE_BYTES)) as {
    id?: string;
    name?: string;
  };
  if (!created.id) {
    throw new GoogleDriveError("Google Drive did not return a folder ID", createRes.status);
  }
  return { id: created.id, name: created.name || name };
}

/** A folder named `name` in Drive root that BosBooks can see, or null. */
async function findTopLevelFolder(
  accessToken: string,
  name: string,
  fetchImpl: Fetch,
  { hosts, checkUrl }: { hosts: GoogleHosts; checkUrl: (url: string) => Promise<unknown> },
): Promise<{ id: string; name: string } | null> {
  const listUrl = new URL(`${hosts.driveApiBase}/files`);
  listUrl.searchParams.set(
    "q",
    `'root' in parents and name = '${escapeDriveQuery(name)}' and mimeType = '${DRIVE_FOLDER_MIME}' and trashed = false`,
  );
  listUrl.searchParams.set("fields", "files(id,name)");
  listUrl.searchParams.set("pageSize", "10");
  listUrl.searchParams.set("spaces", "drive");

  await checkUrl(listUrl.toString());
  const listRes = await fetchImpl(listUrl.toString(), {
    method: "GET",
    headers: { authorization: `Bearer ${accessToken}` },
    redirect: "manual",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (listRes.type === "opaqueredirect" || (listRes.status >= 300 && listRes.status < 400)) {
    await listRes.body?.cancel().catch(() => undefined);
    throw new GoogleDriveError(
      "Google Drive answered with a redirect, which isn't followed.",
      listRes.status,
    );
  }
  if (!listRes.ok) {
    const text = await readBodyPrefix(listRes, ERROR_BODY_BYTES);
    const { code, message } = parseGoogleErrorBody(text);
    throw new GoogleDriveError(
      `Couldn't list Google Drive folders: ${listRes.status}${code ? ` ${code}` : ""}${message ? `: ${message}` : ""}`,
      listRes.status,
      code,
    );
  }
  const listJson = JSON.parse(await readLimitedText(listRes, MAX_RESPONSE_BYTES)) as {
    files?: Array<{ id?: string; name?: string }>;
  };
  const existing = listJson.files?.find((f) => typeof f.id === "string" && f.id);
  return existing?.id ? { id: existing.id, name: existing.name || name } : null;
}

export type GoogleDriveConfig = {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  rootFolderId: string;
};

export type GoogleDriveClientOptions = {
  hosts?: GoogleHosts;
  resolve?: HostResolver;
  now?: () => number;
  /** Optional callback if Google rotates the refresh token during a token refresh. */
  onRefreshToken?: (newRefreshToken: string) => void;
};

type DriveFileItem = {
  id: string;
  name: string;
  mimeType?: string;
};

function splitKey(key: string): { folders: string[]; fileName: string } {
  const parts = key
    .replaceAll(/^\/+|\/+$/g, "")
    .split("/")
    .filter(Boolean);
  if (parts.length === 0) throw new GoogleDriveError("Empty storage key", 400);
  return {
    folders: parts.slice(0, -1),
    fileName: parts[parts.length - 1]!,
  };
}

function splitFolderPrefix(prefix: string): string[] {
  return prefix
    .replaceAll(/^\/+|\/+$/g, "")
    .split("/")
    .filter(Boolean);
}

/**
 * Creates a Google Drive off-site backup destination implementing `OffsiteDestination`.
 */
export function createGoogleDriveClient(
  config: GoogleDriveConfig,
  fetchImpl: Fetch = (input, init) => fetch(input, init),
  options: GoogleDriveClientOptions = {},
): OffsiteDestination {
  const hosts = options.hosts ?? GOOGLE_HOSTS;
  const now = options.now ?? Date.now;
  const checkUrl = createUrlChecker({ resolve: options.resolve, allowLocal: hosts.allowLocal });
  const uploadOrigin = new URL(hosts.driveUploadBase).origin;

  let cachedToken: { accessToken: string; expiresAt: number } | null = null;
  let refreshToken = config.refreshToken;
  /** Cache of `${parentId}/${folderName}` -> `folderId` for the lifetime of this client. */
  const folderCache = new Map<string, string>();

  async function getAccessToken(forceRefresh = false): Promise<string> {
    if (!forceRefresh && cachedToken && cachedToken.expiresAt - TOKEN_REFRESH_SKEW_MS > now()) {
      return cachedToken.accessToken;
    }
    const body = new URLSearchParams({
      grant_type: "refresh_token",
      client_id: config.clientId,
      client_secret: config.clientSecret,
      refresh_token: refreshToken,
    });
    const tokens = await requestGoogleToken(body, fetchImpl, {
      hosts,
      resolve: options.resolve,
      now,
    });
    cachedToken = { accessToken: tokens.accessToken, expiresAt: tokens.expiresAt };
    if (tokens.refreshToken && tokens.refreshToken !== refreshToken) {
      refreshToken = tokens.refreshToken;
      options.onRefreshToken?.(refreshToken);
    }
    return cachedToken.accessToken;
  }

  async function sendDrive(
    rawUrl: string,
    init: {
      method: string;
      headers?: Record<string, string>;
      body?: Uint8Array | string;
      /** True only for intermediate resumable upload chunks where HTTP 308 is expected. */
      allow308?: boolean;
      /** Skip Authorization header (resumable session URIs carry their own session token). */
      skipAuth?: boolean;
    },
    retried = false,
  ): Promise<Response> {
    const url = await checkUrl(rawUrl);
    const headers = new Headers(init.headers);
    if (!init.skipAuth) {
      headers.set("authorization", `Bearer ${await getAccessToken()}`);
    }
    let res: Response;
    try {
      res = await fetchImpl(url.toString(), {
        method: init.method,
        headers,
        body:
          init.method === "GET" || init.method === "HEAD" || init.body === undefined
            ? undefined
            : (init.body as BodyInit),
        // Never follow redirects automatically.
        redirect: "manual",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      throw new GoogleDriveError(
        `Couldn't reach Google Drive: ${err instanceof Error ? err.message : String(err)}`,
        0,
      );
    }

    if (res.status === 401 && !retried && !init.skipAuth) {
      await res.body?.cancel().catch(() => undefined);
      await getAccessToken(true);
      return sendDrive(rawUrl, init, true);
    }

    if (init.allow308 && res.status === 308) {
      return res;
    }

    if (res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400)) {
      await res.body?.cancel().catch(() => undefined);
      throw new GoogleDriveError(
        `Google Drive answered with a redirect (${res.status || "3xx"}), which isn't followed.`,
        res.status,
      );
    }

    if (!res.ok) {
      const text = await readBodyPrefix(res, ERROR_BODY_BYTES);
      const { code, message } = parseGoogleErrorBody(text);
      throw new GoogleDriveError(
        `Google Drive ${init.method} failed: ${res.status}${code ? ` ${code}` : ""}${message ? `: ${message}` : ""}`,
        res.status,
        code,
      );
    }
    return res;
  }

  async function jsonOf<T>(res: Response): Promise<T> {
    let text: string;
    try {
      text = await readLimitedText(res, MAX_RESPONSE_BYTES);
    } catch (err) {
      if (err instanceof BodyTooLargeError) {
        throw new GoogleDriveError("Google Drive's answer was too large", res.status);
      }
      throw err;
    }
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new GoogleDriveError("Google Drive returned invalid JSON", res.status);
    }
  }

  async function queryFiles(
    q: string,
    fields = "nextPageToken,files(id,name,mimeType)",
  ): Promise<DriveFileItem[]> {
    const out: DriveFileItem[] = [];
    let pageToken: string | undefined;
    for (let page = 0; page < 1000; page++) {
      const url = new URL(`${hosts.driveApiBase}/files`);
      url.searchParams.set("q", q);
      url.searchParams.set("fields", fields);
      url.searchParams.set("pageSize", "1000");
      url.searchParams.set("spaces", "drive");
      if (pageToken) url.searchParams.set("pageToken", pageToken);
      const res = await sendDrive(url.toString(), { method: "GET" });
      const data = await jsonOf<{ files?: DriveFileItem[]; nextPageToken?: string }>(res);
      if (Array.isArray(data.files)) out.push(...data.files);
      if (!data.nextPageToken) break;
      pageToken = data.nextPageToken;
    }
    return out;
  }

  async function findFolder(parentId: string, name: string): Promise<string | null> {
    const cacheKey = `${parentId}/${name}`;
    const cached = folderCache.get(cacheKey);
    if (cached) return cached;
    const files = await queryFiles(
      `'${escapeDriveQuery(parentId)}' in parents and name = '${escapeDriveQuery(name)}' and mimeType = '${DRIVE_FOLDER_MIME}' and trashed = false`,
      "files(id,name)",
    );
    const id = files[0]?.id ?? null;
    if (id) folderCache.set(cacheKey, id);
    return id;
  }

  async function ensureFolder(parentId: string, name: string): Promise<string> {
    const existing = await findFolder(parentId, name);
    if (existing) return existing;
    const url = new URL(`${hosts.driveApiBase}/files`);
    url.searchParams.set("fields", "id,name");
    const res = await sendDrive(url.toString(), {
      method: "POST",
      headers: { "content-type": "application/json; charset=UTF-8" },
      body: JSON.stringify({ name, mimeType: DRIVE_FOLDER_MIME, parents: [parentId] }),
    });
    const created = await jsonOf<{ id?: string }>(res);
    if (!created.id)
      throw new GoogleDriveError("Google Drive did not return a folder ID", res.status);
    folderCache.set(`${parentId}/${name}`, created.id);
    return created.id;
  }

  async function findFolderPath(segments: string[]): Promise<string | null> {
    let parentId = config.rootFolderId;
    for (const seg of segments) {
      const next = await findFolder(parentId, seg);
      if (!next) return null;
      parentId = next;
    }
    return parentId;
  }

  async function ensureFolderPath(segments: string[]): Promise<string> {
    let parentId = config.rootFolderId;
    for (const seg of segments) {
      parentId = await ensureFolder(parentId, seg);
    }
    return parentId;
  }

  async function findFile(parentId: string, name: string): Promise<DriveFileItem | null> {
    const files = await queryFiles(
      `'${escapeDriveQuery(parentId)}' in parents and name = '${escapeDriveQuery(name)}' and mimeType != '${DRIVE_FOLDER_MIME}' and trashed = false`,
      "files(id,name,mimeType)",
    );
    return files[0] ?? null;
  }

  async function resolveExistingFile(key: string): Promise<DriveFileItem> {
    const { folders, fileName } = splitKey(key);
    const parentId = await findFolderPath(folders);
    if (!parentId) {
      throw new GoogleDriveError(`File not found in Google Drive: ${key}`, 404, "notFound");
    }
    const file = await findFile(parentId, fileName);
    if (!file) {
      throw new GoogleDriveError(`File not found in Google Drive: ${key}`, 404, "notFound");
    }
    return file;
  }

  /** Initiates a Google Drive resumable upload session (updating an existing file in place if present). */
  async function startResumableUpload(key: string): Promise<string> {
    const { folders, fileName } = splitKey(key);
    const parentId = await ensureFolderPath(folders);
    const existing = await findFile(parentId, fileName);
    const url = existing
      ? `${hosts.driveUploadBase}/files/${encodeURIComponent(existing.id)}?uploadType=resumable`
      : `${hosts.driveUploadBase}/files?uploadType=resumable`;
    const metadata = existing ? { name: fileName } : { name: fileName, parents: [parentId] };
    const res = await sendDrive(url, {
      method: existing ? "PATCH" : "POST",
      headers: {
        "content-type": "application/json; charset=UTF-8",
        "x-upload-content-type": "application/octet-stream",
      },
      body: JSON.stringify(metadata),
    });
    await res.body?.cancel().catch(() => undefined);
    const location = res.headers.get("location");
    if (!location) {
      throw new GoogleDriveError(
        "Google Drive didn't start the upload (no Location header)",
        res.status,
      );
    }
    const sessionUrl = await checkUrl(location);
    // Keep the resumable session URI bound to the same origin (or googleapis.com in production).
    if (sessionUrl.origin !== uploadOrigin) {
      throw new GoogleDriveError(
        "Google Drive returned an upload session on an unexpected host",
        res.status,
      );
    }
    return sessionUrl.toString();
  }

  async function uploadResumableChunk(
    sessionUri: string,
    chunk: Uint8Array,
    start: number,
    total: number | null,
  ): Promise<void> {
    const headers: Record<string, string> = {
      "content-type": "application/octet-stream",
      "content-length": String(chunk.byteLength),
    };
    if (chunk.byteLength > 0) {
      const end = start + chunk.byteLength - 1;
      headers["content-range"] = `bytes ${start}-${end}/${total === null ? "*" : total}`;
    } else if (total !== null) {
      headers["content-range"] = `bytes */${total}`;
    }
    const res = await sendDrive(sessionUri, {
      method: "PUT",
      headers,
      body: chunk,
      allow308: total === null,
      skipAuth: true,
    });
    await res.body?.cancel().catch(() => undefined);
    if (total === null && res.status !== 308 && !res.ok) {
      throw new GoogleDriveError(
        `Google Drive chunk upload returned unexpected status ${res.status}`,
        res.status,
      );
    }
  }

  async function abortResumableUpload(sessionUri: string): Promise<void> {
    try {
      const url = await checkUrl(sessionUri);
      const res = await fetchImpl(url.toString(), {
        method: "DELETE",
        redirect: "manual",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      await res.body?.cancel().catch(() => undefined);
    } catch {
      // Best effort cleanup.
    }
  }

  function createWriter(key: string, requestedPartBytes = DRIVE_CHUNK_BYTES): OffsiteUploadWriter {
    const chunkBytes = alignDriveChunkBytes(requestedPartBytes);
    let buffer = new Uint8Array(chunkBytes);
    let filled = 0;
    let offset = 0;
    let bytes = 0;
    let sessionUri: string | null = null;

    async function flush(final: boolean): Promise<void> {
      sessionUri ??= await startResumableUpload(key);
      const payload = buffer.subarray(0, filled);
      const total = final ? offset + filled : null;
      await uploadResumableChunk(sessionUri, payload, offset, total);
      offset += filled;
      filled = 0;
    }

    return {
      get bytes() {
        return bytes;
      },
      async write(data: Uint8Array): Promise<void> {
        let at = 0;
        bytes += data.byteLength;
        while (at < data.byteLength) {
          // Flush only when a full 256 KiB-aligned chunk is ready AND more data follows, so the
          // final chunk on close() is always non-empty (when total > 0) with exact total size.
          if (filled === chunkBytes) {
            await flush(false);
          }
          const take = Math.min(chunkBytes - filled, data.byteLength - at);
          buffer.set(data.subarray(at, at + take), filled);
          filled += take;
          at += take;
        }
      },
      async close(): Promise<void> {
        await flush(true);
        buffer = new Uint8Array();
      },
      async abort(): Promise<void> {
        buffer = new Uint8Array();
        if (sessionUri) {
          await abortResumableUpload(sessionUri);
          sessionUri = null;
        }
      },
    };
  }

  async function listRecursive(folderId: string, prefix: string, out: string[]): Promise<void> {
    const children = await queryFiles(
      `'${escapeDriveQuery(folderId)}' in parents and trashed = false`,
      "nextPageToken,files(id,name,mimeType)",
    );
    for (const child of children) {
      if (child.mimeType === DRIVE_FOLDER_MIME) {
        folderCache.set(`${folderId}/${child.name}`, child.id);
        await listRecursive(child.id, `${prefix}${child.name}/`, out);
      } else {
        out.push(`${prefix}${child.name}`);
      }
    }
  }

  function evictFolderFromCache(folderId: string): void {
    for (const [k, v] of folderCache) {
      if (v === folderId || k.startsWith(`${folderId}/`)) {
        folderCache.delete(k);
      }
    }
  }

  return {
    provider: "google_drive" as const,

    async putBytes(key: string, body: Uint8Array): Promise<void> {
      const sessionUri = await startResumableUpload(key);
      try {
        await uploadResumableChunk(sessionUri, body, 0, body.byteLength);
      } catch (err) {
        await abortResumableUpload(sessionUri);
        throw err;
      }
    },

    putStream(key: string, partBytes = DRIVE_CHUNK_BYTES): OffsiteUploadWriter {
      return createWriter(key, partBytes);
    },

    async getObject(key: string): Promise<Uint8Array> {
      const file = await resolveExistingFile(key);
      const res = await sendDrive(
        `${hosts.driveApiBase}/files/${encodeURIComponent(file.id)}?alt=media`,
        { method: "GET" },
      );
      try {
        return await readLimitedBytes(res, MAX_RESPONSE_BYTES);
      } catch (err) {
        if (err instanceof BodyTooLargeError) {
          throw new GoogleDriveError("Google Drive's answer was too large", res.status);
        }
        throw err;
      }
    },

    async getObjectStream(key: string): Promise<ReadableStream<Uint8Array>> {
      const file = await resolveExistingFile(key);
      const res = await sendDrive(
        `${hosts.driveApiBase}/files/${encodeURIComponent(file.id)}?alt=media`,
        { method: "GET" },
      );
      return (
        res.body ??
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.close();
          },
        })
      );
    },

    async list(prefix: string, delimiter?: string): Promise<string[]> {
      const segments = splitFolderPrefix(prefix);
      const normalizedPrefix = segments.length > 0 ? `${segments.join("/")}/` : "";
      const folderId = await findFolderPath(segments);
      if (!folderId) return [];
      if (delimiter === "/") {
        const folders = await queryFiles(
          `'${escapeDriveQuery(folderId)}' in parents and mimeType = '${DRIVE_FOLDER_MIME}' and trashed = false`,
          "nextPageToken,files(id,name)",
        );
        for (const f of folders) folderCache.set(`${folderId}/${f.name}`, f.id);
        return folders.map((f) => `${normalizedPrefix}${f.name}/`).sort();
      }
      const out: string[] = [];
      await listRecursive(folderId, normalizedPrefix, out);
      return out.sort();
    },

    async delete(key: string): Promise<void> {
      const file = await resolveExistingFile(key);
      const res = await sendDrive(`${hosts.driveApiBase}/files/${encodeURIComponent(file.id)}`, {
        method: "DELETE",
      });
      await res.body?.cancel().catch(() => undefined);
    },

    async deleteFolder(folderPrefix: string): Promise<void> {
      const segments = splitFolderPrefix(folderPrefix);
      if (segments.length === 0) return;
      const folderId = await findFolderPath(segments);
      if (!folderId) return;
      const res = await sendDrive(`${hosts.driveApiBase}/files/${encodeURIComponent(folderId)}`, {
        method: "DELETE",
      });
      await res.body?.cancel().catch(() => undefined);
      evictFolderFromCache(folderId);
    },

    async testConnection(prefix: string): Promise<void> {
      const key = `${prefix}.bosbooks-connection-test`;
      await this.putBytes(key, new TextEncoder().encode("BosBooks connection test\n"));
      await this.list(prefix, "/");
      await this.delete(key);
    },
  };
}
