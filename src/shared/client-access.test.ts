import { describe, expect, it } from "vite-plus/test";
import { clientAccessWithin, intersectClientAccess } from "./client-access";
import type { ClientAccess } from "./client-access";

const all = (...except: string[]): ClientAccess => ({ mode: "all", clientIds: except });
const only = (...ids: string[]): ClientAccess => ({ mode: "specific", clientIds: ids });

describe("clientAccessWithin", () => {
  it("compares what each access shows", () => {
    expect(clientAccessWithin(all(), all())).toBe(true);
    expect(clientAccessWithin(all("a"), all())).toBe(true);
    expect(clientAccessWithin(all(), all("a"))).toBe(false);
    expect(clientAccessWithin(all("a", "b"), all("a"))).toBe(true);
    expect(clientAccessWithin(only("b"), all("a"))).toBe(true);
    expect(clientAccessWithin(only("a"), all("a"))).toBe(false);
    expect(clientAccessWithin(only("a"), only("a", "b"))).toBe(true);
    expect(clientAccessWithin(only("a", "c"), only("a", "b"))).toBe(false);
    expect(clientAccessWithin(all("x"), only("a"))).toBe(false);
    expect(clientAccessWithin(only(), only("a"))).toBe(true);
  });
});

describe("intersectClientAccess", () => {
  it("shows only the clients both show", () => {
    expect(intersectClientAccess(all("a"), all("b"))).toEqual(all("a", "b"));
    expect(intersectClientAccess(only("a", "b"), only("b", "c"))).toEqual(only("b"));
    expect(intersectClientAccess(all("a"), only("a", "b"))).toEqual(only("b"));
    expect(intersectClientAccess(only("a", "b"), all("b"))).toEqual(only("a"));
  });
});
