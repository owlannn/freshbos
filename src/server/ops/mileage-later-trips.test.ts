/**
 * The CRA and HMRC rate drops after a yearly distance. A trip that is added, changed or deleted moves
 * that point for the driver's later trips, so they are valued again. Fictional data only.
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { writeSettingsSection } from "../settings-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

async function setup() {
  const app = createTestApp();
  t = app;
  await app.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
  const send = async (method: string, path: string, body?: unknown) => {
    const res = await app.request(method, `/api/expenses${path}`, body);
    expect(res.status, JSON.stringify(res.json)).toBeLessThan(300);
    return res.json;
  };
  const trip = (date: string, distance: number, rateId = "CA") => ({ date, distance, rateId });
  const add = (date: string, distance: number, rateId?: string) =>
    send("POST", "/mileage", trip(date, distance, rateId));
  const expense = (tripRow: any) =>
    app.sqlite
      .prepare("SELECT * FROM expenses WHERE source_id = ?")
      .get(tripRow.expense_source_id) as Record<string, any>;
  /** What a trip and its expense say now: they are the same unless the expense was changed. */
  const amounts = async (tripRow: any) => {
    const now = (await send("GET", `/mileage/${tripRow.source_id}`)).data;
    return [now.amount, expense(tripRow).amount];
  };
  return { app, send, trip, add, expense, amounts };
}

describe("a driver's later trips in the year", () => {
  it("reports the same number of changed trips when the first answer was lost", async () => {
    const s = await setup();
    await s.add("2026-02-01", 4900);
    const june = (await s.add("2026-06-01", 100)).data;
    const body = { ...s.trip("2026-03-01", 1000), clientRequestId: "late-trip" };
    expect(await s.send("POST", "/mileage", body)).toMatchObject({ laterTripsChanged: 1 });
    expect(await s.send("POST", "/mileage", body)).toMatchObject({
      replayed: true,
      laterTripsChanged: 1,
    });
    expect(await s.amounts(june)).toEqual(["67.00", "67.00"]);
  });

  it("are valued again when an earlier trip is added, changed or deleted", async () => {
    const s = await setup();
    await s.add("2026-02-01", 4900);
    const june = (await s.add("2026-06-01", 100)).data;
    expect(await s.amounts(june)).toEqual(["73.00", "73.00"]);

    // Logged late: 6,000 km in all is 5,000 × 0.73 + 1,000 × 0.67 = 4,320.00.
    const march = await s.add("2026-03-01", 1000);
    expect(march).toMatchObject({ laterTripsChanged: 1, data: { amount: "676.00" } });
    expect(await s.amounts(june)).toEqual(["67.00", "67.00"]);
    expect(s.expense(june).notes).toBe("Mileage: 100 km × 0.67 CAD");
    const history = await s.app.request(
      "GET",
      `/api/resources/expenses/${june.expense_source_id}/history`,
    );
    expect(history.json.data.at(-1).changes).toContainEqual({
      field: "amount",
      from: "73.00",
      to: "67.00",
    });

    const path = `/mileage/${march.data.source_id}`;
    expect(await s.send("PUT", path, s.trip("2026-03-01", 50))).toMatchObject({
      laterTripsChanged: 1,
    });
    // 4,950 km before it: half at each rate.
    expect(await s.amounts(june)).toEqual(["70.00", "70.00"]);
    // Nothing moves for a trip that doesn't change the distance.
    expect(await s.send("PUT", path, s.trip("2026-03-02", 50))).toMatchObject({
      laterTripsChanged: 0,
    });
    expect(await s.send("DELETE", path)).toMatchObject({ laterTripsChanged: 1 });
    expect(await s.amounts(june)).toEqual(["73.00", "73.00"]);
  });

  it("are valued again in the year and rate table a trip moves out of", async () => {
    const s = await setup();
    const big = (await s.add("2026-02-01", 5000)).data;
    const june = (await s.add("2026-06-01", 100)).data;
    const nextYear = (await s.add("2025-06-01", 100)).data;
    expect(await s.amounts(june)).toEqual(["67.00", "67.00"]);
    const path = `/mileage/${big.source_id}`;
    expect(await s.send("PUT", path, s.trip("2025-02-01", 5000))).toMatchObject({
      laterTripsChanged: 2,
    });
    expect(await s.amounts(june)).toEqual(["73.00", "73.00"]);
    expect(await s.amounts(nextYear)).toEqual(["66.00", "66.00"]);
    // Another table counts its own distance.
    expect(await s.send("PUT", path, s.trip("2025-02-01", 5000, "CA-territories"))).toMatchObject({
      laterTripsChanged: 1,
    });
    expect(await s.amounts(nextYear)).toEqual(["72.00", "72.00"]);
  });

  it("keep their amount when it's invoiced, locked, changed by hand or from older rates", async () => {
    const s = await setup();
    await s.add("2026-02-01", 5000);
    const invoiced = (await s.add("2026-06-01", 100)).data;
    const byHand = (await s.add("2026-06-02", 100)).data;
    const open = (await s.add("2026-06-03", 100)).data;
    s.app.sqlite
      .prepare("UPDATE expenses SET status = 2, invoice_source_id = 'inv-1' WHERE source_id = ?")
      .run(invoiced.expense_source_id);
    await s.send("PUT", `/${byHand.expense_source_id}`, { amount: "60.00" });
    const big = (await s.send("GET", "/mileage?end=2026-02-01")).data[0];
    const edit = (distance: number) =>
      s.send("PUT", `/mileage/${big.source_id}`, s.trip("2026-02-01", distance));

    expect(await edit(500)).toMatchObject({ laterTripsChanged: 1 });
    expect(await s.amounts(invoiced)).toEqual(["67.00", "67.00"]);
    expect(await s.amounts(byHand)).toEqual(["67.00", "60.00"]);
    expect(await s.amounts(open)).toEqual(["73.00", "73.00"]);

    const { periods } = (await s.send("GET", "/mileage/rates")).data.rates.find(
      (r: any) => r.id === "CA",
    );
    const rates = (rate: string) =>
      s.send("PUT", "/mileage/rates", {
        rates: [{ id: "CA", periods: [periods[0], { ...periods[1], rate }] }],
      });
    await rates("0.75");
    expect(await edit(5000)).toMatchObject({ laterTripsChanged: 0 });
    expect(await s.amounts(open)).toEqual(["73.00", "73.00"]);
    await rates("0.73");
    // The trips that keep their amount were driven: 4,850 + 100 + 100 km before the open one.
    expect(await edit(4850)).toMatchObject({ laterTripsChanged: 1 });
    expect(await s.amounts(open)).toEqual(["67.00", "67.00"]);

    // Books closed through 2 June, with a later trip whose expense was moved into them.
    writeSettingsSection(s.app.db, "accounting", { financialLockDate: "2026-06-02" });
    const later = (await s.add("2026-06-05", 100)).data;
    expect(await s.amounts(later)).toEqual(["67.00", "67.00"]);
    s.app.sqlite
      .prepare("UPDATE expenses SET date = '2026-06-01' WHERE source_id = ?")
      .run(later.expense_source_id);
    s.app.sqlite
      .prepare("UPDATE mileage_trips SET distance = '500' WHERE source_id = ?")
      .run(big.source_id);
    expect(await s.add("2026-06-04", 10)).toMatchObject({ laterTripsChanged: 0 });
    expect(await s.amounts(later)).toEqual(["67.00", "67.00"]);
  });

  it("keep their amount when their expense is in a completed bank reconciliation", async () => {
    const s = await setup();
    const feb = (await s.add("2026-02-01", 4800)).data;
    const reconciled = (await s.add("2026-06-01", 100)).data;
    const open = (await s.add("2026-06-02", 100)).data;
    const conn = (
      await s.app.request("POST", "/api/resources/bankConnections", {
        institutionName: "Test Bank",
        accountName: "Chequing",
        currencyCode: "CAD",
        balance: "0.00",
      })
    ).json.data.sourceId;
    s.app.sqlite
      .prepare(
        `INSERT INTO bank_transactions (source_id, bank_connection_source_id, date, amount, currency_code, description, status, raw_json)
         VALUES ('btx-rec-1', ?, '2026-06-01', '73.00', 'CAD', 'Mileage', 'unmatched', '{}')`,
      )
      .run(conn);
    expect(
      (
        await s.app.request("POST", "/api/banking/transactions/btx-rec-1/match", {
          type: "expense",
          sourceId: reconciled.expense_source_id,
        })
      ).status,
    ).toBe(200);
    const rec = await s.app.request("POST", "/api/banking/reconciliations", {
      bankConnectionSourceId: conn,
      statementStartDate: "2026-06-01",
      statementEndDate: "2026-06-30",
      openingBalance: "100.00",
      endingBalance: "27.00",
    });
    const recId = rec.json.reconciliation.sourceId;
    expect(
      (
        await s.app.request("POST", `/api/banking/reconciliations/${recId}/clear`, {
          transactionSourceIds: ["btx-rec-1"],
          cleared: true,
        })
      ).status,
    ).toBe(200);
    expect(
      (await s.app.request("POST", `/api/banking/reconciliations/${recId}/finish`, {})).status,
    ).toBe(200);

    // Adding, editing and deleting an earlier trip all succeed; the reconciled trip stays put
    // while still counting toward the yearly distance for later trips.
    const march = await s.add("2026-03-01", 200);
    expect(march).toMatchObject({ laterTripsChanged: 1 });
    expect(await s.amounts(reconciled)).toEqual(["73.00", "73.00"]);
    expect(await s.amounts(open)).toEqual(["67.00", "67.00"]);
    // 4,600 + 200 + 100 = 4,900 km before open: back to the first rate.
    expect(
      await s.send("PUT", `/mileage/${feb.source_id}`, s.trip("2026-02-01", 4600)),
    ).toMatchObject({ laterTripsChanged: 1 });
    expect(await s.amounts(reconciled)).toEqual(["73.00", "73.00"]);
    expect(await s.amounts(open)).toEqual(["73.00", "73.00"]);
    // Re-add distance so deleting march drops open back from 67.00 to 73.00.
    expect(
      await s.send("PUT", `/mileage/${feb.source_id}`, s.trip("2026-02-01", 4800)),
    ).toMatchObject({ laterTripsChanged: 1 });
    expect(await s.amounts(open)).toEqual(["67.00", "67.00"]);
    expect(await s.send("DELETE", `/mileage/${march.data.source_id}`)).toMatchObject({
      laterTripsChanged: 1,
    });
    expect(await s.amounts(reconciled)).toEqual(["73.00", "73.00"]);
    expect(await s.amounts(open)).toEqual(["73.00", "73.00"]);
    // Deleting the remaining earlier trip also succeeds while reconciled stays at 73.00.
    expect(await s.send("DELETE", `/mileage/${feb.source_id}`)).toMatchObject({
      laterTripsChanged: 0,
    });
    expect(await s.amounts(reconciled)).toEqual(["73.00", "73.00"]);
  });

  it("keep their amount when a fixed tax would exceed the new amount", async () => {
    const s = await setup();
    const feb = (await s.add("2026-02-01", 4800)).data;
    const fixedTax = (await s.add("2026-06-01", 100)).data;
    const pctTax = (await s.add("2026-06-02", 100)).data;
    await s.send("PUT", `/${fixedTax.expense_source_id}`, {
      amount: "73.00",
      taxInclusive: true,
      taxName1: "Fixed",
      taxAmount1: "70.00",
    });
    await s.send("PUT", `/${pctTax.expense_source_id}`, {
      amount: "73.00",
      taxInclusive: true,
      taxName1: "HST",
      taxPercent1: "13",
    });

    // Fixed tax (70.00) exceeds the lowered amount (67.00), so that trip stays at 73.00 while
    // still counting toward the yearly distance; the percent-tax trip drops to 67.00.
    const march = await s.add("2026-03-01", 200);
    expect(march).toMatchObject({ laterTripsChanged: 1 });
    expect(await s.amounts(fixedTax)).toEqual(["73.00", "73.00"]);
    expect(await s.amounts(pctTax)).toEqual(["67.00", "67.00"]);

    expect(
      await s.send("PUT", `/mileage/${feb.source_id}`, s.trip("2026-02-01", 4600)),
    ).toMatchObject({ laterTripsChanged: 1 });
    expect(await s.amounts(fixedTax)).toEqual(["73.00", "73.00"]);
    expect(await s.amounts(pctTax)).toEqual(["73.00", "73.00"]);
    expect(
      await s.send("PUT", `/mileage/${feb.source_id}`, s.trip("2026-02-01", 4800)),
    ).toMatchObject({ laterTripsChanged: 1 });
    expect(await s.amounts(fixedTax)).toEqual(["73.00", "73.00"]);
    expect(await s.amounts(pctTax)).toEqual(["67.00", "67.00"]);
  });

  it("matches rates written with trailing zeros and skips trips with no breakdown", async () => {
    const s = await setup();
    const { periods } = (await s.send("GET", "/mileage/rates")).data.rates.find(
      (r: any) => r.id === "CA",
    );
    const setRate = (rate: string) =>
      s.send("PUT", "/mileage/rates", {
        rates: [{ id: "CA", periods: [periods[0], { ...periods[1], rate }] }],
      });

    await s.add("2026-02-01", 4800);
    const june = (await s.add("2026-06-01", 100)).data;
    const noBreakdown = (await s.add("2026-06-02", 100)).data;
    expect(await s.amounts(june)).toEqual(["73.00", "73.00"]);
    expect(await s.amounts(noBreakdown)).toEqual(["73.00", "73.00"]);
    s.app.sqlite
      .prepare("UPDATE mileage_trips SET rate_breakdown = NULL WHERE source_id = ?")
      .run(noBreakdown.source_id);

    await setRate("0.730");
    // Same numeric rate (0.730 == 0.73), so June is valued again; the row with no breakdown stays put.
    const march = await s.add("2026-03-01", 1000);
    expect(march).toMatchObject({ laterTripsChanged: 1 });
    expect(await s.amounts(june)).toEqual(["67.00", "67.00"]);
    expect(await s.amounts(noBreakdown)).toEqual(["73.00", "73.00"]);

    // Restore 0.73: June (now saved with 0.67) moves back to 73.00, noBreakdown still stays put.
    await setRate("0.73");
    expect(await s.send("DELETE", `/mileage/${march.data.source_id}`)).toMatchObject({
      laterTripsChanged: 1,
    });
    expect(await s.amounts(june)).toEqual(["73.00", "73.00"]);
    expect(await s.amounts(noBreakdown)).toEqual(["73.00", "73.00"]);
  });

  it("keeps the UK tax year boundary at 6 April", async () => {
    const s = await setup();
    await s.add("2025-05-01", 9900, "UK");
    const apr5 = (await s.add("2026-04-05", 100, "UK")).data;
    const apr6 = (await s.add("2026-04-06", 100, "UK")).data;
    expect(await s.amounts(apr5)).toEqual(["45.00", "45.00"]);
    expect(await s.amounts(apr6)).toEqual(["55.00", "55.00"]);
    const late = await s.add("2025-06-01", 200, "UK");
    expect(late).toMatchObject({ laterTripsChanged: 1 });
    expect(await s.amounts(apr5)).toEqual(["25.00", "25.00"]);
    expect(await s.amounts(apr6)).toEqual(["55.00", "55.00"]);
  });

  it("refuses deleting or editing a closed-month trip even after its expense is deleted", async () => {
    const s = await setup();
    const jan = (await s.add("2026-01-15", 5000)).data;
    const feb = (await s.add("2026-02-10", 100)).data;
    expect(await s.amounts(feb)).toEqual(["67.00", "67.00"]);

    await s.send("DELETE", `/${jan.expense_source_id}`);
    writeSettingsSection(s.app.db, "accounting", { financialLockDate: "2026-01-31" });

    const del = await s.app.request("DELETE", `/api/expenses/mileage/${jan.source_id}`);
    expect(del.status).toBe(409);

    const edit = await s.app.request(
      "PUT",
      `/api/expenses/mileage/${jan.source_id}`,
      s.trip("2026-02-15", 5000),
    );
    expect(edit.status).toBe(409);

    expect(await s.amounts(feb)).toEqual(["67.00", "67.00"]);
  });
});
