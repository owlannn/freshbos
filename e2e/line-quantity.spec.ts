import { api, create, createClient, expect, test } from "./helpers";

// A minute at $150/h: 0.016667 h is $2.50, but 0.0167 h would be $2.51.
const LINES = [
  { name: "A minute", description: "Call", qty: 0.016667, unitCost: 150 },
  { name: "An hour and a half", qty: 1.5, unitCost: 100 },
];

for (const kind of ["invoice", "estimate"] as const) {
  test(`a time line's quantity shows four decimals on the ${kind}, and saving doesn't reprice it`, async ({
    page,
    browser,
  }) => {
    const client = await createClient(page);
    const doc = await create(page, `${kind}s`, {
      clientSourceId: client.sourceId,
      ...(kind === "invoice" ? { status: "sent" } : {}),
      lines: LINES,
    });
    const minute = [/^A minute/, "$150.00", "0.0167", "$2.50"];

    await page.goto(`/${kind}s/${doc.sourceId}`);
    const rows = page.locator(".ui-paper-lines-table tbody tr");
    await expect(rows.nth(0).getByRole("cell")).toHaveText(minute);
    await expect(rows.nth(1).getByRole("cell").nth(2)).toHaveText("1.5");

    const { url } = await api(page, "GET", `/api/${kind}s/${doc.sourceId}/share-link`);
    const context = await browser.newContext({ storageState: { cookies: [], origins: [] } });
    const clientPage = await context.newPage();
    await clientPage.goto(url);
    await expect(
      clientPage.locator(".ui-paper-lines-table tbody tr").nth(0).getByRole("cell"),
    ).toHaveText(minute);
    await context.close();

    // The editor rounds the quantity only while it isn't being edited: the real one is saved.
    await page.goto(`/${kind}s/${doc.sourceId}/edit`);
    const qty = page.getByRole("textbox", { name: "Qty" }).first();
    await expect(qty).toHaveValue("0.0167");
    await qty.focus();
    await expect(qty).toHaveValue("0.016667");
    await qty.blur();
    await expect(qty).toHaveValue("0.0167");
    await page.getByPlaceholder("Optional line item description...").first().fill("Phone call");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`/${kind}s/${doc.sourceId}$`));
    await expect(rows.nth(0)).toContainText("Phone call");
    await expect(rows.nth(0).getByRole("cell").nth(3)).toHaveText("$2.50");
    await page.goto(`/${kind}s/${doc.sourceId}/edit`);
    await qty.focus();
    await expect(qty).toHaveValue("0.016667");
  });
}

for (const kind of ["invoice", "estimate"] as const) {
  test(`a quantity of 0 on the ${kind} bills nothing, in the editor, once saved and for the client`, async ({
    page,
    browser,
  }) => {
    const client = await createClient(page);
    const doc = await create(page, `${kind}s`, {
      clientSourceId: client.sourceId,
      ...(kind === "invoice" ? { status: "sent" } : {}),
      lines: [
        { name: "Design", qty: 1, unitCost: 100 },
        { name: "Optional extra", qty: 1, unitCost: 50 },
      ],
    });
    const saved = async () =>
      (await api(page, "GET", `/api/resources/${kind}s/${doc.sourceId}`)).data.amount;
    const save = async () => {
      await page.getByRole("button", { name: "Save", exact: true }).click();
      await expect(page).toHaveURL(new RegExp(`/${kind}s/${doc.sourceId}$`));
    };

    await page.goto(`/${kind}s/${doc.sourceId}/edit`);
    await page.getByRole("textbox", { name: "Qty" }).nth(1).fill("0");
    await save();
    expect(await saved()).toBe("100.00");
    const extra = [/^Optional extra/, "$50.00", "0", "$0.00"];
    const rows = page.locator(".ui-paper-lines-table tbody tr");
    await expect(rows.nth(1).getByRole("cell")).toHaveText(extra);

    const { url } = await api(page, "GET", `/api/${kind}s/${doc.sourceId}/share-link`);
    const context = await browser.newContext({ storageState: { cookies: [], origins: [] } });
    const clientPage = await context.newPage();
    await clientPage.goto(url);
    await expect(
      clientPage.locator(".ui-paper-lines-table tbody tr").nth(1).getByRole("cell"),
    ).toHaveText(extra);
    await context.close();

    // Another edit leaves the 0 alone.
    await page.goto(`/${kind}s/${doc.sourceId}/edit`);
    await expect(page.getByRole("textbox", { name: "Qty" }).nth(1)).toHaveValue("0");
    await page.getByPlaceholder("Optional line item description...").first().fill("Logo");
    await save();
    await expect(rows.nth(0)).toContainText("Logo");
    expect(await saved()).toBe("100.00");
  });
}
