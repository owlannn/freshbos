/**
 * The assistant tools' own descriptions, tried out: each example is sent as written and must come to
 * the total written beside it. An invoice line's tax is a percent, an expense's or a bill's can be money.
 */
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { recurringProfiles } from "../../db/schema";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

type Tool = { name: string; inputSchema: { properties: Record<string, { description?: string }> } };

let app: ReturnType<typeof createTestApp>;
let token: string;
let tools: Map<string, Tool>;
let clientSourceId: string;

const rpc = async (method: string, params?: unknown) =>
  (
    await app.request(
      "POST",
      "/api/mcp",
      { jsonrpc: "2.0", id: 1, method, params },
      { Cookie: "", Authorization: `Bearer ${token}` },
    )
  ).json.result;

async function call(name: string, args: Record<string, unknown>) {
  const result = await rpc("tools/call", { name, arguments: args });
  expect(result.isError, result.content[0].text).toBeUndefined();
  return JSON.parse(result.content[0].text).data;
}

/** The example lines after `label` in a tool's description, and the total it says they come to. */
function example(tool: string, label = "lines"): { lines: unknown[]; total: number } {
  const text = tools.get(tool)!.inputSchema.properties.data.description ?? "";
  const found = new RegExp(`${label}: (\\[\\{.*?\\}\\]) comes to (\\d+\\.\\d\\d)`).exec(text);
  expect(found, `${tool} has no example of ${label}`).not.toBeNull();
  return { lines: JSON.parse(found![1]), total: Number(found![2]) };
}

beforeEach(async () => {
  app = createTestApp();
  await app.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
  ({ token } = (await app.request("POST", "/api/auth/tokens", { name: "Assistant" })).json);
  tools = new Map((await rpc("tools/list")).tools.map((tool: Tool) => [tool.name, tool]));
  clientSourceId = (await call("create_client", { data: { organization: "Acme Inc." } })).sourceId;
});
afterEach(() => app.close());

describe("taxes in the assistant tools' descriptions", () => {
  it("bills the example total even if PST normally compounds", async () => {
    await app.request("POST", "/api/resources/taxes", { name: "PST", amount: 7, compound: true });
    const { lines, total } = example("create_invoice");
    const doc = await call("create_invoice", { data: { clientSourceId, lines } });
    expect(Number(doc.amount)).toBe(total);
  });

  it.each([
    ["create_invoice", "update_invoice"],
    ["create_estimate", "update_estimate"],
  ])("%s and %s bill what their example says", async (create, update) => {
    const made = example(create);
    const doc = await call(create, { data: { clientSourceId, lines: made.lines } });
    expect(Number(doc.amount)).toBe(made.total);

    const plain = await call(create, {
      data: { clientSourceId, lines: [{ name: "Work", qty: 1, unitCost: 1 }] },
    });
    const changed = example(update);
    const updated = await call(update, {
      sourceId: plain.sourceId,
      data: { lines: changed.lines },
    });
    expect(Number(updated.amount)).toBe(changed.total);
  });

  it.each(["creditNotes", "recurringProfiles"])(
    "create_resource and update_resource bill what their example says for %s",
    async (resource) => {
      const { lines, total } = example("create_resource");
      const data = {
        clientSourceId,
        lines,
        ...(resource === "creditNotes" ? {} : { frequency: "m" }),
      };
      const doc = await call("create_resource", { resource, data });
      expect(Number(doc.amount)).toBe(total);
      const changed = example("update_resource");
      const updated = await call("update_resource", {
        resource,
        sourceId: doc.sourceId,
        data: { lines: changed.lines },
      });
      expect(Number(updated.amount)).toBe(changed.total);
    },
  );

  it("create_resource's bill lines take the tax as money", async () => {
    const { lines, total } = example("create_resource", "bill lines");
    const vendor = await call("create_resource", {
      resource: "billVendors",
      data: { name: "Paper Co." },
    });
    const bill = await call("create_resource", {
      resource: "bills",
      data: { vendorSourceId: vendor.sourceId, issueDate: "2026-06-01", lines },
    });
    expect(Number(bill.amount)).toBe(total);
  });

  it("create_expense takes a tax as money or as a percent, as its fields say", async () => {
    const fields = tools.get("create_expense")!.inputSchema.properties;
    expect(fields.taxAmount1.description).toContain("money");
    expect(fields.taxPercent1.description).toContain("percent");
    const base = { vendor: "Paper Co.", amount: 105, date: "2026-06-01", taxName1: "GST" };
    for (const tax of [{ taxAmount1: 5 }, { taxPercent1: 5 }]) {
      const { rawJson } = await call("create_expense", { ...base, ...tax });
      expect(Number(rawJson.taxAmount1.amount)).toBe(5);
    }
  });

  // A field that means a percent on one record and money on another has to say so wherever it shows.
  it("never shows taxAmount1 without saying whether it is a percent or money", () => {
    for (const tool of tools.values())
      for (const [name, field] of Object.entries(tool.inputSchema.properties)) {
        const text = `${name} ${field.description ?? ""}`;
        if (text.includes("taxAmount1")) expect(text, tool.name).toMatch(/percent|money/);
      }
  });
});

describe("a document line's tax rate", () => {
  const line = { name: "Work", qty: 1, unitCost: 1000 };
  const total = async (resource: string, tax: Record<string, unknown>) => {
    const res = await app.request("POST", `/api/resources/${resource}`, {
      clientSourceId,
      lines: [{ ...line, ...tax }],
    });
    expect(res.status, JSON.stringify(res.json)).toBe(201);
    return Number(res.json.data.amount);
  };

  beforeEach(async () => {
    for (const [name, amount] of [
      ["GST", "5"],
      ["PST", "7"],
    ])
      await app.request("POST", "/api/resources/taxes", { name, amount });
  });

  it.each(["invoices", "estimates", "creditNotes", "recurringProfiles"])(
    "on %s is zero when only the tax's name is sent",
    async (resource) => {
      expect(await total(resource, { taxName1: "gst" })).toBe(1000);
      expect(await total(resource, { taxName1: "GST", taxName2: "PST" })).toBe(1000);
      // A rate that was sent wins, and a named tax at 0% stays possible (#970).
      expect(await total(resource, { taxName1: "GST", taxPercent1: 3 })).toBe(1030);
      for (const none of [0, "0", "", null])
        expect(await total(resource, { taxName1: "GST", taxPercent1: none })).toBe(1000);
      expect(await total(resource, { taxName1: "Not set up" })).toBe(1000);
      // FreshBooks' own shape: taxAmount1 is the percent.
      expect(await total(resource, { taxName1: "GST", taxAmount1: "5" })).toBe(1050);
    },
  );

  it("keeps a stored recurring line with no rate at zero when issued", async () => {
    const lines = [{ ...line, taxName1: "GST" }];
    const tpl = await app.request("POST", "/api/resources/recurringProfiles", {
      clientSourceId,
      lines,
      nextDate: "2999-01-01",
      status: "Paused",
    });
    // Old templates can have a name alone in their original lines.
    app.db.update(recurringProfiles).set({ linesJson: lines }).run();
    const issued = await app.request(
      "POST",
      `/api/resources/recurringProfiles/${tpl.json.data.sourceId}/actions/generate_now`,
      {},
    );
    expect(issued.status, JSON.stringify(issued.json)).toBe(200);
    const inv = await app.request("GET", `/api/resources/invoices/${issued.json.invoiceSourceId}`);
    expect(Number(inv.json.data.amount)).toBe(1000);
  });

  it("does not bill a deleted tax or its replacement by name", async () => {
    const path = "/api/resources/taxes";
    const tax = await app.request("POST", path, { name: "Local", amount: "4" });
    expect((await app.request("DELETE", path + "/" + tax.json.data.sourceId)).status).toBe(200);
    expect(await total("invoices", { taxName1: "Local" })).toBe(1000);
    expect((await app.request("POST", path, { name: "LOCAL", amount: "8" })).status).toBe(201);
    expect(await total("invoices", { taxName1: "local" })).toBe(1000);
  });

  it("on an edit keeps a named zero rate, including when omitted", async () => {
    const made = await app.request("POST", "/api/resources/invoices", {
      clientSourceId,
      lines: [{ ...line, taxName1: "GST", taxPercent1: 0 }],
    });
    const path = `/api/resources/invoices/${made.json.data.sourceId}`;
    // A discount on its own, and the record sent back as it was read, leave the 0% as it is.
    const discounted = await app.request("PUT", path, { discountValue: 10 });
    expect(Number(discounted.json.data.amount)).toBe(900);
    const again = await app.request("PUT", path, { lines: discounted.json.data.lines });
    expect(Number(again.json.data.amount)).toBe(900);
    const copy = await app.request("POST", `${path}/actions/duplicate`, {});
    expect(Number(copy.json.data.amount)).toBe(900);
    const named = await app.request("PUT", path, { lines: [{ ...line, taxName1: "GST" }] });
    expect(Number(named.json.data.amount)).toBe(900);
  });
});
