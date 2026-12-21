import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const resolveBusiness = vi.fn<(id: string) => Promise<{ doName: string } | null>>(async () => null);

vi.mock("cloudflare:workers", () => ({
  exports: {
    FreshbosDirectoryDO: {
      idFromName: (name: string) => name,
      get: () => ({
        invoke: async (method: string, args: unknown[]) => {
          if (method === "resolveBusiness") return resolveBusiness(String(args[0]));
          return null;
        },
      }),
    },
  },
}));

const { targetOf } = await import("./business-routing");

const bizId = (n: number) => `biz_${n.toString(16).padStart(10, "0")}`;

describe("business-routing doNames cache", () => {
  beforeEach(() => {
    resolveBusiness.mockReset();
    resolveBusiness.mockImplementation(async () => null);
  });

  it("evicts old cached misses once the cache reaches its limit", async () => {
    const first = bizId(0);
    expect(await targetOf(first)).toBeNull();
    expect(resolveBusiness).toHaveBeenCalledTimes(1);

    // Repeating the first lookup within TTL hits cache.
    expect(await targetOf(first)).toBeNull();
    expect(resolveBusiness).toHaveBeenCalledTimes(1);

    for (let i = 1; i <= 1_005; i++) {
      await targetOf(bizId(i));
    }
    expect(resolveBusiness).toHaveBeenCalledTimes(1_006);

    // The earliest miss must have been evicted so the map cannot grow without bound.
    await targetOf(first);
    expect(resolveBusiness).toHaveBeenCalledTimes(1_007);
  });

  it("evicts misses before active businesses", async () => {
    const active = bizId(0xffff);
    resolveBusiness.mockImplementation(async (id) =>
      id === active ? { doName: `business:${id}` } : null,
    );
    expect(await targetOf(active)).toEqual({ businessId: active, doName: `business:${active}` });
    const callsAfterActive = resolveBusiness.mock.calls.length;

    for (let i = 0x2000; i < 0x2000 + 1_100; i++) {
      await targetOf(bizId(i));
    }
    const callsBeforeRecheck = resolveBusiness.mock.calls.length;
    expect(await targetOf(active)).toEqual({ businessId: active, doName: `business:${active}` });
    expect(callsAfterActive).toBe(1);
    expect(resolveBusiness).toHaveBeenCalledTimes(callsBeforeRecheck);
  });
});
