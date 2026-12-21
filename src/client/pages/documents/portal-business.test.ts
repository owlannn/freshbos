// A second business's public pages link to its own client portal (#751).
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { shownBusiness, withPageBusiness } from "./portal-data";

describe("shownBusiness", () => {
  it("reads the business from a public document token", () => {
    expect(shownBusiness("/view/invoice/biz_0123456789.abcdef")).toBe("biz_0123456789");
    expect(shownBusiness("/view/estimate/biz_abcdefabcd.xyz")).toBe("biz_abcdefabcd");
    expect(shownBusiness("/sign/biz_0123456789.abc")).toBe("biz_0123456789");
  });

  it("is business #1 for a token without a business prefix", () => {
    expect(shownBusiness("/view/invoice/abcdef123456")).toBeNull();
    expect(shownBusiness("/view/invoice/nope.abcdef")).toBeNull();
    expect(shownBusiness("/view/invoice/%E0%A4%A")).toBeNull();
  });
});

describe("client-facing requests in one tab", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("uses the current link even after opening a different business", () => {
    const location = new URL("https://example.com/portal?business=biz_0123456789");
    const storage = new Map<string, string>();
    vi.stubGlobal("window", {
      location,
      sessionStorage: {
        getItem: (key: string) => storage.get(key),
        setItem: (key: string, value: string) => storage.set(key, value),
      },
    });
    const path = "/api/portal/session";
    expect(withPageBusiness(path)).toBe(path + "?business=biz_0123456789");
    for (const page of [
      "/portal",
      "/c/link",
      "/checkout/link",
      "/sign/token",
      "/view/invoice/token",
    ]) {
      location.href = new URL(page, location).href;
      expect(withPageBusiness(path), page).toBe(path);
    }
    location.href = new URL("/sign/biz_abcdefabcd.token?business=biz_0123456789", location).href;
    expect(withPageBusiness(path)).toBe(path + "?business=biz_abcdefabcd");
    // A URL that already names its business (wrapped once by the caller) keeps it once.
    expect(withPageBusiness(withPageBusiness(path + "?x=1"))).toBe(
      path + "?x=1&business=biz_abcdefabcd",
    );
  });
});
