import { api, create, createClient, createInvoice, expect, test, today, uniq } from "./helpers";
import { enableStripe, invoiceRow, MOCK_STRIPE, NO_MOCK_STRIPE, payOnline } from "./stripe-helpers";

function contrastRatio(fg: string, bg: string): number {
  const rgb = (c: string) => {
    const m = c.match(/[\d.]+/g);
    return m ? [Number(m[0]), Number(m[1]), Number(m[2])] : [0, 0, 0];
  };
  const lum = ([r, g, b]: number[]) => {
    const lin = [r, g, b].map((v) => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
  };
  const [l1, l2] = [lum(rgb(fg)), lum(rgb(bg))].sort((a, b) => b - a);
  return (l1 + 0.05) / (l2 + 0.05);
}

test("an invoice with a payment keeps its currency in the editor, also with another client", async ({
  page,
}) => {
  const client = await createClient(page);
  const europe = uniq("Initech Europe");
  await create(page, "clients", { organization: europe, currencyCode: "EUR" });
  const invoice = await createInvoice(page, client.sourceId, 100, { currencyCode: "USD" });
  const path = `/api/resources/invoices/${invoice.sourceId}`;

  const pickEurope = async () => {
    await page.goto(`/invoices/${invoice.sourceId}/edit`);
    await page.getByText("Currency", { exact: true }).first().click();
    await page.getByRole("button", { name: "Change Client" }).click();
    await page.getByPlaceholder("Search clients...").fill(europe);
    await page.getByRole("button", { name: europe }).click();
    await expect(page.getByRole("main")).toContainText(europe);
  };
  const currency = page.getByRole("combobox", { name: "Currency" });

  // Not paid yet: the invoice takes the client's currency.
  await pickEurope();
  await expect(currency).toBeEnabled();
  await expect(currency).toHaveValue("EUR");

  await create(page, "payments", {
    invoiceSourceId: invoice.sourceId,
    amount: "40.00",
    type: "Check",
  });
  await pickEurope();
  await expect(currency).toBeDisabled();
  await expect(currency).toHaveAccessibleDescription("An invoice with payments keeps its currency");
  await expect(currency).toHaveValue("USD");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/invoices/${invoice.sourceId}$`));
  const saved = (await api(page, "GET", path)).data;
  expect([saved.currencyCode, saved.paidAmount]).toEqual(["USD", "40.00"]);
  expect(saved.clientSourceId).not.toBe(client.sourceId);
});

test("applied credits, lowercase payment currencies, new invoices, and dark mode", async ({
  page,
}) => {
  const client = await createClient(page);
  const europe = uniq("Globex Europe");
  const eurClient = await create(page, "clients", { organization: europe, currencyCode: "EUR" });
  const canada = uniq("Maple Corp");
  await create(page, "clients", { organization: canada, currencyCode: "CAD" });
  const currency = page.getByRole("combobox", { name: "Currency" });

  // New invoice starts with the client's currency and still updates when another client is picked.
  await page.goto(`/invoices/new?clientId=${eurClient.sourceId}`);
  await page.getByText("Currency", { exact: true }).first().click();
  await expect(currency).toBeEnabled();
  await expect(currency).toHaveValue("EUR");
  await page.getByRole("button", { name: "Change Client" }).click();
  await page.getByPlaceholder("Search clients...").fill(canada);
  await page.getByRole("button", { name: canada }).click();
  await expect(currency).toHaveValue("CAD");

  // Applied credit locks the currency in the editor.
  const creditInv = await createInvoice(page, client.sourceId, 100, { currencyCode: "USD" });
  const credit = await create(page, "creditNotes", {
    clientSourceId: client.sourceId,
    currencyCode: "USD",
    date: today(-1),
    lines: [{ name: "Credit", qty: 1, unitCost: "40.00" }],
  });
  await create(page, "payments", {
    invoiceSourceId: creditInv.sourceId,
    creditNoteSourceId: credit.sourceId,
    amount: "40.00",
    type: "Credit",
  });
  await page.goto(`/invoices/${creditInv.sourceId}/edit`);
  await page.getByText("Currency", { exact: true }).first().click();
  await expect(currency).toBeDisabled();
  await expect(currency).toHaveAccessibleDescription("An invoice with payments keeps its currency");
  await page.getByRole("button", { name: "Change Client" }).click();
  await page.getByPlaceholder("Search clients...").fill(europe);
  await page.getByRole("button", { name: europe }).click();
  await expect(currency).toHaveValue("USD");

  // Lowercase payment currency still locks the editor, and the reason stays readable in dark mode.
  const lowerInv = await createInvoice(page, client.sourceId, 100, { currencyCode: "USD" });
  await create(page, "payments", {
    invoiceSourceId: lowerInv.sourceId,
    amount: "40.00",
    currencyCode: "usd",
    type: "Check",
  });
  await page.addInitScript(() => localStorage.setItem("color-scheme", "dark"));
  await page.goto(`/invoices/${lowerInv.sourceId}/edit`);
  expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe("dark");
  await page.getByText("Currency", { exact: true }).first().click();
  await expect(currency).toBeDisabled();
  await expect(currency).toHaveAccessibleDescription("An invoice with payments keeps its currency");
  const colors = await page.locator("#ui-paper-currency-locked").evaluate((el) => ({
    fg: getComputedStyle(el).color,
    bg: getComputedStyle(el.parentElement!.parentElement!).backgroundColor,
  }));
  expect(contrastRatio(colors.fg, colors.bg)).toBeGreaterThanOrEqual(4.5);
  await page.getByRole("button", { name: "Change Client" }).click();
  await page.getByPlaceholder("Search clients...").fill(europe);
  await page.getByRole("button", { name: europe }).click();
  await expect(currency).toHaveValue("USD");
});

test("an online payment refunded in full keeps the invoice currency locked", async ({
  page,
  browser,
}) => {
  test.skip(!MOCK_STRIPE, NO_MOCK_STRIPE);
  await enableStripe(page);
  const client = await createClient(page);
  const invoice = await createInvoice(page, client.sourceId, 100, { currencyCode: "USD" });
  await payOnline(page, browser, invoice.sourceId, "$100.00");
  await expect
    .poll(async () => (await invoiceRow(page, invoice.sourceId)).paymentStatus)
    .toBe("paid");

  await page.goto(`/invoices/${invoice.sourceId}`);
  await page.getByRole("button", { name: "Refund", exact: true }).first().click();
  const dialog = page.getByRole("dialog", { name: "Refund Payment" });
  await dialog.getByRole("button", { name: "Refund", exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect
    .poll(async () => (await invoiceRow(page, invoice.sourceId)).outstanding)
    .toBe("100.00");

  await page.goto(`/invoices/${invoice.sourceId}/edit`);
  await page.getByText("Currency", { exact: true }).first().click();
  const currency = page.getByRole("combobox", { name: "Currency" });
  await expect(currency).toBeDisabled();
  await expect(currency).toHaveValue("USD");
  await expect(currency).toHaveAccessibleDescription("An invoice with payments keeps its currency");

  const refused = await api(
    page,
    "PUT",
    `/api/resources/invoices/${invoice.sourceId}`,
    { currencyCode: "EUR" },
    { expectStatus: 400 },
  );
  expect(refused.error).toContain("Online payments can't be deleted");
  expect(refused.error).not.toContain("Delete the payments first");
});
