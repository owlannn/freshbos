/**
 * Cookies and headers named before the rename to BosBooks (`freshbos_*`, `X-Freshbos-*`) still
 * work, and answers move browsers to the new names (src/server/legacy-names.ts).
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import {
  addLegacyNames,
  cookieWithCurrentNames,
  legacyCookieName,
  withCurrentNames,
} from "./legacy-names";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "./test-utils";

describe("reading the old names", () => {
  it("adds the new name for each old cookie, and keeps a new one that is already there", () => {
    expect(cookieWithCurrentNames(null)).toBeNull();
    expect(cookieWithCurrentNames("bosbooks_session=a; other=1")).toBeNull();
    expect(cookieWithCurrentNames("freshbos_session=a; freshbos.two_factor=b")).toBe(
      "freshbos_session=a; freshbos.two_factor=b; bosbooks_session=a; bosbooks.two_factor=b",
    );
    expect(cookieWithCurrentNames("freshbos_session=old; bosbooks_session=new")).toBeNull();
    expect(cookieWithCurrentNames("freshbos_client_portal_biz_0123456789=t")).toBe(
      "freshbos_client_portal_biz_0123456789=t; bosbooks_client_portal_biz_0123456789=t",
    );
    // Only the app's own cookies: a name that merely contains the word is left alone.
    expect(cookieWithCurrentNames("my_freshbos_thing=1")).toBeNull();
    expect(legacyCookieName("bosbooks_oidc_state")).toBe("freshbos_oidc_state");
    expect(legacyCookieName("__Secure-bosbooks.two_factor")).toBe("__Secure-freshbos.two_factor");
    expect(legacyCookieName("other")).toBeNull();
  });

  it("copies the old business header to the new one, the new one winning", () => {
    const old = withCurrentNames(
      new Request("https://books.example.com/api/clients", {
        headers: { "X-Freshbos-Business": "biz_0123456789", Cookie: "freshbos_business=biz_1" },
      }),
    );
    expect(old.headers.get("x-bosbooks-business")).toBe("biz_0123456789");
    expect(old.headers.get("cookie")).toContain("bosbooks_business=biz_1");
    const both = withCurrentNames(
      new Request("https://books.example.com/api/clients", {
        headers: {
          "X-Freshbos-Business": "biz_0123456789",
          "X-BosBooks-Business": "biz_abcdef0123",
        },
      }),
    );
    expect(both.headers.get("x-bosbooks-business")).toBe("biz_abcdef0123");
    const fresh = new Request("https://books.example.com/api/clients");
    expect(withCurrentNames(fresh)).toBe(fresh);
  });

  it("keeps a request's body", async () => {
    const req = withCurrentNames(
      new Request("https://books.example.com/api/clients", {
        method: "POST",
        headers: { Cookie: "freshbos_session=a" },
        body: JSON.stringify({ name: "Acme Inc." }),
      }),
    );
    expect(await req.json()).toEqual({ name: "Acme Inc." });
  });
});

describe("answers", () => {
  it("expire the old cookie the browser sent when they set the new one, and repeat renamed headers", () => {
    const request = new Request("https://books.example.com/api/x", {
      headers: { Cookie: "freshbos_session=a; freshbos_business=biz_1" },
    });
    const headers = new Headers({
      "X-BosBooks-Business-Switched": "biz_0123456789",
      "X-BosBooks-Not-Member": "1",
    });
    headers.append("Set-Cookie", "bosbooks_session=b; Path=/; HttpOnly; SameSite=Lax; Max-Age=60");
    headers.append("Set-Cookie", "bosbooks_oidc_error=x; Path=/; Max-Age=60");
    addLegacyNames(headers, request);
    expect(headers.getSetCookie()).toEqual([
      "bosbooks_session=b; Path=/; HttpOnly; SameSite=Lax; Max-Age=60",
      "bosbooks_oidc_error=x; Path=/; Max-Age=60",
      // Only cookies the browser has under the old name.
      "freshbos_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0",
    ]);
    expect(headers.get("X-Freshbos-Business-Switched")).toBe("biz_0123456789");
    expect(headers.get("X-Freshbos-Not-Member")).toBe("1");
  });

  it("add nothing for a browser that only has the new names", () => {
    const headers = new Headers();
    headers.append("Set-Cookie", "bosbooks_session=b; Path=/");
    addLegacyNames(
      headers,
      new Request("https://books.example.com/", { headers: { Cookie: "bosbooks_session=a" } }),
    );
    expect(headers.getSetCookie()).toEqual(["bosbooks_session=b; Path=/"]);
  });
});

describe("a staff session cookie from before the rename", () => {
  let t: ReturnType<typeof createTestApp> | undefined;
  afterEach(() => {
    t?.close();
    t = undefined;
  });

  it("stays signed in, and signing out expires both names", async () => {
    t = createTestApp();
    const setup = await t.request("POST", "/api/setup", {
      business: TEST_BUSINESS,
      owner: TEST_OWNER,
    });
    expect(setup.status).toBe(200);
    const cookie = t.getCookie();
    expect(cookie).toMatch(/^bosbooks_session=/);

    t.setCookie(cookie.replace(/^bosbooks_session=/, "freshbos_session="));
    const session = await t.request("GET", "/api/auth/session");
    expect(session.json).toMatchObject({ authenticated: true, user: { email: TEST_OWNER.email } });
    expect((await t.request("GET", "/api/team-members")).status).toBe(200);

    const out = await t.request("POST", "/api/auth/logout");
    expect(out.status).toBe(200);
    const cleared = out.headers.getSetCookie();
    expect(cleared).toContainEqual(expect.stringMatching(/^bosbooks_session=; .*Max-Age=0/));
    expect(cleared).toContainEqual(
      expect.stringMatching(/^freshbos_session=; Path=\/;.*Max-Age=0$/),
    );
    t.setCookie(cookie.replace(/^bosbooks_session=/, "freshbos_session="));
    expect((await t.request("GET", "/api/auth/session")).json.authenticated).toBeFalsy();
  });
});
