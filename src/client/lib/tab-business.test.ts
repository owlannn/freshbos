import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { lastExpenseCurrency, rememberExpenseCurrency } from "./expense-form";
import { forgetRefundRequest, pendingRefundRequest, rememberRefundRequest } from "./refund-request";
import { rememberSessionBusiness, tabBusiness, tabUrl } from "./tab-business";

const storageOf = (store: Map<string, string>) => ({
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, v),
  removeItem: (k: string) => void store.delete(k),
});

/** A tab showing `business` (sessionStorage), on the app's origin. `local`: the browser's own. */
function tab(business: string | null, local = new Map<string, string>()) {
  vi.stubGlobal("window", {
    location: { href: "https://books.example.com/invoices", origin: "https://books.example.com" },
    sessionStorage: storageOf(new Map(business ? [["bosbooks.business", business]] : [])),
    localStorage: storageOf(local),
  });
  return storageOf(local);
}

afterEach(() => vi.unstubAllGlobals());

describe("a tab opened before the rename to BosBooks", () => {
  it("keeps its business, moved to the new sessionStorage key", () => {
    const session = new Map([["freshbos.business", "biz_abcdef0123"]]);
    vi.stubGlobal("window", {
      location: { href: "https://books.example.com/", origin: "https://books.example.com" },
      sessionStorage: storageOf(session),
      localStorage: storageOf(new Map()),
    });
    expect(tabBusiness()).toBe("biz_abcdef0123");
    expect([...session]).toEqual([["bosbooks.business", "biz_abcdef0123"]]);
  });
});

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

describe("what the browser remembers is kept per business", () => {
  const FIRST = "biz_0123456789";
  const SECOND = "biz_abcdef0123";

  it("starts a new expense in the currency last used in that business", () => {
    const browser = new Map<string, string>();
    tab(FIRST, browser);
    rememberExpenseCurrency("USD");
    tab(SECOND, browser);
    expect(lastExpenseCurrency("CAD")).toBe("CAD");
    rememberExpenseCurrency("EUR");
    tab(FIRST, browser);
    expect(lastExpenseCurrency("CAD")).toBe("USD");
  });

  it("keeps an unanswered refund apart from the same payment number elsewhere", () => {
    const browser = new Map<string, string>();
    const store = tab(FIRST, browser);
    rememberRefundRequest("5", "req-first", store);
    tab(SECOND, browser);
    expect(pendingRefundRequest("5", store)).toBeNull();
    rememberRefundRequest("5", "req-second", store);
    forgetRefundRequest("5", store);
    tab(FIRST, browser);
    expect(pendingRefundRequest("5", store)).toBe("req-first");
  });

  it("still finds an unanswered refund kept before ids were per business", () => {
    const store = tab(FIRST, new Map([["bosbooks:refund-request:5", "req-old"]]));
    expect(pendingRefundRequest("5", store)).toBe("req-old");
    forgetRefundRequest("5", store);
    expect(pendingRefundRequest("5", store)).toBeNull();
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
