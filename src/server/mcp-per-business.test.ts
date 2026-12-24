/**
 * One MCP connector per business (#652, #290): business #1 at /api/mcp, another business at
 * /api/mcp/<businessId>, each its own OAuth protected resource. A connected app's token works only
 * at the endpoint (business) it was approved for.
 */
import { createHash, randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { createSecondBusiness, createTestApp, TEST_BUSINESS, TEST_OWNER } from "./test-utils";

const { handleWellKnown } = await import("./auth/forward");

type App = ReturnType<typeof createTestApp>;
const ORIGIN = "https://books.example.com";
const CALLBACK = "https://claude.ai/api/mcp/auth_callback";
const apps: App[] = [];
afterEach(() => {
  while (apps.length) apps.pop()!.close();
});

let ipCounter = 0;
const ip = () => `203.0.113.${(ipCounter++ % 250) + 1}`;

async function raw(app: App, path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  headers.set("cf-connecting-ip", ip());
  const res = await app.app.request(`${ORIGIN}${path}`, { ...init, headers });
  const text = await res.text();
  let json: any = {};
  try {
    json = JSON.parse(text);
  } catch {
    json = {};
  }
  return { status: res.status, json, headers: res.headers };
}

async function setUp(app: App, email: string, name: string) {
  const res = await app.request(
    "POST",
    "/api/setup",
    { business: { ...TEST_BUSINESS, name }, owner: { ...TEST_OWNER, email } },
    { "cf-connecting-ip": ip() },
  );
  expect(res.status, JSON.stringify(res.json)).toBe(200);
}

async function registerClaude(app: App): Promise<string> {
  const res = await raw(app, "/api/auth/oauth2/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: "Claude",
      redirect_uris: [CALLBACK],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
  });
  expect(res.status, JSON.stringify(res.json)).toBe(201);
  return res.json.client_id as string;
}

/** Authorize + consent (as the app's signed-in member) + code exchange, for `resource`. */
async function connectWithTokens(
  app: App,
  clientId: string,
  resource: string,
): Promise<{ accessToken: string; refreshToken: string }> {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const query = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: CALLBACK,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "s",
    scope: "mcp:read mcp:write offline_access",
    resource,
  });
  const az = await app.request("GET", `/api/auth/oauth2/authorize?${query}`);
  expect(az.status, JSON.stringify(az.json)).toBe(302);
  const location = new URL(az.headers.get("location")!, ORIGIN);
  const approved = await app.request("POST", "/api/auth/oauth2/consent", {
    accept: true,
    oauth_query: location.search.slice(1),
  });
  expect(approved.status, JSON.stringify(approved.json)).toBe(200);
  const code = new URL(approved.json.url).searchParams.get("code")!;
  const tokens = await raw(app, "/api/auth/oauth2/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: CALLBACK,
      code_verifier: verifier,
      client_id: clientId,
      resource,
    }).toString(),
  });
  expect(tokens.status, JSON.stringify(tokens.json)).toBe(200);
  return {
    accessToken: tokens.json.access_token as string,
    refreshToken: tokens.json.refresh_token as string,
  };
}

async function connect(app: App, clientId: string, resource: string): Promise<string> {
  return (await connectWithTokens(app, clientId, resource)).accessToken;
}

/** Business #1's id (from the directory). */
async function acmeBusinessId(app: App): Promise<string> {
  return (await app.request("GET", "/api/businesses")).json.data.find((b: any) => b.primary)
    .businessId;
}

const toolsList = (app: App, path: string, token: string) =>
  raw(app, path, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });

describe("an MCP connector per business", { timeout: 30_000 }, () => {
  it("binds each connected app's token to the business it was approved for", async () => {
    const acme = createTestApp();
    apps.push(acme);
    await setUp(acme, TEST_OWNER.email, "Acme Inc.");
    // Claude registered before the second business existed.
    const clientId = await registerClaude(acme);
    const globex = createSecondBusiness(acme);
    apps.push(globex);
    await setUp(globex, "owner@globex.example.com", "Globex Ltd.");
    const globexPath = `/api/mcp/${globex.businessId}`;

    const acmeToken = await connect(acme, clientId, `${ORIGIN}/api/mcp`);
    const globexToken = await connect(globex, clientId, `${ORIGIN}${globexPath}`);

    expect((await toolsList(acme, "/api/mcp", acmeToken)).status).toBe(200);
    expect((await toolsList(acme, globexPath, globexToken)).status).toBe(200);
    // Each token is for its own endpoint only.
    const crossed = await toolsList(acme, globexPath, acmeToken);
    expect(crossed.status).toBe(401);
    expect(crossed.headers.get("www-authenticate")).toContain(
      `resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource${globexPath}"`,
    );
    expect((await toolsList(acme, "/api/mcp", globexToken)).status).toBe(401);

    // Each endpoint describes itself.
    const metadata = async (path: string) => {
      await acme.request("GET", "/api/auth/session");
      const res = await handleWellKnown(new Request(`${ORIGIN}${path}`))!;
      expect(res.status).toBe(200);
      return (await res.json()) as { resource: string };
    };
    expect((await metadata(`/.well-known/oauth-protected-resource${globexPath}`)).resource).toBe(
      `${ORIGIN}${globexPath}`,
    );
    expect((await metadata("/.well-known/oauth-protected-resource/api/mcp")).resource).toBe(
      `${ORIGIN}/api/mcp`,
    );
    // No endpoint (#755): an unknown business, and business #1's own id (its endpoint is /api/mcp).
    for (const id of ["biz_0000000000", acme.businessId ?? (await acmeBusinessId(acme))]) {
      const none = await handleWellKnown(
        new Request(`${ORIGIN}/.well-known/oauth-protected-resource/api/mcp/${id}`),
      )!;
      expect(none.status).toBe(404);
    }
    // A connected app shows when it was last used (#755).
    const used = (await acme.request("GET", "/api/auth/connected-apps")).json.data[0];
    expect(used.lastUsedAt).toBeTruthy();
    // AI Assistants shows each business its own address.
    expect((await globex.request("GET", "/api/auth/tokens")).json.mcpPath).toBe(globexPath);

    // Disconnecting the app in Acme leaves Globex's connection alone.
    const acmeApp = (await acme.request("GET", "/api/auth/connected-apps")).json.data[0];
    expect((await acme.request("DELETE", `/api/auth/connected-apps/${acmeApp.id}`)).status).toBe(
      200,
    );
    expect((await toolsList(acme, "/api/mcp", acmeToken)).status).toBe(401);
    expect((await toolsList(acme, globexPath, globexToken)).status).toBe(200);
  });

  it("keeps a connector on its own business, whatever the request names", async () => {
    const acme = createTestApp();
    apps.push(acme);
    await setUp(acme, TEST_OWNER.email, "Acme Inc.");
    const globex = createSecondBusiness(acme);
    apps.push(globex);
    await setUp(globex, "owner@globex.example.com", "Globex Ltd.");
    const globexId = globex.businessId!;
    // Jane (Acme's owner) is also a member of Globex.
    await globex.request("POST", "/api/team-members", {
      firstName: "Jane",
      email: TEST_OWNER.email,
      role: "admin",
    });
    acme.verifySignInEmail(TEST_OWNER.email);
    expect((await acme.request("POST", `/api/businesses/${globexId}/accept`, {})).status).toBe(200);
    const clientId = await registerClaude(acme);
    const token = await connect(acme, clientId, `${ORIGIN}/api/mcp`);

    const profile = (path: string, headers: Record<string, string> = {}) =>
      raw(acme, path, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
          ...headers,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "get_business_profile", arguments: {} },
        }),
      });
    const acmeOnly = (res: { status: number; json: any }) => {
      expect(res.status).toBe(200);
      const text = JSON.stringify(res.json);
      expect(text).toContain("Acme Inc.");
      expect(text).not.toContain("Globex");
    };
    acmeOnly(await profile("/api/mcp"));
    acmeOnly(await profile("/api/mcp", { "X-BosBooks-Business": globexId }));
    acmeOnly(await profile(`/api/mcp?business=${globexId}`));
    acmeOnly(await profile("/api/mcp", { Cookie: `freshbos_business=${globexId}` }));
    expect((await profile(`/api/mcp/${globexId}`)).status).toBe(401);
    // Globex's Connected apps don't list Acme's connector, and can't disconnect it.
    const globexApps = await acme.request("GET", "/api/auth/connected-apps", undefined, {
      "x-bosbooks-business": globexId,
    });
    expect(globexApps.json.data).toEqual([]);
    const acmeApps = (await acme.request("GET", "/api/auth/connected-apps")).json.data;
    expect(acmeApps).toHaveLength(1);
    expect(
      (
        await acme.request("DELETE", `/api/auth/connected-apps/${acmeApps[0].id}`, undefined, {
          "x-bosbooks-business": globexId,
        })
      ).status,
    ).toBe(404);
    acmeOnly(await profile("/api/mcp"));
  });

  it("disconnects an app from one business only", async () => {
    const acme = createTestApp();
    apps.push(acme);
    await setUp(acme, TEST_OWNER.email, "Acme Inc.");
    const globex = createSecondBusiness(acme);
    apps.push(globex);
    await setUp(globex, "owner@globex.example.com", "Globex Ltd.");
    const globexId = globex.businessId!;
    await globex.request("POST", "/api/team-members", {
      firstName: "Jane",
      email: TEST_OWNER.email,
      role: "admin",
    });
    acme.verifySignInEmail(TEST_OWNER.email);
    expect((await acme.request("POST", `/api/businesses/${globexId}/accept`, {})).status).toBe(200);
    // Jane connects the same app to both businesses.
    const clientId = await registerClaude(acme);
    const acmeToken = await connect(acme, clientId, `${ORIGIN}/api/mcp`);
    const globexPath = `/api/mcp/${globexId}`;
    const globexToken = await connect(acme, clientId, `${ORIGIN}${globexPath}`);
    expect((await toolsList(acme, "/api/mcp", acmeToken)).status).toBe(200);
    expect((await toolsList(acme, globexPath, globexToken)).status).toBe(200);
    const inGlobex = { "x-bosbooks-business": globexId };
    const appsIn = async (headers: Record<string, string> = {}) =>
      (await acme.request("GET", "/api/auth/connected-apps", undefined, headers)).json
        .data as Array<{
        id: string;
      }>;
    expect(await appsIn()).toHaveLength(1);
    expect(await appsIn(inGlobex)).toHaveLength(1);

    // Disconnected in Acme: Acme's token stops, Globex's keeps working.
    const [app] = await appsIn();
    expect((await acme.request("DELETE", `/api/auth/connected-apps/${app!.id}`)).status).toBe(200);
    expect((await toolsList(acme, "/api/mcp", acmeToken)).status).toBe(401);
    expect((await toolsList(acme, globexPath, globexToken)).status).toBe(200);
    expect(await appsIn()).toHaveLength(0);
    expect(await appsIn(inGlobex)).toHaveLength(1);

    // Then in Globex too.
    const [there] = await appsIn(inGlobex);
    expect(
      (await acme.request("DELETE", `/api/auth/connected-apps/${there!.id}`, undefined, inGlobex))
        .status,
    ).toBe(200);
    expect((await toolsList(acme, globexPath, globexToken)).status).toBe(401);
  });

  it("archiving or suspending a member revokes only that business's OAuth grant and tokens", async () => {
    const acme = createTestApp();
    apps.push(acme);
    await setUp(acme, TEST_OWNER.email, "Acme Inc.");
    const globex = createSecondBusiness(acme);
    apps.push(globex);
    await setUp(globex, "owner@globex.example.com", "Globex Ltd.");
    const globexId = globex.businessId!;
    const globexPath = `/api/mcp/${globexId}`;

    // Jane (Acme owner) also joins Globex as an admin.
    const invited = await globex.request("POST", "/api/team-members", {
      firstName: "Jane",
      email: TEST_OWNER.email,
      role: "admin",
    });
    expect(invited.status).toBe(201);
    const janeId = invited.json.data.userSourceId as string;
    acme.verifySignInEmail(TEST_OWNER.email);
    expect((await acme.request("POST", `/api/businesses/${globexId}/accept`, {})).status).toBe(200);

    // Jane connects the same app to both Acme and Globex.
    const clientId = await registerClaude(acme);
    const acmeTokens = await connectWithTokens(acme, clientId, `${ORIGIN}/api/mcp`);
    const globexTokens = await connectWithTokens(acme, clientId, `${ORIGIN}${globexPath}`);
    expect((await toolsList(acme, "/api/mcp", acmeTokens.accessToken)).status).toBe(200);
    expect((await toolsList(acme, globexPath, globexTokens.accessToken)).status).toBe(200);

    const refreshFor = (refreshToken: string, resource: string) =>
      raw(acme, "/api/auth/oauth2/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: refreshToken,
          client_id: clientId,
          resource,
        }).toString(),
      });

    // Globex archives Jane.
    const archived = await globex.request("PUT", `/api/team-members/${janeId}`, {
      status: "Archived",
      visibilityState: 1,
    });
    expect(archived.status, JSON.stringify(archived.json)).toBe(200);

    // Globex access token and refresh token fail, while Acme's access and refresh tokens keep working.
    expect((await toolsList(acme, globexPath, globexTokens.accessToken)).status).toBe(401);
    const globexRefresh = await refreshFor(globexTokens.refreshToken, `${ORIGIN}${globexPath}`);
    expect(globexRefresh.status).toBe(400);
    expect(globexRefresh.json.error).toBe("invalid_grant");

    expect((await toolsList(acme, "/api/mcp", acmeTokens.accessToken)).status).toBe(200);
    const acmeRefresh = await refreshFor(acmeTokens.refreshToken, `${ORIGIN}/api/mcp`);
    expect(acmeRefresh.status, JSON.stringify(acmeRefresh.json)).toBe(200);
    expect((await toolsList(acme, "/api/mcp", acmeRefresh.json.access_token)).status).toBe(200);

    // Restoring Jane in Globex does not reactivate her old Globex tokens.
    const restored = await globex.request("PUT", `/api/team-members/${janeId}`, {
      status: "Active",
      visibilityState: 0,
    });
    expect(restored.status).toBe(200);
    expect((await toolsList(acme, globexPath, globexTokens.accessToken)).status).toBe(401);
    const globexRefreshAfterRestore = await refreshFor(
      globexTokens.refreshToken,
      `${ORIGIN}${globexPath}`,
    );
    expect(globexRefreshAfterRestore.status).toBe(400);
    expect(globexRefreshAfterRestore.json.error).toBe("invalid_grant");
  });

  it("binds authorization requests without a resource to business #1 and refuses exchanging for another business", async () => {
    const acme = createTestApp();
    apps.push(acme);
    await setUp(acme, TEST_OWNER.email, "Acme Inc.");
    const globex = createSecondBusiness(acme);
    apps.push(globex);
    await setUp(globex, "owner@globex.example.com", "Globex Ltd.");
    const globexId = globex.businessId!;
    const globexPath = `/api/mcp/${globexId}`;
    const globexResource = `${ORIGIN}${globexPath}`;

    // Jane (Acme owner) is also an active member of Globex.
    await globex.request("POST", "/api/team-members", {
      firstName: "Jane",
      email: TEST_OWNER.email,
      role: "admin",
    });
    acme.verifySignInEmail(TEST_OWNER.email);
    expect((await acme.request("POST", `/api/businesses/${globexId}/accept`, {})).status).toBe(200);

    // Case 1: First-time authorize without `resource` binds to business #1 (Acme) and cannot exchange for Globex.
    const firstClient = await registerClaude(acme);
    const v1 = randomBytes(32).toString("base64url");
    const c1 = createHash("sha256").update(v1).digest("base64url");
    const firstQuery = new URLSearchParams({
      response_type: "code",
      client_id: firstClient,
      redirect_uri: CALLBACK,
      code_challenge: c1,
      code_challenge_method: "S256",
      state: "first",
      scope: "mcp:read mcp:write offline_access",
    });
    const firstAz = await acme.request("GET", `/api/auth/oauth2/authorize?${firstQuery}`);
    expect(firstAz.status).toBe(302);
    const firstConsentLoc = new URL(firstAz.headers.get("location")!, ORIGIN);
    expect(firstConsentLoc.pathname).toBe("/oauth/consent");
    expect(firstConsentLoc.searchParams.getAll("resource")).toEqual([`${ORIGIN}/api/mcp`]);
    const firstApproved = await acme.request("POST", "/api/auth/oauth2/consent", {
      accept: true,
      oauth_query: firstConsentLoc.search.slice(1),
    });
    expect(firstApproved.status, JSON.stringify(firstApproved.json)).toBe(200);
    const firstCode = new URL(firstApproved.json.url).searchParams.get("code")!;

    const crossFirst = await raw(acme, "/api/auth/oauth2/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: firstCode,
        redirect_uri: CALLBACK,
        code_verifier: v1,
        client_id: firstClient,
        resource: globexResource,
      }).toString(),
    });
    expect(crossFirst.status).toBe(400);
    expect(crossFirst.json.error).toBe("invalid_target");

    // Case 2: App approved for Acme later re-authorizes without `resource` and tries exchanging for Globex.
    const clientId = await registerClaude(acme);
    const acmeToken = await connect(acme, clientId, `${ORIGIN}/api/mcp`);
    expect((await toolsList(acme, "/api/mcp", acmeToken)).status).toBe(200);

    const v2 = randomBytes(32).toString("base64url");
    const c2 = createHash("sha256").update(v2).digest("base64url");
    const secondQuery = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: CALLBACK,
      code_challenge: c2,
      code_challenge_method: "S256",
      state: "second",
      scope: "mcp:read mcp:write offline_access",
    });
    const secondAz = await acme.request("GET", `/api/auth/oauth2/authorize?${secondQuery}`);
    expect(secondAz.status).toBe(302);
    const secondLoc = new URL(secondAz.headers.get("location")!, ORIGIN);
    const secondCode = secondLoc.searchParams.get("code")!;
    expect(secondCode).toBeTruthy();

    const crossSecond = await raw(acme, "/api/auth/oauth2/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: secondCode,
        redirect_uri: CALLBACK,
        code_verifier: v2,
        client_id: clientId,
        resource: globexResource,
      }).toString(),
    });
    expect(crossSecond.status).toBe(400);
    expect(crossSecond.json.error).toBe("invalid_target");
    expect(crossSecond.json.access_token).toBeUndefined();

    // No grant was created in Globex, and Globex lists no connected apps.
    const globexApps = await acme.request("GET", "/api/auth/connected-apps", undefined, {
      "x-bosbooks-business": globexId,
    });
    expect(globexApps.json.data).toEqual([]);
    expect((await toolsList(acme, globexPath, acmeToken)).status).toBe(401);

    // Case 3: App approved only for Globex requests authorize without `resource` -> must prompt for Acme.
    const globexOnlyClient = await registerClaude(acme);
    await connect(acme, globexOnlyClient, globexResource);
    const v3 = randomBytes(32).toString("base64url");
    const c3 = createHash("sha256").update(v3).digest("base64url");
    const noResAz = await acme.request(
      "GET",
      `/api/auth/oauth2/authorize?${new URLSearchParams({
        response_type: "code",
        client_id: globexOnlyClient,
        redirect_uri: CALLBACK,
        code_challenge: c3,
        code_challenge_method: "S256",
        state: "third",
        scope: "mcp:read mcp:write offline_access",
      })}`,
    );
    expect(noResAz.status).toBe(302);
    const noResLoc = new URL(noResAz.headers.get("location")!, ORIGIN);
    expect(noResLoc.pathname).toBe("/oauth/consent");
    expect(noResLoc.searchParams.get("code")).toBeNull();
    expect(noResLoc.searchParams.getAll("resource")).toEqual([`${ORIGIN}/api/mcp`]);
  });

  it("requires fresh consent and invalidates pending authorization codes after a per-business disconnect", async () => {
    const acme = createTestApp();
    apps.push(acme);
    await setUp(acme, TEST_OWNER.email, "Acme Inc.");
    const globex = createSecondBusiness(acme);
    apps.push(globex);
    await setUp(globex, "owner@globex.example.com", "Globex Ltd.");
    const globexId = globex.businessId!;
    const globexPath = `/api/mcp/${globexId}`;
    const globexResource = `${ORIGIN}${globexPath}`;

    await globex.request("POST", "/api/team-members", {
      firstName: "Jane",
      email: TEST_OWNER.email,
      role: "admin",
    });
    acme.verifySignInEmail(TEST_OWNER.email);
    expect((await acme.request("POST", `/api/businesses/${globexId}/accept`, {})).status).toBe(200);

    // Connect the same app to Acme, then Globex.
    const clientId = await registerClaude(acme);
    const acmeTokens = await connectWithTokens(acme, clientId, `${ORIGIN}/api/mcp`);
    const globexTokens = await connectWithTokens(acme, clientId, globexResource);
    expect((await toolsList(acme, "/api/mcp", acmeTokens.accessToken)).status).toBe(200);
    expect((await toolsList(acme, globexPath, globexTokens.accessToken)).status).toBe(200);

    // Issue a fresh authorization code for Globex right before disconnecting in Globex.
    const pendingVerifier = randomBytes(32).toString("base64url");
    const pendingChallenge = createHash("sha256").update(pendingVerifier).digest("base64url");
    const preDisconnectAz = await acme.request(
      "GET",
      `/api/auth/oauth2/authorize?${new URLSearchParams({
        response_type: "code",
        client_id: clientId,
        redirect_uri: CALLBACK,
        code_challenge: pendingChallenge,
        code_challenge_method: "S256",
        state: "pending",
        scope: "mcp:read mcp:write offline_access",
        resource: globexResource,
      })}`,
    );
    expect(preDisconnectAz.status).toBe(302);
    const pendingCode = new URL(preDisconnectAz.headers.get("location")!, ORIGIN).searchParams.get(
      "code",
    )!;
    expect(pendingCode).toBeTruthy();

    // Disconnect the app in Globex only.
    const inGlobex = { "x-bosbooks-business": globexId };
    const [globexApp] = (await acme.request("GET", "/api/auth/connected-apps", undefined, inGlobex))
      .json.data as Array<{ id: string }>;
    expect(
      (
        await acme.request(
          "DELETE",
          `/api/auth/connected-apps/${globexApp!.id}`,
          undefined,
          inGlobex,
        )
      ).status,
    ).toBe(200);

    // 1. Pending code issued before disconnect fails to redeem and does not restore Globex access.
    const redeemed = await raw(acme, "/api/auth/oauth2/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: pendingCode,
        redirect_uri: CALLBACK,
        code_verifier: pendingVerifier,
        client_id: clientId,
        resource: globexResource,
      }).toString(),
    });
    expect(redeemed.status).toBe(400);
    expect(redeemed.json.error).toBe("invalid_grant");
    expect((await toolsList(acme, globexPath, globexTokens.accessToken)).status).toBe(401);
    expect(
      (await acme.request("GET", "/api/auth/connected-apps", undefined, inGlobex)).json.data,
    ).toEqual([]);

    // 2. Re-authorizing for Globex requires consent again (does not silently issue a code).
    const retryVerifier = randomBytes(32).toString("base64url");
    const retryChallenge = createHash("sha256").update(retryVerifier).digest("base64url");
    const retryAz = await acme.request(
      "GET",
      `/api/auth/oauth2/authorize?${new URLSearchParams({
        response_type: "code",
        client_id: clientId,
        redirect_uri: CALLBACK,
        code_challenge: retryChallenge,
        code_challenge_method: "S256",
        state: "retry",
        scope: "mcp:read mcp:write offline_access",
        resource: globexResource,
      })}`,
    );
    expect(retryAz.status).toBe(302);
    const retryLoc = new URL(retryAz.headers.get("location")!, ORIGIN);
    expect(retryLoc.pathname).toBe("/oauth/consent");
    expect(retryLoc.searchParams.get("code")).toBeNull();

    // 3. Acme stays connected: existing token, refresh token, and re-authorization all work.
    expect((await toolsList(acme, "/api/mcp", acmeTokens.accessToken)).status).toBe(200);
    const acmeRefresh = await raw(acme, "/api/auth/oauth2/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: acmeTokens.refreshToken,
        client_id: clientId,
        resource: `${ORIGIN}/api/mcp`,
      }).toString(),
    });
    expect(acmeRefresh.status, JSON.stringify(acmeRefresh.json)).toBe(200);
    expect((await toolsList(acme, "/api/mcp", acmeRefresh.json.access_token)).status).toBe(200);
  });

  it("does not restore disconnected grants when a new business is created and started", async () => {
    const acme = createTestApp();
    apps.push(acme);
    await setUp(acme, TEST_OWNER.email, "Acme Inc.");
    const globex = createSecondBusiness(acme);
    apps.push(globex);
    await setUp(globex, "owner@globex.example.com", "Globex Ltd.");
    const globexId = globex.businessId!;
    const globexPath = `/api/mcp/${globexId}`;
    const globexResource = `${ORIGIN}${globexPath}`;

    await globex.request("POST", "/api/team-members", {
      firstName: "Jane",
      email: TEST_OWNER.email,
      role: "admin",
    });
    acme.verifySignInEmail(TEST_OWNER.email);
    expect((await acme.request("POST", `/api/businesses/${globexId}/accept`, {})).status).toBe(200);

    // Connect app to Acme and Globex, then disconnect in Globex while keeping its unexpired token.
    const clientId = await registerClaude(acme);
    const acmeToken = await connect(acme, clientId, `${ORIGIN}/api/mcp`);
    const globexToken = await connect(acme, clientId, globexResource);
    const inGlobex = { "x-bosbooks-business": globexId };
    const [globexApp] = (await acme.request("GET", "/api/auth/connected-apps", undefined, inGlobex))
      .json.data as Array<{ id: string }>;
    expect(
      (
        await acme.request(
          "DELETE",
          `/api/auth/connected-apps/${globexApp!.id}`,
          undefined,
          inGlobex,
        )
      ).status,
    ).toBe(200);
    expect((await toolsList(acme, globexPath, globexToken)).status).toBe(401);

    // Create and start a third business (Initech LLC).
    const initech = createSecondBusiness(acme, "Initech LLC");
    apps.push(initech);
    await setUp(initech, "owner@initech.example.com", "Initech LLC");
    await initech.services.identity.registration();

    // Even if a pre-existing unimported business row finishes import later, initial grant backfill does not re-run.
    const lateId = acme.directory.service.registerBusiness(
      "business:biz_late000001",
      "Late Co.",
    ).businessId;
    acme.directory.service.finishIdentityImport(lateId, { memberIds: [], secret: null });

    // Globex's grant stays removed and its unexpired token stays rejected; Acme keeps working.
    expect((await toolsList(acme, globexPath, globexToken)).status).toBe(401);
    expect(
      (await acme.request("GET", "/api/auth/connected-apps", undefined, inGlobex)).json.data,
    ).toEqual([]);
    expect((await toolsList(acme, "/api/mcp", acmeToken)).status).toBe(200);
  });

  it("refuses authorization and consent requests naming more than one resource", async () => {
    const acme = createTestApp();
    apps.push(acme);
    await setUp(acme, TEST_OWNER.email, "Acme Inc.");
    const globex = createSecondBusiness(acme);
    apps.push(globex);
    await setUp(globex, "owner@globex.example.com", "Globex Ltd.");
    const globexId = globex.businessId!;
    const globexResource = `${ORIGIN}/api/mcp/${globexId}`;
    const clientId = await registerClaude(acme);

    const verifier = randomBytes(32).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const multiQuery = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: CALLBACK,
      code_challenge: challenge,
      code_challenge_method: "S256",
      state: "multi",
      scope: "mcp:read mcp:write offline_access",
    });
    multiQuery.append("resource", `${ORIGIN}/api/mcp`);
    multiQuery.append("resource", globexResource);

    // GET /api/auth/oauth2/authorize with repeated resource -> 400 invalid_request.
    const getRes = await acme.request("GET", `/api/auth/oauth2/authorize?${multiQuery}`);
    expect(getRes.status).toBe(400);
    expect(getRes.json.error).toBe("invalid_request");

    // POST /api/auth/oauth2/authorize with repeated resource -> 400 invalid_request.
    const postRes = await raw(acme, "/api/auth/oauth2/authorize", {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Cookie: acme.getCookie(),
        Origin: ORIGIN,
      },
      body: multiQuery.toString(),
    });
    expect(postRes.status).toBe(400);
    expect(postRes.json.error).toBe("invalid_request");

    // POST /api/auth/oauth2/consent with repeated resource in oauth_query -> 400 invalid_request.
    const consentRes = await acme.request("POST", "/api/auth/oauth2/consent", {
      accept: true,
      oauth_query: multiQuery.toString(),
    });
    expect(consentRes.status).toBe(400);
    expect(consentRes.json.error).toBe("invalid_request");
  });

  it("refuses token exchange and creates no grant when the target business lacks an active consented grant", async () => {
    const acme = createTestApp();
    apps.push(acme);
    await setUp(acme, TEST_OWNER.email, "Acme Inc.");
    const globex = createSecondBusiness(acme);
    apps.push(globex);
    await setUp(globex, "owner@globex.example.com", "Globex Ltd.");
    const globexId = globex.businessId!;
    const globexResource = `${ORIGIN}/api/mcp/${globexId}`;

    await globex.request("POST", "/api/team-members", {
      firstName: "Jane",
      email: TEST_OWNER.email,
      role: "admin",
    });
    acme.verifySignInEmail(TEST_OWNER.email);
    expect((await acme.request("POST", `/api/businesses/${globexId}/accept`, {})).status).toBe(200);

    const clientId = await registerClaude(acme);
    await connect(acme, clientId, `${ORIGIN}/api/mcp`);
    await connect(acme, clientId, globexResource);

    // Issue a code for Globex, then remove only the Globex grant row to verify token exchange
    // does not create grants from token audiences.
    const verifier = randomBytes(32).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const az = await acme.request(
      "GET",
      `/api/auth/oauth2/authorize?${new URLSearchParams({
        response_type: "code",
        client_id: clientId,
        redirect_uri: CALLBACK,
        code_challenge: challenge,
        code_challenge_method: "S256",
        state: "no-grant",
        scope: "mcp:read mcp:write offline_access",
        resource: globexResource,
      })}`,
    );
    expect(az.status).toBe(302);
    const code = new URL(az.headers.get("location")!, ORIGIN).searchParams.get("code")!;
    expect(code).toBeTruthy();

    acme.directory.sqlite
      .prepare("DELETE FROM mcp_grants WHERE client_id = ? AND business_id = ?")
      .run(clientId, globexId);

    const exchanged = await raw(acme, "/api/auth/oauth2/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: CALLBACK,
        code_verifier: verifier,
        client_id: clientId,
        resource: globexResource,
      }).toString(),
    });
    expect(exchanged.status).toBe(400);
    expect(exchanged.json.error).toBe("invalid_target");
    expect(exchanged.json.access_token).toBeUndefined();
    expect(
      acme.directory.sqlite
        .prepare("SELECT 1 FROM mcp_grants WHERE client_id = ? AND business_id = ?")
        .get(clientId, globexId),
    ).toBeUndefined();
  });

  it("prompts for consent and recovers when oauth_consent names a business with no mcp_grants row", async () => {
    const acme = createTestApp();
    apps.push(acme);
    await setUp(acme, TEST_OWNER.email, "Acme Inc.");
    const globex = createSecondBusiness(acme);
    apps.push(globex);
    await setUp(globex, "owner@globex.example.com", "Globex Ltd.");
    const globexId = globex.businessId!;
    const globexPath = `/api/mcp/${globexId}`;
    const globexResource = `${ORIGIN}${globexPath}`;

    await globex.request("POST", "/api/team-members", {
      firstName: "Jane",
      email: TEST_OWNER.email,
      role: "admin",
    });
    acme.verifySignInEmail(TEST_OWNER.email);
    expect((await acme.request("POST", `/api/businesses/${globexId}/accept`, {})).status).toBe(200);

    // Seed a stored oauth_consent row naming Globex with no corresponding mcp_grants row
    // (as from an earlier consent whose authorization code was never exchanged).
    const clientId = await registerClaude(acme);
    const userId = (
      acme.directory.sqlite
        .prepare("SELECT id FROM auth_user WHERE email = ?")
        .get(TEST_OWNER.email) as { id: string }
    ).id;
    const now = Date.now();
    acme.directory.sqlite
      .prepare(
        `INSERT INTO oauth_consent (id, client_id, user_id, resources, scopes, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        "consent_stale_globex",
        clientId,
        userId,
        JSON.stringify([globexResource]),
        JSON.stringify(["mcp:read", "mcp:write", "offline_access"]),
        now,
        now,
      );

    const verifier = randomBytes(32).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const az = await acme.request(
      "GET",
      `/api/auth/oauth2/authorize?${new URLSearchParams({
        response_type: "code",
        client_id: clientId,
        redirect_uri: CALLBACK,
        code_challenge: challenge,
        code_challenge_method: "S256",
        state: "recover",
        scope: "mcp:read mcp:write offline_access",
        resource: globexResource,
      })}`,
    );
    expect(az.status).toBe(302);
    const consentLoc = new URL(az.headers.get("location")!, ORIGIN);
    expect(consentLoc.pathname).toBe("/oauth/consent");
    expect(consentLoc.searchParams.get("code")).toBeNull();

    // Approving consent records the grant and lets code exchange and MCP calls succeed.
    const approved = await acme.request("POST", "/api/auth/oauth2/consent", {
      accept: true,
      oauth_query: consentLoc.search.slice(1),
    });
    expect(approved.status, JSON.stringify(approved.json)).toBe(200);
    const code = new URL(approved.json.url).searchParams.get("code")!;
    expect(code).toBeTruthy();

    const tokens = await raw(acme, "/api/auth/oauth2/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: CALLBACK,
        code_verifier: verifier,
        client_id: clientId,
        resource: globexResource,
      }).toString(),
    });
    expect(tokens.status, JSON.stringify(tokens.json)).toBe(200);
    expect((await toolsList(acme, globexPath, tokens.json.access_token)).status).toBe(200);
  });
});
