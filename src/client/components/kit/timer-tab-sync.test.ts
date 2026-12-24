// #1245: tabs sharing the timer must tell a newer copy from an older one that lands late.
import { describe, expect, it } from "vite-plus/test";
import { acceptsIncoming, newTabId, readTimerStamp, stampTimer } from "./timer-tab-sync";

describe("timer tab sync", () => {
  it("stamps a stored timer and reads the stamp back", () => {
    const raw = stampTimer({ note: "Hello" }, { rev: 4, tabId: "a" });
    expect(JSON.parse(raw)).toEqual({ note: "Hello", rev: 4, tabId: "a" });
    expect(readTimerStamp(raw)).toEqual({ rev: 4, tabId: "a" });
  });

  it("has no stamp for an unstamped, removed or broken copy", () => {
    expect(readTimerStamp(null)).toBeNull();
    expect(readTimerStamp(JSON.stringify({ note: "x" }))).toBeNull();
    expect(readTimerStamp(JSON.stringify({ rev: "1", tabId: "a" }))).toBeNull();
    expect(readTimerStamp("{not json")).toBeNull();
  });

  it("takes a newer copy and ignores an older one", () => {
    const local = { rev: 5, tabId: "a" };
    expect(acceptsIncoming({ rev: 6, tabId: "b" }, local)).toBe(true);
    expect(acceptsIncoming({ rev: 4, tabId: "b" }, local)).toBe(false);
  });

  it("breaks a tie between two tabs the same way in both", () => {
    const a = { rev: 5, tabId: "a" };
    const b = { rev: 5, tabId: "b" };
    expect(acceptsIncoming(b, a)).toBe(true);
    expect(acceptsIncoming(a, b)).toBe(false);
  });

  it("always takes a copy without a stamp (an older build or a reset)", () => {
    expect(acceptsIncoming(null, { rev: 99, tabId: "a" })).toBe(true);
  });

  it("gives each tab its own id", () => {
    expect(newTabId()).not.toBe(newTabId());
  });
});
