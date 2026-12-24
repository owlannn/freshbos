import { describe, expect, it } from "vite-plus/test";
import { versionSkew } from "./version";

describe("versionSkew (#1212)", () => {
  it("says the server is updating when it runs an older version than the page", () => {
    expect(versionSkew("0.8.22", "0.8.6")).toBe("server-updating");
    expect(versionSkew("0.10.0", "0.9.9")).toBe("server-updating");
  });
  it("says the page is outdated when the server is newer", () => {
    expect(versionSkew("0.8.6", "0.8.22")).toBe("page-outdated");
  });
  it("is null when they match or a version is unknown", () => {
    expect(versionSkew("0.8.22", "0.8.22")).toBeNull();
    expect(versionSkew("0.8.22", undefined)).toBeNull();
    expect(versionSkew("0.0.0", "0.8.22")).toBeNull();
    expect(versionSkew("0.8.22", "0.0.0")).toBeNull();
  });
});
