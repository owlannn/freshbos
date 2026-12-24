import type { Page } from "@playwright/test";
import { api, createClient, expect, test, uniq } from "./helpers";

// Invoices → More Actions → Import Invoices, with another app's export (#1251).

const HEAD =
  "*InvoiceNo,*Customer,*InvoiceDate,*DueDate,Item(Product/Service),ItemDescription,ItemQuantity,ItemRate,*ItemAmount,Tax Name,Tax Rate,Invoice Total";

async function openImport(page: Page, csv: string) {
  await page.goto("/invoices");
  await page.getByRole("button", { name: "More Actions" }).first().click();
  await page.getByRole("menuitem", { name: "Import Invoices" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.locator('input[type="file"]').setInputFiles({
    name: "invoices.csv",
    mimeType: "text/csv",
    buffer: Buffer.from(csv),
  });
  return dialog;
}

const byNumber = async (page: Page, numbers: string[]) =>
  (
    await api(
      page,
      "GET",
      `/api/invoices/list?numbers=${encodeURIComponent(JSON.stringify(numbers))}`,
    )
  ).data.rows as Array<{ sourceId: string; invoiceNumber: string }>;

test("an export becomes invoices with their lines, and importing it again adds nothing", async ({
  page,
}) => {
  const known = await createClient(page);
  const newName = uniq("Rocket Supplies");
  const [a, b, c] = ["A", "B", "C"].map((n) => uniq(n).replaceAll(" ", "-"));
  const csv = `${HEAD}
${a},${known.organization},25/09/2025,25/10/2025,Design,Home page,2,150.00,300.00,HST,13,452.00
${a},${known.organization},25/09/2025,25/10/2025,Hosting,,1,100.00,100.00,HST,13,452.00
${b},${newName},03/10/2025,02/11/2025,Support,October,1.5,80.00,120.00,,,120.00
${b},${newName},03/10/2025,02/11/2025,Travel,,1,30.00,30.00,,,
${c},${newName},04/10/2025,03/11/2025,Support,November,1,300.00,300.00,,,270.00
`.replace(",120.00\n", ",150.00\n");

  const dialog = await openImport(page, csv);
  await expect(dialog.getByText("2 ready, 1 differs from the file.")).toBeVisible();
  await expect(dialog.getByText(`1 new client will be added: ${newName}.`)).toBeVisible();
  await expect(
    dialog.getByRole("cell", { name: "The file's total is 270.00, BosBooks works out 300.00" }),
  ).toBeVisible();
  await dialog.getByRole("button", { name: "Import 2 invoices" }).click();

  // The window stays open to say what happened.
  await expect(dialog.getByText("Imported 2 sent invoices and added 1 client.")).toBeVisible();
  await expect(dialog.getByText(`Line 6 (${c}): The file's total is 270.00`)).toBeVisible();
  await dialog.getByRole("button", { name: "Done" }).click();

  const rows = await byNumber(page, [a, b, c]);
  expect(rows.map((r) => r.invoiceNumber).sort()).toEqual([a, b]);
  const first = (
    await api(
      page,
      "GET",
      `/api/resources/invoices/${rows.find((r) => r.invoiceNumber === a)!.sourceId}`,
    )
  ).data;
  expect(first).toMatchObject({
    clientSourceId: known.sourceId,
    createDate: "2025-09-25",
    dueDate: "2025-10-25",
    amount: "452.00",
  });
  expect(first.lines).toHaveLength(2);

  const again = await openImport(page, csv);
  await expect(
    again.getByText("0 ready, 2 already in BosBooks, 1 differs from the file."),
  ).toBeVisible();
  await expect(again.getByRole("button", { name: "Import 0 invoices" })).toBeDisabled();
  // The one left out can still be imported on purpose; the others stay as they are.
  await again.getByRole("checkbox").check();
  await again.getByRole("button", { name: "Import 1 invoice" }).click();
  await expect(again.getByText("Skipped 2 invoices already in BosBooks.")).toBeVisible();
  await expect(again.getByText(`Line 2 (${a})`)).toBeVisible();
  await expect(again.getByText(`Line 4 (${b})`)).toBeVisible();
  await expect(
    again.getByText("Check 1 imported invoice that differs from the file:"),
  ).toBeVisible();
  expect(await byNumber(page, [a, b, c])).toHaveLength(3);
});

test("a replacement CSV needs its own date order and approval for differences", async ({
  page,
}) => {
  const csv = (n: string) => `Invoice No,Date,Client,Amount,Total\n${n},01/02/2025,Acme,120,100`;
  const dialog = await openImport(page, csv(uniq("First")).replace("\n", "\r\n"));
  const order = dialog.getByLabel("Dates are written");
  await order.selectOption("day");
  await dialog.locator("#invoice-import-notes").selectOption("Client");
  await dialog.getByRole("checkbox").check();
  await dialog.getByLabel("CSV Content").fill(csv(uniq("Second")));
  await expect(order).toHaveValue("");
  await order.selectOption("month");
  await expect(dialog.getByRole("checkbox")).not.toBeChecked();
  // The textarea normalizes the upload's CRLF to LF, but the headers are unchanged.
  await expect(dialog.locator("#invoice-import-notes")).toHaveValue("Client");

  // A blank first line doesn't make two different headers the same.
  const third = "\n" + csv(uniq("Third"));
  await dialog.getByLabel("CSV Content").fill(third);
  await dialog.locator("#invoice-import-notes").selectOption("Client");
  await dialog.getByLabel("CSV Content").fill(third.replace("Total", "Notes"));
  await expect(dialog.locator("#invoice-import-notes")).toHaveValue("Notes");
});

test("all differences are visible even past the usual preview limit", async ({ page }) => {
  const prefix = uniq("Mismatch");
  const rows = Array.from({ length: 201 }, (_, i) => `${prefix}-${i},2025-01-01,Acme,120,100`);
  const dialog = await openImport(page, "Invoice No,Date,Client,Amount,Total\n" + rows.join("\n"));
  await expect(dialog.getByText("0 ready, 201 differ")).toBeVisible();
  await expect(dialog.locator("tbody tr")).toHaveCount(201);
});

test("a phone shows why an invoice can't be imported without scrolling sideways", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const dialog = await openImport(
    page,
    `Invoice Number,Date,Client,Amount\n${uniq("INV20250000").replace(" ", "")},,${uniq("Rocket Supplies")},10\n`,
  );
  const reason = dialog.getByText("Missing issue date").first();
  await reason.scrollIntoViewIfNeeded();
  const [text, list] = [
    await reason.boundingBox(),
    await dialog.locator(".table-wrap").boundingBox(),
  ];
  expect(await dialog.locator(".table-wrap").evaluate((el) => el.scrollLeft)).toBe(0);
  expect(text!.x + text!.width).toBeLessThanOrEqual(list!.x + list!.width);
});

test("dates that could be read two ways are asked about, and Stop keeps what was imported", async ({
  page,
}) => {
  const client = await createClient(page);
  const prefix = uniq("S").replaceAll(" ", "-");
  // Ending in letters, not counting up: a new invoice in a parallel spec takes the number after the
  // last one made, which would be one that this file still needs.
  const numbers = Array.from(
    { length: 30 },
    (_, i) => `${prefix}-${"abcdef"[i % 6]}${"vwxyz"[i % 5]}`,
  );
  const csv = `Invoice Number,Date,Client,Amount\n${numbers
    .map((n) => `${n},03/04/2025,${client.organization},10`)
    .join("\n")}`;

  const dialog = await openImport(page, csv);
  await expect(dialog.getByRole("alert")).toContainText("could be day/month or month/day");
  await expect(dialog.getByRole("button", { name: /^Import \d/ })).toBeDisabled();
  await dialog.getByLabel("Dates are written").selectOption({ label: "Day first (31/01/2026)" });
  await expect(dialog.getByText("30 ready.")).toBeVisible();

  // Slowed down, so that Stop lands in the middle.
  await page.route("**/api/resources/invoices", async (route) => {
    await new Promise((r) => setTimeout(r, 100));
    await route.continue();
  });
  await dialog.getByRole("button", { name: "Import 30 invoices" }).click();
  await expect(dialog.getByRole("button", { name: /^Importing [3-9] of 30/ })).toBeVisible();
  await dialog.getByRole("button", { name: "Stop" }).click();
  await expect(dialog.getByText(/^Stopped with \d+ invoices to go/)).toBeVisible();
  await dialog.getByRole("button", { name: "Done" }).click();
  await page.unroute("**/api/resources/invoices");
  const kept = (await byNumber(page, numbers)).length;
  expect(kept).toBeGreaterThan(2);
  expect(kept).toBeLessThan(30);

  const again = await openImport(page, csv);
  await again.getByLabel("Dates are written").selectOption({ label: "Day first (31/01/2026)" });
  await again.getByRole("button", { name: `Import ${30 - kept} invoice` }).click();
  await expect(again.getByText(`Skipped ${kept} invoices already in BosBooks.`)).toBeVisible({
    timeout: 30_000,
  });
  expect(await byNumber(page, numbers)).toHaveLength(30);
});
