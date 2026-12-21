import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { rememberSessionBusiness, tabBusiness, tabUrl } from "./tab-business";

/** A tab showing `business` (sessionStorage), on the app's origin. */
function tab(business: string | null) {
  const store = new Map<string, string>(business ? [["freshbos.business", business]] : []);
  vi.stubGlobal("window", {
    location: { href: "https://books.example.com/invoices", origin: "https://books.example.com" },
    sessionStorage: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => store.set(k, v),
    },
  });
}

afterEach(() => vi.unstubAllGlobals());

describe("links name the tab's business (#747)", () => {
  it("adds ?business= to downloads, prints and files of the tab's business", () => {
    tab("biz_abcdef0123");
    expect(tabUrl("/api/invoices/7/pdf?download=1")).toBe(
      "/api/invoices/7/pdf?download=1&business=biz_abcdef0123",
    );
    expect(tabUrl("/api/files/f1/content")).toBe("/api/files/f1/content?business=biz_abcdef0123");
    expect(tabUrl("/api/invoices/print?ids=1,2&print=1")).toContain("business=biz_abcdef0123");
  });

  it("leaves client pages, other sites, already-named and first-business links alone", () => {
    tab("biz_abcdef0123");
    expect(tabUrl("/api/public/invoices/tok/pdf")).toBe("/api/public/invoices/tok/pdf");
    expect(tabUrl("/api/portal/download")).toBe("/api/portal/download");
    expect(tabUrl("https://example.com/api/x")).toBe("https://example.com/api/x");
    expect(tabUrl("/api/files/f1/content?business=biz_0123456789")).toBe(
      "/api/files/f1/content?business=biz_0123456789",
    );
    expect(tabUrl("/invoices/7")).toBe("/invoices/7");
    tab(null);
    expect(tabUrl("/api/invoices/7/pdf")).toBe("/api/invoices/7/pdf");
  });
});

describe("a tab with no business of its own keeps its session's (#860)", () => {
  it("remembers the business the session answered from", () => {
    tab(null);
    rememberSessionBusiness({ authenticated: true, businessId: "biz_abcdef0123" });
    expect(tabBusiness()).toBe("biz_abcdef0123");
  });

  it("never replaces the tab's own business, and ignores anything that isn't an id", () => {
    tab("biz_0123456789");
    rememberSessionBusiness({ businessId: "biz_abcdef0123" });
    expect(tabBusiness()).toBe("biz_0123456789");
    tab(null);
    rememberSessionBusiness({ businessId: "primary" });
    rememberSessionBusiness(null);
    expect(tabBusiness()).toBeNull();
  });
});
