import { describe, expect, it } from "vite-plus/test";
import { migrateLegacyKeys } from "./legacy-storage";

function memoryStore(entries: Record<string, string>) {
  const map = new Map(Object.entries(entries));
  return {
    map,
    get length() {
      return map.size;
    },
    key: (i: number) => [...map.keys()][i] ?? null,
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
    removeItem: (k: string) => void map.delete(k),
  };
}

describe("migrateLegacyKeys", () => {
  it("moves freshbos: keys to bosbooks: and leaves other keys alone", () => {
    const store = memoryStore({
      "freshbos:timer:v2:biz_1": "{}",
      "freshbos:update-dismissed": "0.9.0",
      "fb:floating-timer:v1": "legacy",
      other: "x",
    });
    migrateLegacyKeys(store);
    expect(Object.fromEntries(store.map)).toEqual({
      "bosbooks:timer:v2:biz_1": "{}",
      "bosbooks:update-dismissed": "0.9.0",
      "fb:floating-timer:v1": "legacy",
      other: "x",
    });
  });

  it("keeps a value already saved under the new key", () => {
    const store = memoryStore({
      "freshbos:favorite-reports": "old",
      "bosbooks:favorite-reports": "new",
    });
    migrateLegacyKeys(store);
    expect(Object.fromEntries(store.map)).toEqual({ "bosbooks:favorite-reports": "new" });
  });

  it("does nothing without storage", () => {
    expect(() => migrateLegacyKeys(null)).not.toThrow();
  });
});
