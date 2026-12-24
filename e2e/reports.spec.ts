import { asOfPreset, rangePreset } from "../src/shared/report-presets";
import { api, create, createClient, createInvoice, expect, test, today, uniq } from "./helpers";

// #971: the Project filter narrows Profitability Summary, and a project's figures open its Details,
// broken down by service and expense category.
test("Profitability Summary filters to a project and opens its Details", async ({ page }) => {
  const client = await createClient(page);
  const mine = await create(page, "projects", {
    title: uniq("Website"),
    clientSourceId: client.sourceId,
  });
  const other = await create(page, "projects", {
    title: uniq("Brochure"),
    clientSourceId: client.sourceId,
  });
  await create(page, "expenses", {
    vendor: uniq("Example Shop"),
    amount: 12,
    date: today(),
    projectSourceId: mine.sourceId,
  });
  await create(page, "expenses", {
    vendor: uniq("Other Shop"),
    amount: 7,
    date: today(),
    projectSourceId: other.sourceId,
  });

  await page.goto("/reports/profitability-summary");
  const main = page.getByRole("main");
  await expect(main).toContainText(other.title);
  await page.getByRole("button", { name: "Report Settings" }).click();
  const drawer = page.getByRole("dialog", { name: "Report Settings" });
  await expect(drawer.getByLabel("As of")).toBeVisible();
  await drawer.getByLabel("Project", { exact: true }).selectOption({ label: mine.title });
  await drawer.getByRole("button", { name: "Apply" }).click();
  await expect(page).toHaveURL(new RegExp(`project=(%22)?${mine.sourceId}\\b`));
  await expect(main).toContainText(mine.title);
  await expect(main).not.toContainText(other.title);

  // The project's Expenses figure opens its Profitability Details.
  await main.getByRole("row").filter({ hasText: mine.title }).getByRole("cell").nth(4).click();
  await expect(page).toHaveURL(
    new RegExp(`/reports/profitability-details\\?project=(%22)?${mine.sourceId}\\b`),
  );
  await expect(main).toContainText("Expense Categories");
  await expect(main).toContainText(mine.title);
  await expect(main).not.toContainText(other.title);
});

test("a report cell looks like a link only when it opens something", async ({ page }) => {
  const client = await createClient(page);
  await createInvoice(page, client.sourceId, 100, { createDate: today(), dueDate: today() });

  await page.goto(`/reports/accounts-aging?asOf=${today()}`);
  const row = page.getByRole("main").getByRole("row").filter({ hasText: client.organization });
  // Current (not due yet) has no invoice-list filter of its own, so it opens nothing (#967).
  const current = row.getByRole("cell").nth(1);
  await expect(current).toContainText("100");
  await expect(current).toHaveCSS("cursor", "default");
  const total = row.getByRole("cell").last();
  await expect(total).toHaveCSS("cursor", "pointer");
});

// #967: Group By Outstanding ages by issue date, and a client's amounts open its invoices.
test("Accounts Aging groups by Outstanding, and its amounts open the client's invoices", async ({
  page,
}) => {
  const client = await createClient(page);
  await createInvoice(page, client.sourceId, 100, { createDate: today(), dueDate: today() });

  await page.goto("/reports/accounts-aging");
  await page.getByRole("button", { name: "Report Settings" }).click();
  const drawer = page.getByRole("dialog", { name: "Report Settings" });
  await drawer.getByLabel("Group By").selectOption({ label: "Outstanding" });
  await drawer.getByRole("button", { name: "Apply" }).click();
  await expect(page).toHaveURL(/groupBy=outstanding/);
  const main = page.getByRole("main");
  await expect(main.getByRole("columnheader", { name: "0–30" })).toBeVisible();
  await expect(main.getByRole("columnheader", { name: "Current" })).toHaveCount(0);

  const row = main.getByRole("row").filter({ hasText: client.organization });
  await row.getByRole("cell").nth(1).click();
  // The router writes a number-like id quoted (client=%223%22).
  await expect(page).toHaveURL(new RegExp(`/invoices\\?.*client=(%22)?${client.sourceId}(%22)?&`));
  await expect(page).toHaveURL(/bucket=outstanding/);
  await expect(page.getByRole("main")).toContainText(client.organization);
});

// #966: Invoice Details' Clients and Invoice Status filters, and its Detail view.
test("Invoice Details filters by client and status, and shows line items in Details", async ({
  page,
}) => {
  const client = await createClient(page);
  const other = await createClient(page);
  const item = uniq("Logo Design");
  const draft = await createInvoice(page, client.sourceId, 120, {
    status: "draft",
    createDate: today(),
    lines: [{ name: item, qty: 1, unitCost: 120 }],
  });
  await createInvoice(page, other.sourceId, 70, { createDate: today() });

  await page.goto("/reports/invoice-details?preset=thisMonth");
  const main = page.getByRole("main");
  await expect(main).toContainText(other.organization);
  // Drafts stay out until Draft is chosen.
  await expect(main).not.toContainText(client.organization);

  await page.getByRole("button", { name: "Report Settings" }).click();
  const drawer = page.getByRole("dialog", { name: "Report Settings" });
  await drawer.getByRole("combobox", { name: "Choose clients" }).click();
  await drawer.getByRole("combobox", { name: /Search/ }).fill(client.organization);
  await page.getByRole("option", { name: new RegExp(client.organization) }).click();
  await drawer.getByLabel("Invoice Status").selectOption({ label: "Draft" });
  await drawer.getByLabel("View").selectOption({ label: "Details" });
  await drawer.getByRole("button", { name: "Apply" }).click();
  await expect(page).toHaveURL(/invoiceStatus=draft/);
  await expect(page).toHaveURL(/view=details/);
  await expect(main).toContainText(client.organization);
  await expect(main).not.toContainText(other.organization);
  await expect(main.getByRole("columnheader", { name: "Line Total" })).toBeVisible();
  await expect(main.getByRole("row").filter({ hasText: item })).toBeVisible();
  // The invoice number opens the invoice (#1001 review).
  await main.getByRole("link", { name: `#${draft.invoiceNumber}` }).click();
  await expect(page).toHaveURL(new RegExp(`/invoices/${draft.sourceId}`));
});

// #965: the Expense Report's Group By, Limit To and Detail view.
test("Expense Report groups by merchant, limits to internal expenses, and lists them in Details", async ({
  page,
}) => {
  const client = await createClient(page);
  const shop = uniq("Example Shop");
  const billed = uniq("Example Billed Vendor");
  const note = uniq("Desk lamp");
  const internal = await create(page, "expenses", {
    vendor: shop,
    amount: 12,
    date: today(),
    notes: note,
  });
  await create(page, "expenses", {
    vendor: billed,
    amount: 30,
    date: today(),
    clientSourceId: client.sourceId,
  });

  await page.goto("/reports/expense-report?preset=thisMonth");
  await page.getByRole("button", { name: "Report Settings" }).click();
  const drawer = page.getByRole("dialog", { name: "Report Settings" });
  await drawer.getByLabel("Group By").selectOption({ label: "Merchant" });
  await drawer.getByLabel("Limit To").selectOption({ label: "Internal (no client)" });
  await drawer.getByRole("button", { name: "Apply" }).click();
  await expect(page).toHaveURL(/groupBy=merchant/);
  await expect(page).toHaveURL(/limitTo=internal/);
  const main = page.getByRole("main");
  await expect(main.getByRole("columnheader", { name: "Merchant" })).toBeVisible();
  await expect(main).toContainText(shop);
  await expect(main).not.toContainText(billed);

  await page.getByRole("button", { name: "Report Settings" }).click();
  await drawer.getByLabel("View").selectOption({ label: "Details" });
  await drawer.getByRole("button", { name: "Apply" }).click();
  await expect(main.getByRole("columnheader", { name: "Tax 1" })).toBeVisible();
  // An expense's amount opens it.
  await main.getByRole("row").filter({ hasText: note }).getByRole("cell").last().click();
  await expect(page).toHaveURL(new RegExp(`/expenses/${internal.sourceId}`));
});

// #962: FreshBooks' date presets, kept by name in the URL, on range and As Of reports.
test("report date presets: Last Month and End of Last Month", async ({ page }) => {
  const lastMonth = rangePreset("lastMonth", today())!;
  await page.goto("/reports/invoice-details");
  await page.getByRole("button", { name: "Report Settings" }).click();
  const drawer = page.getByRole("dialog", { name: "Report Settings" });
  await expect(drawer.getByLabel("Currency")).toBeVisible();
  await drawer.getByLabel("Date Range").selectOption({ label: "Last Month" });
  const ran = page.waitForRequest((r) =>
    r.url().includes(`/api/reports/invoice-details?start=${lastMonth.start}&end=${lastMonth.end}`),
  );
  await drawer.getByRole("button", { name: "Apply" }).click();
  await ran;
  await expect(page).toHaveURL(/preset=lastMonth/);
  // A reload keeps it (a saved link stays "last month").
  const again = page.waitForRequest((r) => r.url().includes(`start=${lastMonth.start}`));
  await page.reload();
  await again;

  const endOfLastMonth = asOfPreset("endOfLastMonth", today())!;
  await page.goto("/reports/accounts-aging");
  await page.getByRole("button", { name: "Report Settings" }).click();
  await drawer.getByLabel("As of").selectOption({ label: "End of Last Month" });
  const aged = page.waitForRequest((r) =>
    r.url().includes(`/api/reports/accounts-aging?asOf=${endOfLastMonth}`),
  );
  await drawer.getByRole("button", { name: "Apply" }).click();
  await aged;
  await expect(page).toHaveURL(/preset=endOfLastMonth/);

  // The Audit Log ignores the currency, so it doesn't offer one.
  await page.goto("/reports/audit-log");
  await page.getByRole("button", { name: "Report Settings" }).click();
  await expect(drawer.getByLabel("Date Range")).toBeVisible();
  await expect(drawer.getByLabel("Currency")).toHaveCount(0);
});

// #962: headers sort the rows (totals stay last); #963: the Summary figures show above the table.
test("report headers sort the rows, and the summary shows", async ({ page }) => {
  const names = ["Small", "Large", "Medium"].map((n) => uniq(`Sort ${n}`));
  const amounts = [7, 300, 50];
  for (const [i, name] of names.entries()) {
    const client = await createClient(page, name);
    await createInvoice(page, client.sourceId, amounts[i], {
      createDate: today(),
      dueDate: today(),
    });
  }
  await page.goto("/reports/accounts-aging");
  await expect(page.getByRole("region", { name: "Summary" })).toBeVisible();

  await page.goto("/reports/revenue-by-client");
  const main = page.getByRole("main");
  for (const name of names) await expect(main).toContainText(name);
  const order = async () => {
    const text = (await main.getByRole("row").allInnerTexts()).join("\n");
    return names.map((n) => text.indexOf(n));
  };
  const header = main.getByRole("columnheader", { name: "Total" });
  await header.getByRole("button").click();
  await expect(page).toHaveURL(/sort=amount&order=asc/);
  await expect(header).toHaveAttribute("aria-sort", "ascending");
  // Smallest first: Small, Medium, Large.
  await expect
    .poll(async () => {
      const [small, large, medium] = await order();
      return small < medium && medium < large;
    })
    .toBe(true);
  await header.getByRole("button").click();
  await expect(header).toHaveAttribute("aria-sort", "descending");
  await expect
    .poll(async () => {
      const [small, large, medium] = await order();
      return large < medium && medium < small;
    })
    .toBe(true);
  // The total row stays at the bottom.
  await expect(main.getByRole("row").last()).toContainText("Total");
});

// #962: More Actions → Send… emails the report as a PDF or CSV.
test("send a report by email as a CSV", async ({ page }) => {
  const to = `report-${Math.random().toString(36).slice(2, 10)}@example.com`;
  await page.goto("/reports/invoice-details?preset=thisMonth");
  await page.getByRole("button", { name: "More Actions" }).click();
  await page.getByRole("button", { name: "Send…" }).click();
  const dialog = page.getByRole("dialog", { name: "Send Invoice Details" });
  await dialog.getByLabel("To", { exact: true }).fill(to);
  await dialog.getByLabel("CSV (Excel)").check();
  await dialog.getByRole("button", { name: "Send Report" }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByText(`Invoice Details sent to ${to}`)).toBeVisible();

  const { data: emails } = await api(
    page,
    "GET",
    "/api/emails?entityType=report&entitySourceId=invoice-details",
  );
  const sent = emails.find((e: { toEmail: string }) => e.toEmail === to);
  expect(sent).toMatchObject({ status: "sent" });
  const thisMonth = rangePreset("thisMonth", today())!;
  expect(sent.rawJson.file_attachments[0].filename).toMatch(
    new RegExp(`Invoice Details for ${thisMonth.start} to ${thisMonth.end}\\.csv$`),
  );
});

// #972: Recurring Revenue Details looks ahead from today, for the clients chosen.
test("Recurring Revenue Details: This Year (From Today) for one client", async ({ page }) => {
  const mine = await createClient(page, uniq("Recurring Client"));
  const other = await createClient(page, uniq("Other Recurring Client"));
  for (const c of [mine, other])
    await create(page, "recurringProfiles", {
      clientSourceId: c.sourceId,
      frequency: "m",
      currencyCode: "USD",
      nextDate: today(1),
      lines: [{ name: "Hosting", qty: 1, unitCost: 100 }],
    });
  const range = rangePreset("thisYearFromToday", today())!;

  await page.goto("/reports/recurring-revenue-details");
  await page.getByRole("button", { name: "Report Settings" }).click();
  const drawer = page.getByRole("dialog", { name: "Report Settings" });
  await drawer.getByLabel("Date Range").selectOption({ label: "This Year (From Today)" });
  await drawer.getByRole("combobox", { name: "Choose clients" }).click();
  await drawer.getByRole("combobox", { name: /search/i }).fill(mine.organization);
  await drawer.getByRole("option", { name: new RegExp(mine.organization) }).click();
  await expect(drawer.getByRole("list", { name: "Chosen clients" })).toContainText(
    mine.organization,
  );
  const ran = page.waitForRequest(
    (r) =>
      r.url().includes(`/api/reports/recurring-revenue-details?start=${range.start}`) &&
      r.url().includes(`clients=${mine.sourceId}`),
  );
  await drawer.getByRole("button", { name: "Apply" }).click();
  await ran;
  await expect(page).toHaveURL(/preset=thisYearFromToday/);
  const main = page.getByRole("main");
  await expect(main).toContainText(mine.organization);
  await expect(main).not.toContainText(other.organization);
  // The template's row opens the template.
  await main
    .getByRole("row")
    .filter({ hasText: mine.organization })
    .getByText("100.00")
    .first()
    .click();
  await expect(page).toHaveURL(/\/recurring-templates\/.+\/edit/);
});

// #964: Revenue by Client's Clients filter, Break Down Totals and quick filters.
test("Revenue by Client: Clients filter, Break Down Totals and quick filters", async ({ page }) => {
  const [mine, other] = [uniq("Chosen Co"), uniq("Other Co")];
  const chosen = await createClient(page, mine);
  const skipped = await createClient(page, other);
  for (const [client, amount] of [
    [chosen, 120],
    [skipped, 80],
  ] as const)
    await createInvoice(page, client.sourceId, amount, { createDate: today(), dueDate: today() });

  await page.goto(`/reports/revenue-by-client?preset=thisYear&clients=${chosen.sourceId}`);
  const main = page.getByRole("main");
  await expect(main).toContainText(mine);
  await expect(main).not.toContainText(other);

  // The drawer shows the chosen client, and Break Down Totals → By Year gives one year column.
  await page.getByRole("button", { name: "Report Settings" }).click();
  const drawer = page.getByRole("dialog", { name: "Report Settings" });
  await expect(drawer.getByRole("button", { name: `Remove ${mine}` })).toBeVisible();
  await drawer.getByLabel("Break Down Totals").selectOption({ label: "By Year" });
  await drawer.getByRole("button", { name: "Apply" }).click();
  await expect(page).toHaveURL(/groupBy=year/);
  // The router quotes an id that looks like a number (clients=%2264%22); both read back the same.
  await expect(page).toHaveURL(new RegExp(`clients=(%22)?${chosen.sourceId}\\b`));
  const year = today().slice(0, 4);
  await expect(main.getByRole("columnheader", { name: year, exact: true })).toBeVisible();

  // A quick filter compares with last year, keeping the client.
  await page
    .getByRole("group", { name: "Quick filters" })
    .getByRole("button", { name: "This Year vs Last Year" })
    .click();
  await expect(page).toHaveURL(/compare=previous-year/);
  await expect(main.getByRole("columnheader", { name: "% Change" })).toBeVisible();
  await expect(main).toContainText(mine);
  await expect(main).not.toContainText(other);
});

// #970: Tax Payments' Tax filter and Due Date column.
test("Tax Payments filters to one tax and shows each payment's due date", async ({ page }) => {
  const [first, second] = [uniq("Sales Tax A"), uniq("Sales Tax B")];
  for (const name of [first, second]) await create(page, "taxes", { name, amount: "5" });
  await api(page, "POST", "/api/tax-payments", {
    taxName: first,
    date: today(),
    amount: "12.34",
    dueDate: today(10),
  });
  await api(page, "POST", "/api/tax-payments", { taxName: second, date: today(), amount: "5" });

  await page.goto("/reports/tax-payments?preset=thisYear");
  const main = page.getByRole("main");
  await expect(main).toContainText(first);
  await expect(main).toContainText(second);
  await expect(main.getByRole("columnheader", { name: "Due Date" })).toBeVisible();

  await page.getByRole("button", { name: "Report Settings" }).click();
  const drawer = page.getByRole("dialog", { name: "Report Settings" });
  await drawer.getByLabel("Tax", { exact: true }).selectOption({ label: first });
  await drawer.getByRole("button", { name: "Apply" }).click();
  await expect(page).toHaveURL(/tax=/);
  await expect(main.getByRole("row").filter({ hasText: "12.34" }).first()).toBeVisible();
  await expect(main).not.toContainText(second);
});

// #973: Retainer Summary shows one client's retainer period: hours used against the hours in the
// retainer, and the period's time grouped (FreshBooks' Client, Period and Group By filters).
test("Retainer Summary: a client's period, its hours used and its time by project", async ({
  page,
}) => {
  const client = await createClient(page);
  const retainer = await create(page, "retainers", {
    clientSourceId: client.sourceId,
    title: uniq("Support"),
    startDate: today(),
    frequency: "Monthly",
    monthlyHours: 5,
    excessRate: 120,
    amount: 1000,
  });
  // A project's time draws the retainer down when the project is set to.
  const project = await create(page, "projects", {
    title: uniq("Website"),
    clientSourceId: client.sourceId,
    retainerId: retainer.sourceId,
  });
  const note = uniq("Homepage fixes");
  await create(page, "timeEntries", {
    clientSourceId: client.sourceId,
    projectSourceId: project.sourceId,
    duration: 2 * 3600,
    isLogged: true,
    startedAt: `${today()}T12:00:00`,
    note,
  });

  // The list links each retainer, from its name too, to its usage.
  await page.goto("/reports/retainer-summary");
  await page.getByRole("main").getByRole("link", { name: retainer.title }).click();
  await expect(page).toHaveURL(/\/retainers\?usage=/);
  await expect(page.getByRole("dialog")).toBeVisible();

  await page.goto("/reports/retainer-summary");
  await page.getByRole("button", { name: "Report Settings" }).click();
  const drawer = page.getByRole("dialog", { name: "Report Settings" });
  await drawer.getByLabel("Client", { exact: true }).selectOption({ label: client.organization });
  await drawer.getByLabel("Group By").selectOption({ label: "Project" });
  await drawer.getByRole("button", { name: "Apply" }).click();
  // The router writes a numeric id JSON-quoted (client=%221%22).
  await expect(page).toHaveURL(new RegExp(`client=(%22)?${client.sourceId}(%22)?(&|$)`));
  await expect(page).toHaveURL(/groupBy=project/);

  const main = page.getByRole("main");
  await expect(main.getByRole("row").filter({ hasText: "Hours in Retainer" })).toContainText(
    "5.00h",
  );
  await expect(main.getByRole("row").filter({ hasText: "Hours Remaining" })).toContainText("3.00h");
  await expect(main.getByRole("row").filter({ hasText: note })).toContainText("2.00h");
  await expect(main.getByRole("row").filter({ hasText: `Total ${project.title}` })).toContainText(
    "2.00h",
  );

  // The period picker lists the client's periods; the current one is chosen.
  await page.getByRole("button", { name: "Report Settings" }).click();
  await expect(drawer.getByLabel("Period")).toContainText("(current)");
});

// #969, #996: Payments Collected's Clients and multi-select Payment Method filters, and its client links.
test("Payments Collected filters by client and payment method", async ({ page }) => {
  const method = uniq("Barter");
  const secondMethod = uniq("Wire");
  const acme = await createClient(page, uniq("Paying Client"));
  const other = await createClient(page, uniq("Other Client"));
  for (const [client, amount, type] of [
    [acme, 40, method],
    [acme, 60, "Check"],
    [other, 25, method],
    [other, 35, secondMethod],
  ] as const) {
    const invoice = await createInvoice(page, client.sourceId, amount, {
      createDate: today(),
      dueDate: today(),
    });
    await create(page, "payments", {
      invoiceSourceId: invoice.sourceId,
      amount,
      date: today(),
      type,
    });
  }

  await page.goto("/reports/payments-collected?preset=thisYear");
  await expect(page.getByRole("main")).toContainText(acme.organization);
  await page.getByRole("button", { name: "Report Settings" }).click();
  const drawer = page.getByRole("dialog", { name: "Report Settings" });
  await expect(drawer.getByLabel("Payment For")).toBeVisible();
  // Add two payment methods as chips, remove one, then re-add both (#996).
  const methodSelect = drawer.getByLabel("Payment Method", { exact: true });
  await methodSelect.selectOption({ label: method });
  await methodSelect.selectOption({ label: secondMethod });
  const chips = drawer.getByRole("list", { name: "Chosen payment method" });
  await expect(chips).toContainText(method);
  await expect(chips).toContainText(secondMethod);
  await chips.getByRole("button", { name: `Remove ${secondMethod}` }).click();
  await expect(chips).not.toContainText(secondMethod);
  await methodSelect.selectOption({ label: secondMethod });
  await drawer.getByLabel("Currency").selectOption({ label: "All Currencies" });
  await drawer.getByRole("button", { name: "Apply" }).click();
  await expect(page).toHaveURL(/paymentMethod=/);
  await expect(page).toHaveURL(/allCurrencies=1/);
  const main = page.getByRole("main");
  await expect(main).toContainText(other.organization);
  await expect(main.getByRole("row").filter({ hasText: secondMethod })).toHaveCount(1);
  // Check (not chosen) is excluded for acme.
  await expect(main.getByRole("row").filter({ hasText: acme.organization })).toHaveCount(1);

  await page.goto(
    `/reports/payments-collected?preset=thisYear&clients=${acme.sourceId}&paymentMethod=${encodeURIComponent(method)}`,
  );
  const row = main.getByRole("row").filter({ hasText: acme.organization });
  await expect(row).toHaveCount(1);
  await expect(row).toContainText("40");
  await expect(main).not.toContainText(other.organization);
  await row.getByRole("link", { name: acme.organization }).click();
  await expect(page).toHaveURL(new RegExp(`/clients/${acme.sourceId}`));
});

// #1002: multi-select Items (including names with commas) on Item Sales and Invoice Status on Invoice Details.
test("Item Sales and Invoice Details support multi-select Items and Invoice Status", async ({
  page,
}) => {
  const client = await createClient(page, uniq("Multi Client"));
  const commaItem = `${uniq("Design")}, Print`;
  const secondItem = uniq("Hosting");
  const skippedItem = uniq("Consulting");
  const paid = await createInvoice(page, client.sourceId, 150, {
    createDate: today(),
    dueDate: today(),
    lines: [
      { name: commaItem, qty: 1, unitCost: 100 },
      { name: secondItem, qty: 1, unitCost: 50 },
    ],
  });
  await create(page, "payments", {
    invoiceSourceId: paid.sourceId,
    amount: 150,
    date: today(),
    type: "Bank Transfer",
  });
  const overdue = await createInvoice(page, client.sourceId, 90, {
    createDate: "2025-01-01",
    dueDate: "2025-01-02",
    lines: [{ name: skippedItem, qty: 1, unitCost: 90 }],
  });
  const draft = await createInvoice(page, client.sourceId, 40, {
    status: "draft",
    createDate: today(),
    lines: [{ name: skippedItem, qty: 1, unitCost: 40 }],
  });

  // Item Sales: pick two items (one with a comma in its name), verify chips and filtered rows.
  await page.goto(`/reports/item-sales?start=2025-01-01&end=${today()}&clients=${client.sourceId}`);
  const main = page.getByRole("main");
  await expect(main).toContainText(skippedItem);
  await page.getByRole("button", { name: "Report Settings" }).click();
  const drawer = page.getByRole("dialog", { name: "Report Settings" });
  const itemSelect = drawer.getByLabel("Items", { exact: true });
  await itemSelect.selectOption({ label: commaItem });
  await itemSelect.selectOption({ label: secondItem });
  const itemChips = drawer.getByRole("list", { name: "Chosen items" });
  await expect(itemChips).toContainText(commaItem);
  await expect(itemChips).toContainText(secondItem);
  await drawer.getByRole("button", { name: "Apply" }).click();
  await expect(page).toHaveURL(/items=/);
  await expect(main).toContainText(commaItem);
  await expect(main).toContainText(secondItem);
  await expect(main).not.toContainText(skippedItem);

  // Invoice Details: pick Paid and Overdue, verify chips, remove one and re-add, verify filtered invoices.
  await page.goto(
    `/reports/invoice-details?start=2025-01-01&end=${today()}&clients=${client.sourceId}`,
  );
  await page.getByRole("button", { name: "Report Settings" }).click();
  const statusSelect = drawer.getByLabel("Invoice Status", { exact: true });
  await statusSelect.selectOption({ label: "Paid" });
  await statusSelect.selectOption({ label: "Overdue" });
  const statusChips = drawer.getByRole("list", { name: "Chosen invoice status" });
  await expect(statusChips).toContainText("Paid");
  await expect(statusChips).toContainText("Overdue");
  await statusChips.getByRole("button", { name: "Remove Overdue" }).click();
  await expect(statusChips).not.toContainText("Overdue");
  await statusSelect.selectOption({ label: "Overdue" });
  await drawer.getByRole("button", { name: "Apply" }).click();
  await expect(page).toHaveURL(/invoiceStatus=paid(%2C|,)overdue/);
  await expect(main).toContainText(`#${paid.invoiceNumber}`);
  await expect(main).toContainText(`#${overdue.invoiceNumber}`);
  await expect(main).not.toContainText(`#${draft.invoiceNumber}`);
});

// #974: Team Utilization's Team Member filter, Utilization Rate and client/project breakdown.
test("Team Utilization: one team member, their Utilization Rate and time by client", async ({
  page,
}) => {
  const session = await api(page, "GET", "/api/auth/session");
  const client = await createClient(page);
  const project = await create(page, "projects", {
    title: uniq("Website"),
    clientSourceId: client.sourceId,
  });
  await create(page, "timeEntries", {
    isLogged: true,
    duration: 2 * 3600,
    billable: true,
    startedAt: `${today()}T12:00:00`,
    identitySourceId: session.user.sourceId,
    projectSourceId: project.sourceId,
    clientSourceId: client.sourceId,
  });

  await page.goto("/reports/team-utilization?preset=thisMonth");
  const main = page.getByRole("main");
  await expect(main.getByRole("columnheader", { name: "Utilization Rate" })).toBeVisible();
  await page.getByRole("button", { name: "Report Settings" }).click();
  const drawer = page.getByRole("dialog", { name: "Report Settings" });
  await expect(drawer.getByLabel("Currency")).toHaveCount(0);
  const member = drawer.getByLabel("Team Member");
  await member.selectOption(session.user.sourceId);
  const me = String(session.user.fullName || session.user.email);
  const ran = page.waitForRequest(
    (r) => r.url().includes(`/api/reports/team-utilization?`) && r.url().includes("teamMember="),
  );
  await drawer.getByRole("button", { name: "Apply" }).click();
  await ran;
  await expect(page).toHaveURL(/teamMember=/);
  await expect(main).toContainText(`${me}: by Client and Project`);
  await main.getByRole("row").filter({ hasText: project.title }).getByRole("cell").nth(1).click();
  await expect(page).toHaveURL(new RegExp(`/projects/${project.sourceId}`));
});

// #975: Time Entry Details' Group By, Limit To and Customize Report, and its client links.
test("Time Entry Details: group by client, limit to unbilled hours, add the cost columns", async ({
  page,
}) => {
  const client = await createClient(page);
  const note = uniq("Billable design");
  const other = uniq("Non-billable admin");
  await create(page, "timeEntries", {
    isLogged: true,
    duration: 2 * 3600,
    billable: true,
    note,
    startedAt: `${today()}T12:00:00`,
    clientSourceId: client.sourceId,
  });
  await create(page, "timeEntries", {
    isLogged: true,
    duration: 3600,
    billable: false,
    note: other,
    startedAt: `${today()}T12:00:00`,
    clientSourceId: client.sourceId,
  });

  await page.goto(`/reports/time-entry-details?preset=thisMonth&clients=${client.sourceId}`);
  const main = page.getByRole("main");
  await expect(main).toContainText(note);
  await expect(main).toContainText(other);
  await page.getByRole("button", { name: "Report Settings" }).click();
  const drawer = page.getByRole("dialog", { name: "Report Settings" });
  await drawer.getByLabel("Group By").selectOption({ label: "Client" });
  await drawer.getByLabel("Hours / Statuses").selectOption({ label: "Unbilled" });
  await drawer.getByLabel("Total Cost").check();
  await drawer.getByRole("button", { name: "Apply" }).click();
  await expect(page).toHaveURL(/groupBy=client/);
  await expect(page).toHaveURL(/timeStatus=unbilled/);
  await expect(page).toHaveURL(/columns=cost/);
  await expect(main).toContainText(note);
  await expect(main).not.toContainText(other);
  await expect(main).toContainText(`Total for ${client.organization}`);
  await expect(main.getByRole("columnheader", { name: "Total Cost" })).toBeVisible();
  await expect(main).toContainText("Unbilled");

  // The client cell opens the client.
  await main
    .getByRole("row")
    .filter({ hasText: note })
    .getByRole("link", { name: client.organization })
    .click();
  await expect(page).toHaveURL(new RegExp(`/clients/${client.sourceId}`));
});

// #976: the Audit Log's Change Type, Entry Type and Entry Number filters, and its record links.
test("Audit Log: filter to one invoice's creation by type and number, then open it", async ({
  page,
}) => {
  const client = await createClient(page);
  const invoice = await createInvoice(page, client.sourceId, 25, {
    createDate: today(),
    dueDate: today(),
  });

  await page.goto("/reports/audit-log?preset=thisMonth");
  await page.getByRole("button", { name: "Report Settings" }).click();
  const drawer = page.getByRole("dialog", { name: "Report Settings" });
  await expect(drawer.getByLabel("User")).toContainText("Your Changes");
  await drawer.getByLabel("Change Type").selectOption({ label: "Create" });
  await drawer.getByLabel("Entry Type").selectOption({ label: "Invoice" });
  await drawer.getByLabel("Entry Number").fill(invoice.invoiceNumber);
  await drawer.getByRole("button", { name: "Apply" }).click();
  await expect(page).toHaveURL(/changeType=create/);
  await expect(page).toHaveURL(/entryType=invoice/);
  await expect(page).toHaveURL(/entryNumber=/);

  const main = page.getByRole("main");
  const rows = main.getByRole("row").filter({ hasText: invoice.invoiceNumber });
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText("Create");
  await rows.first().getByRole("link", { name: invoice.invoiceNumber }).click();
  await expect(page).toHaveURL(new RegExp(`/invoices/${invoice.sourceId}`));
});

// #1078: Collapse and Expand work both ways on wide reports, and reset when switching reports.
test("wide reports collapse and expand, and reset width on navigation", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/reports/revenue-by-client");

  const sheet = page.locator(".report-print-area");
  await expect(sheet).toHaveAttribute("data-expanded", "true");
  const collapseBtn = page.getByRole("button", { name: "Collapse", exact: true });
  await expect(collapseBtn).toBeVisible();

  await collapseBtn.click();
  await expect(sheet).toHaveAttribute("data-expanded", "false");
  await expect(sheet).toHaveCSS("max-width", "880px");
  const expandBtn = page.getByRole("button", { name: "Expand", exact: true });
  await expect(expandBtn).toBeVisible();

  await expandBtn.click();
  await expect(sheet).toHaveAttribute("data-expanded", "true");
  await expect(page.getByRole("button", { name: "Collapse", exact: true })).toBeVisible();

  // Collapse again, then navigate to another wide report via Reports hub: it opens expanded.
  await page.getByRole("button", { name: "Collapse", exact: true }).click();
  await expect(sheet).toHaveAttribute("data-expanded", "false");
  await page.getByRole("button", { name: "Reports", exact: true }).click();
  await page.getByRole("button", { name: "Recurring Revenue Annual", exact: true }).click();
  await expect(page).toHaveURL(/\/reports\/recurring-revenue/);
  await expect(page.locator(".report-print-area")).toHaveAttribute("data-expanded", "true");
});

// #1083: deleting an expense invalidates an already-opened Expense Report without a reload.
test("Expense Report refreshes after deleting an expense without reloading", async ({ page }) => {
  const shop = uniq("Stale Cache Shop");
  await create(page, "expenses", {
    vendor: shop,
    amount: 12.34,
    date: today(),
  });

  await page.goto("/reports/expense-report?preset=thisMonth&groupBy=merchant");
  const main = page.getByRole("main");
  await expect(main).toContainText(shop);

  // Navigate to Expenses via the sidebar (SPA navigation, no full reload) and delete the expense.
  await page.getByRole("link", { name: "Expenses", exact: true }).click();
  await expect(page).toHaveURL(/\/expenses/);
  const row = page.getByRole("row").filter({ hasText: shop });
  await expect(row).toBeVisible();
  await row.hover();
  await row.getByRole("button", { name: "More Actions" }).click();
  await page.getByRole("menuitem", { name: "Delete" }).click();
  await expect(row).toHaveCount(0);

  // Return to the previously opened Expense Report via history back (within 30s staleTime).
  await page.goBack();
  await expect(page).toHaveURL(/\/reports\/expense-report/);
  await expect(main).not.toContainText(shop);
});

// #1085: Journal Entry defaults to manual entries only, with an opt-in setting for automatic postings.
test("Journal Entry shows manual entries only by default and can opt in to automatic postings", async ({
  page,
}) => {
  const client = await createClient(page, uniq("JE Client"));
  const inv = await createInvoice(page, client.sourceId, 111, {
    createDate: today(),
    dueDate: today(),
  });

  await page.goto("/reports/journal-entry?preset=thisMonth");
  const main = page.getByRole("main");
  await expect(main).toContainText("Manual Journal Entries & Adjustments");
  await expect(main).not.toContainText(inv.invoiceNumber);

  await page.getByRole("button", { name: "Report Settings" }).click();
  const drawer = page.getByRole("dialog", { name: "Report Settings" });
  await drawer.getByLabel("Include automatic ledger postings").check();
  await drawer.getByRole("button", { name: "Apply" }).click();
  await expect(page).toHaveURL(/includeAutomatic=(%22)?1(%22)?/);
  await expect(main).toContainText("All Ledger Postings");
  await expect(main).toContainText(inv.invoiceNumber);
});

// The report cards fill the page: three across on a desktop, one on a phone. Favorite Reports is
// there only once a report is starred.
test("the Reports page fills its width and shows favorites once there are any", async ({
  page,
}) => {
  const columns = () =>
    page
      .locator(".report-list-grid")
      .first()
      .evaluate((grid) => getComputedStyle(grid).gridTemplateColumns.split(" ").length);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/reports");
  await expect(page.getByRole("button", { name: "Invoice Details", exact: true })).toBeVisible();
  expect(await columns()).toBe(3);

  const favorites = page.getByRole("heading", { name: "Favorite Reports" });
  await expect(favorites).toBeHidden();
  await page.getByRole("button", { name: "Favorite Cash Flow", exact: true }).click();
  await expect(favorites).toBeVisible();
  await page.getByRole("button", { name: "Unfavorite Cash Flow", exact: true }).first().click();
  await expect(favorites).toBeHidden();

  await page.setViewportSize({ width: 390, height: 844 });
  expect(await columns()).toBe(1);
});
