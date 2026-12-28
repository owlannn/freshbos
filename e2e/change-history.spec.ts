import { api, create, createClient, createInvoice, expect, test, today, uniq } from "./helpers";

test("history shows a line break added to short notes", async ({ page }) => {
  const client = await createClient(page);
  const invoice = await createInvoice(page, client.sourceId, 100, { notes: "First Second" });
  await api(page, "PUT", `/api/resources/invoices/${invoice.sourceId}`, { notes: "First\nSecond" });
  await page.goto(`/invoices/${invoice.sourceId}`);
  const edit = page.locator(".audit-changes li").filter({ hasText: "Notes:" });
  await expect(edit).toBeVisible();
  expect(await edit.innerText()).toContain('"First Second" → "First\nSecond"');
});

test("editing a payment or a bill shows what was changed before", async ({ page }) => {
  const client = await createClient(page);
  const invoice = await createInvoice(page, client.sourceId, 100);
  const payment = await create(page, "payments", {
    invoiceSourceId: invoice.sourceId,
    amount: 40,
  });
  await api(page, "PUT", `/api/resources/payments/${payment.sourceId}`, { amount: 55 });
  const vendorName = uniq("Paper Supplier");
  const vendor = await create(page, "billVendors", { name: vendorName });
  const bill = await create(page, "bills", {
    vendorSourceId: vendor.sourceId,
    issueDate: today(-3),
    dueDate: today(27),
    currencyCode: "USD",
    lines: [{ description: "Paper", amount: "40.00" }],
  });
  await api(page, "PUT", `/api/resources/bills/${bill.sourceId}`, { dueDate: today(57) });
  const history = page.getByTestId("record-change-history");

  await page.goto(`/invoices/${invoice.sourceId}`);
  await page.getByRole("button", { name: "Edit Payment" }).click();
  await history.locator("summary").click();
  await expect(history).toContainText("Amount: 40.00 → 55.00");

  await page.goto("/payments");
  const paid = page.getByRole("row").filter({ hasText: "$55.00" }).first();
  await paid.hover();
  await paid.getByRole("button", { name: /^Edit/ }).click();
  await history.locator("summary").click();
  await expect(history).toContainText("Amount: 40.00 → 55.00");

  await page.goto("/bills");
  const row = page.getByRole("row").filter({ hasText: vendorName });
  await row.hover();
  await row.getByRole("button", { name: /^Edit/ }).click();
  await history.locator("summary").click();
  await expect(history).toContainText("Due date:");
});
