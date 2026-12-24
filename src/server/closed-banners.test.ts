// #1287: the introduction blocks a member closed are kept on the server. Fictional data only.
import { afterEach, beforeEach, expect, it } from "vite-plus/test";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "./test-utils";
import { resolveMemberPermissions } from "./services/auth-service";
import type { RoleName } from "./services/auth-service";
import { checkApiEndpointPermission } from "../shared/api-permissions";

let app: ReturnType<typeof createTestApp>;
beforeEach(async () => {
  app = createTestApp();
  await app.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
});
afterEach(() => app.close());

const closed = async () => (await app.request("GET", "/api/closed-banners")).json.data;
const close = (id: string) => app.request("POST", "/api/closed-banners", { id });

it("keeps each closed block once, next to the dashboard layout", async () => {
  expect(await closed()).toEqual([]);
  const layout = { order: ["spending"], hidden: ["bank"] };
  await app.request("PUT", "/api/dashboard/layout", layout);
  await close("clients-page-v2");
  await close("projects-v1");
  await close("clients-page-v2");
  expect(await closed()).toEqual(["clients-page-v2", "projects-v1"]);
  expect((await app.request("GET", "/api/auth/session")).json.closedBanners).toEqual(
    await closed(),
  );
  expect((await app.request("GET", "/api/dashboard/layout")).json.data).toEqual(layout);
  expect((await close("<b>")).status).toBe(400);
});

it("never grows past 60 blocks", async () => {
  for (let i = 0; i < 62; i += 1) await close(`block-${i}`);
  const ids = await closed();
  expect(ids).toHaveLength(60);
  expect(ids.at(-1)).toBe("block-61");
});

it("is every member's own to read and change, whatever their role", () => {
  for (const role of ["admin", "manager", "accountant", "employee", "contractor"] as RoleName[])
    for (const method of ["GET", "POST"])
      expect(
        checkApiEndpointPermission(method, "/api/closed-banners", {
          ...resolveMemberPermissions(role, undefined),
          role,
        }).allowed,
      ).toBe(true);
});
