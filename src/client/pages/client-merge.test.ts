import { describe, expect, it } from "vite-plus/test";
import { dismissDuplicatesPath, mergeHint } from "./client-merge";

describe("mergeHint", () => {
  it("says why Merge Clients is still off", () => {
    expect(mergeHint(false, false, false)).toBe("Choose the client to keep.");
    expect(mergeHint(true, false, false)).toBe("Choose the duplicate to merge in.");
    expect(mergeHint(true, true, false)).toBe(
      "Tick the confirmation above to turn on Merge Clients.",
    );
    expect(mergeHint(true, true, true)).toBe("Ready to merge.");
  });
});

describe("dismissDuplicatesPath", () => {
  it("encodes the client sourceId in the dismiss-duplicates endpoint path", () => {
    expect(dismissDuplicatesPath("c-123")).toBe("/api/clients/c-123/dismiss-duplicates");
    expect(dismissDuplicatesPath("a/b c")).toBe("/api/clients/a%2Fb%20c/dismiss-duplicates");
  });
});
