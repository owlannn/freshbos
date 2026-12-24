import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { APP_COMMIT, APP_VERSION } from "../shared/version";

const { callOp } = vi.hoisted(() => ({ callOp: vi.fn() }));
vi.mock("./rpc", () => ({
  apiHandlers: (handlers: unknown) => handlers,
  callOp,
  opResponse: (r: { ok: boolean; status: number; data?: unknown; error?: string }) =>
    Response.json(r.ok ? r.data : { ok: false, error: r.error }, { status: r.status }),
}));

import { Route } from "../routes/api/health";

async function getHealth(): Promise<Response> {
  const { handlers } = (
    Route.options as unknown as {
      server: { handlers: { GET: (ctx: { request: Request }) => Promise<Response> } };
    }
  ).server;
  return handlers.GET({ request: new Request("https://books.example.com/api/health") });
}

describe("GET /api/health", () => {
  beforeEach(() => callOp.mockReset());

  it("reports the database's version and the Worker's when they differ (#1212)", async () => {
    callOp.mockResolvedValue({
      ok: true,
      status: 200,
      headers: [],
      data: { ok: true, runtime: "worker", version: "0.0.1", commit: "abc1234" },
    });
    const res = await getHealth();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      runtime: "worker",
      version: "0.0.1",
      commit: "abc1234",
      worker: { version: APP_VERSION, commit: APP_COMMIT },
    });
  });

  it("passes a failure through (recovery mode)", async () => {
    callOp.mockResolvedValue({ ok: false, status: 503, headers: [], error: "Recovery" });
    const res = await getHealth();
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ ok: false, error: "Recovery" });
  });
});
