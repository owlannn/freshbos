import type { Page } from "@playwright/test";
import { expectNoSeriousViolations } from "./axe-helpers";
import { api, create, expect, test, today, uniq } from "./helpers";

/**
 * Document inbox (Expenses → Document inbox, /uploads): upload a receipt or bill, then record it as
 * an expense, an unpaid bill or a payment of a bill already in the books. The inbox is shared by
 * every spec, so each test finds its own files by their unique names.
 */

/** A tiny PNG (the upload sniffs the type from its bytes), unique to `tag`. */
function png(tag: string): Buffer {
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), Buffer.from(tag)]);
}

type FileRow = {
  source_id: string;
  original_filename: string | null;
  entity_type: string | null;
  entity_source_id: string | null;
  inbox_origin: string | null;
  links?: Array<{ entityType: string; entitySourceId: string }>;
};

async function fileNamed(page: Page, name: string): Promise<FileRow | undefined> {
  const { data } = await api<{ data: FileRow[] }>(page, "GET", "/api/files");
  return data.find((f) => f.original_filename === name);
}

async function upload(page: Page, files: Array<{ name: string; buffer: Buffer }>) {
  await page.goto("/uploads");
  await expect(page.getByRole("heading", { name: "Document inbox", level: 1 })).toBeVisible();
  // Wait for the initial /api/files and drafts queries to settle before uploading: uploading while
  // the initial query is still pending (data === undefined) lets invalidateQueries join the stale
  // pre-upload GET /api/files request instead of starting a fresh fetch (#986).
  await expect(
    page
      .getByRole("region", { name: "Documents to review" })
      .or(page.getByText("No documents to review")),
  ).toBeVisible();
  await page
    .locator('input[type="file"][multiple]')
    .setInputFiles(files.map((f) => ({ ...f, mimeType: "image/png" })));
  await expect(page.getByText(`Uploaded ${files.length} document(s)`).first()).toBeVisible();
  for (const { name } of files)
    await expect.poll(async () => (await fileNamed(page, name))?.inbox_origin).toBe("upload");
}

/** Picks the uploaded document in the inbox list (searching by its name) and returns the inbox. */
async function openInInbox(page: Page, name: string) {
  const inbox = page.getByRole("region", { name: "Documents to review" });
  await inbox.getByRole("searchbox", { name: "Search inbox" }).fill(name);
  const row = inbox.getByRole("button", { name: new RegExp(name.replaceAll("_", " ")) });
  await expect(row).toHaveCount(1);
  await row.click();
  await expect(row).toHaveAttribute("aria-pressed", "true");
  return inbox;
}

test("an uploaded receipt is filed as an expense, another as an unpaid bill", async ({
  page,
}, testInfo) => {
  const tag = Math.random().toString(36).slice(2, 8);
  const receiptName = `coffee-${tag}.png`;
  const billName = `supplier-bill-${tag}.png`;
  await upload(page, [
    { name: receiptName, buffer: png(`receipt ${tag}`) },
    { name: billName, buffer: png(`bill ${tag}`) },
  ]);

  // The receipt: New expense. Nothing is recorded until it's saved.
  const inbox = await openInInbox(page, receiptName);
  await expectNoSeriousViolations(page, "document inbox", testInfo, "#main-content");
  await inbox.getByRole("button", { name: "New expense" }).click();
  const expense = page.getByRole("dialog", { name: "Create Expense from Receipt" });
  const vendor = uniq("Example Coffee");
  // An amount of its own: the same merchant and amount on the same day asks about a duplicate.
  const amount = (10 + Math.floor(Math.random() * 9000) / 100).toFixed(2);
  await expense.getByPlaceholder("Merchant name").fill(vendor);
  await expense.getByRole("textbox", { name: "Amount" }).fill(amount);
  await expense.getByRole("button", { name: "Create Expense" }).click();
  await expect(expense).toBeHidden();

  const expenses = async () =>
    ((await api(page, "GET", "/api/resources/expenses")).data as Array<Record<string, any>>).filter(
      (e) => e.vendor === vendor,
    );
  await expect.poll(async () => (await expenses()).length).toBe(1);
  const [saved] = await expenses();
  expect(saved.amount).toBe(amount);
  // The receipt is now the expense's, and it has left the inbox.
  await expect
    .poll(async () => {
      const f = await fileNamed(page, receiptName);
      return f?.entity_source_id ?? f?.links?.[0]?.entitySourceId;
    })
    .toBe(saved.sourceId);
  await inbox.getByRole("searchbox", { name: "Search inbox" }).fill(receiptName);
  await expect(inbox.getByRole("status")).toHaveText("No matching documents.");

  // The supplier's bill: Unpaid bill.
  await openInInbox(page, billName);
  await inbox.getByRole("button", { name: "Unpaid bill" }).click();
  const bill = page.getByRole("dialog", { name: "New Bill" });
  const supplier = uniq("Example Supplies");
  await bill.getByLabel("Vendor").fill(supplier);
  await bill.getByRole("textbox", { name: "Description" }).fill("Printer paper");
  await bill.getByRole("textbox", { name: "Rate" }).fill("240");
  await bill.getByRole("button", { name: "Save Bill" }).click();
  await expect(bill).toBeHidden();

  const bills = async () => {
    const { data: vendors } = await api(page, "GET", "/api/resources/billVendors");
    const vendor = (vendors as Array<Record<string, any>>).find((v) => v.title === supplier);
    if (!vendor) return [];
    const { data } = await api(page, "GET", "/api/resources/bills");
    return (data as Array<Record<string, any>>).filter((b) => b.vendorSourceId === vendor.sourceId);
  };
  await expect.poll(async () => (await bills()).length).toBe(1);
  const [unpaid] = await bills();
  expect(Number(unpaid.amount)).toBe(240);
  expect(unpaid.status).toBe("unpaid");
  await expect
    .poll(async () => {
      const f = await fileNamed(page, billName);
      return f?.entity_source_id ?? f?.links?.[0]?.entitySourceId;
    })
    .toBe(unpaid.sourceId);
  // No expense was made from the bill.
  expect(
    ((await api(page, "GET", "/api/resources/expenses")).data as Array<Record<string, any>>).some(
      (e) => e.vendor === supplier,
    ),
  ).toBe(false);
});

test("a payment receipt is filed as a bill payment that pays down an open bill", async ({
  page,
}) => {
  const supplier = uniq("Example Hosting");
  const vendor = await create(page, "billVendors", { name: supplier, currencyCode: "USD" });
  const bill = await create(page, "bills", {
    vendorSourceId: vendor.sourceId,
    issue_date: today(-10),
    due_date: today(20),
    currencyCode: "USD",
    lines: [{ category: "Hosting", amount: "300.00" }],
  });
  expect(Number(bill.amount)).toBe(300);

  const tag = Math.random().toString(36).slice(2, 8);
  const name = `hosting-receipt-${tag}.png`;
  await upload(page, [{ name, buffer: png(`payment ${tag}`) }]);

  const inbox = await openInInbox(page, name);
  await inbox.getByRole("button", { name: "Bill payment" }).click();
  const dialog = page.getByRole("dialog", { name: "Record bill payment" });
  await dialog.getByRole("textbox", { name: "Payment amount" }).fill("120");
  const billPicker = dialog.getByRole("combobox", { name: "Existing bill" });
  const option = billPicker.locator("option").filter({ hasText: supplier });
  await expect(option).toHaveCount(1);
  await billPicker.selectOption({ label: (await option.textContent())! });
  await dialog.getByRole("combobox", { name: "Method" }).selectOption({ index: 1 });
  await dialog.getByRole("button", { name: "Record payment" }).click();
  await expect(dialog).toBeHidden();
  await expect(
    page.getByText("Payment recorded and receipt attached to the bill").first(),
  ).toBeVisible();

  // The bill is partly paid, with $180.00 left; the receipt is on the bill; no expense was made.
  await expect
    .poll(async () => {
      const { data } = await api(page, "GET", `/api/resources/bills/${bill.sourceId}`);
      return [data.status, Number(data.paidAmount ?? data.rawJson?.amount_paid ?? 0)];
    })
    .toEqual(["partial", 120]);
  const payments = (
    (await api(page, "GET", "/api/resources/billPayments")).data as Array<Record<string, any>>
  ).filter((p) => p.billSourceId === bill.sourceId);
  expect(payments.map((p) => Number(p.amount))).toEqual([120]);
  await expect
    .poll(async () => {
      const f = await fileNamed(page, name);
      return f?.entity_source_id ?? f?.links?.[0]?.entitySourceId;
    })
    .toBe(bill.sourceId);
  expect(
    ((await api(page, "GET", "/api/resources/expenses")).data as Array<Record<string, any>>).some(
      (e) => e.vendor === supplier,
    ),
  ).toBe(false);
});

test("uploading the same file again warns that it was uploaded before", async ({ page }) => {
  const tag = Math.random().toString(36).slice(2, 8);
  const bytes = png(`duplicate ${tag}`);
  const first = `lunch-${tag}.png`;
  const second = `lunch-copy-${tag}.png`;
  await upload(page, [{ name: first, buffer: bytes }]);
  // The inbox has it (the page checks new uploads against the files it has loaded).
  const inbox = page.getByRole("region", { name: "Documents to review" });
  await inbox.getByRole("searchbox", { name: "Search inbox" }).fill(tag);
  await expect(inbox.getByRole("button", { name: new RegExp(`lunch.*${tag}`) })).toHaveCount(1);

  // The same bytes under another name: uploaded anyway, and the toast says it's a repeat (#842).
  await page
    .locator('input[type="file"][multiple]')
    .setInputFiles({ name: second, mimeType: "image/png", buffer: bytes });
  await expect(
    page.getByText(`Already uploaded before: ${second} (same as ${first})`).first(),
  ).toBeVisible();
  await expect.poll(async () => (await fileNamed(page, second))?.inbox_origin).toBe("upload");

  // Both are in the inbox, each marked as the same file uploaded twice.
  const rows = inbox.getByRole("button", { name: new RegExp(`lunch.*${tag}`) });
  await expect(rows).toHaveCount(2);
  for (const row of await rows.all()) await expect(row).toContainText("Same file uploaded twice");
});

test("an emailed receipt in JPY opens Bill payment with whole yen", async ({ page }) => {
  const tag = Math.random().toString(36).slice(2, 8);
  const name = `jpy-bill-pay-${tag}.png`;
  await upload(page, [{ name, buffer: png(`jpy bill pay ${tag}`) }]);
  const file = await fileNamed(page, name);
  expect(file).toBeTruthy();

  await page.route("**/api/expenses/drafts", (route) =>
    route.fulfill({
      json: {
        data: [
          {
            sourceId: `draft-jpy-${tag}`,
            fileSourceId: file!.source_id,
            originalFilename: name,
            mediaType: "image/png",
            staffName: null,
            createdAt: new Date().toISOString(),
            fields: {
              vendor: `Kyoto Line ${tag}`,
              date: today(-1),
              amount: "1100.00",
              currencyCode: "JPY",
            },
          },
        ],
      },
    }),
  );
  await page.goto("/uploads");
  const inbox = await openInInbox(page, name);
  await inbox.getByRole("button", { name: "Bill payment" }).click();
  const dialog = page.getByRole("dialog", { name: "Record bill payment" });
  const amount = dialog.getByRole("textbox", { name: "Payment amount" });
  await expect(amount).toHaveValue("1100");
  await expect(amount).not.toHaveAttribute("data-refused");
  await amount.blur();
  await expect(amount).toHaveValue("¥1,100");
});
