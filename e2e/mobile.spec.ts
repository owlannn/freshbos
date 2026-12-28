import type { Locator, Page } from "@playwright/test";
import {
  api,
  create,
  createClient,
  createInvoice,
  expect,
  test,
  today,
  uniq,
  signInToPortal,
} from "./helpers";

test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

/** The page doesn't scroll sideways: nothing is wider than the 390px screen. */
async function expectNoSideScroll(page: Page) {
  const screen = page.viewportSize()?.width ?? 0;
  const { overflow, culprits } = await page.evaluate((width) => {
    const doc = document.scrollingElement ?? document.documentElement;
    // The elements sticking out past the screen's right edge, to say what to fix.
    // (Elements inside a scroller that clips them don't count.)
    const clipped = (el: Element) => {
      for (let p = el.parentElement; p && p !== document.body; p = p.parentElement)
        if (getComputedStyle(p).overflowX !== "visible") return true;
      return false;
    };
    const culprits = [...document.querySelectorAll("body *")]
      .filter((el) => el.getBoundingClientRect().right > width + 1 && !clipped(el))
      .slice(0, 5)
      .map((el) => {
        const cls = typeof el.className === "string" ? el.className.split(" ")[0] : "";
        const r = Math.round(el.getBoundingClientRect().right);
        return `${el.tagName.toLowerCase()}${cls ? `.${cls}` : ""}→${r}px`;
      });
    return { overflow: doc.scrollWidth - doc.clientWidth, culprits };
  }, screen);
  expect(
    overflow,
    `${page.url()} scrolls sideways by ${overflow}px (${culprits.join(", ")})`,
  ).toBeLessThanOrEqual(1);
}

/** The element is fully inside the screen's width. */
async function expectOnScreen(page: Page, locator: import("@playwright/test").Locator) {
  const width = page.viewportSize()?.width ?? 0;
  const box = await locator.boundingBox();
  expect(box, "element is rendered").not.toBeNull();
  expect(box!.x, "left edge on screen").toBeGreaterThanOrEqual(-1);
  expect(box!.x + box!.width, "right edge on screen").toBeLessThanOrEqual(width + 1);
}

test("key pages work at 390px wide", async ({ page }) => {
  const client = await createClient(page);
  const invoice = await createInvoice(page, client.sourceId, 321.5);

  const pages: Array<[string, string | RegExp]> = [
    ["/", /Dashboard|Getting started|Welcome/i],
    ["/clients", "Clients"],
    [`/clients/${client.sourceId}`, client.organization],
    ["/invoices", "Invoices"],
    [`/invoices/${invoice.sourceId}`, `Invoice ${invoice.invoiceNumber}`],
    ["/invoices/new", "New Invoice"],
    ["/expenses", "Expenses"],
    ["/expenses/new", "New Expense"],
    ["/time-tracking", "Time Tracking"],
    ["/reports", "Reports"],
    ["/reports/profit-loss", "Profit and Loss"],
    ["/settings", "Settings"],
    ["/accounting", "Accounting"],
  ];
  for (const [path, heading] of pages) {
    await page.goto(path);
    await expect(page.getByRole("heading", { level: 1 }).first(), path).toContainText(heading);
    await expectNoSideScroll(page);
  }

  // The navigation opens from the menu button.
  await page.goto("/invoices");
  await page.getByRole("button", { name: /menu/i }).first().click();
  await expect(
    page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Clients" }),
  ).toBeVisible();
});

test("the client's invoice page works at 390px wide", async ({ page, browser }) => {
  const client = await createClient(page);
  const invoice = await createInvoice(page, client.sourceId, 88);
  const { url } = await api(page, "GET", `/api/invoices/${invoice.sourceId}/share-link`);
  const context = await browser.newContext({
    storageState: { cookies: [], origins: [] },
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
  });
  const clientPage = await context.newPage();
  await clientPage.goto(url);
  await expect(clientPage.getByRole("main")).toContainText("$88.00");
  await expectNoSideScroll(clientPage);
  await clientPage.goto("/portal");
  await expect(
    clientPage.getByRole("heading", { name: "Sign in to your client account" }),
  ).toBeVisible();
  await expectNoSideScroll(clientPage);
  await context.close();
});

test("every list shows its rows' amounts at 390px wide, without scrolling the table", async ({
  page,
}) => {
  const client = await createClient(page);
  await createInvoice(page, client.sourceId, 1234.5);
  const item = await create(page, "items", { name: uniq("Phone Item"), unitCost: 41.25 });
  const service = await create(page, "services", { name: uniq("Phone Service"), rate: 95 });
  const project = await create(page, "projects", {
    title: uniq("Phone Project"),
    clientSourceId: client.sourceId,
    billingMethod: "project_rate",
    rateAmount: 80,
  });
  await create(page, "timeEntries", {
    clientSourceId: client.sourceId,
    projectSourceId: project.sourceId,
    startedAt: `${today()}T09:00:00Z`,
    duration: 7200,
    billable: true,
    isLogged: true,
  });
  const vendorName = uniq("Phone Vendor");
  const vendor = await create(page, "billVendors", { name: vendorName });
  await create(page, "bills", {
    vendorSourceId: vendor.sourceId,
    lines: [{ description: "Paper", qty: 1, unitCost: 62.4 }],
  });
  await create(page, "recurringProfiles", {
    clientSourceId: client.sourceId,
    frequency: "m",
    nextDate: "2099-01-01",
    lines: [{ name: "Hosting", qty: 1, unitCost: 100 }],
  });
  const merchant = uniq("Phone Merchant");
  await api(page, "POST", "/api/expenses/recurring", {
    frequency: "m",
    nextDate: "2099-01-15",
    template: { vendor: merchant, amount: "18.75" },
  });
  const purpose = uniq("Phone Trip");
  await api(page, "POST", "/api/expenses/mileage", {
    date: "2026-03-02",
    distance: 8,
    rateId: "US",
    purpose,
  });
  const accounts = await api(page, "GET", "/api/resources/journalEntryAccounts?limit=2");
  const entry = await create(page, "manualJournalEntries", {
    name: uniq("Phone Entry"),
    userEnteredDate: today(),
    lines: [
      { accountSourceId: accounts.data[0].sourceId, debit: 25, credit: 0 },
      { accountSourceId: accounts.data[1].sourceId, debit: 0, credit: 25 },
    ],
  });

  for (const [path, name, amount] of [
    ["/clients", client.organization, "$1,234.50 outstanding"],
    ["/items", item.name ?? item.title, "$41.25"],
    ["/items#services", service.name ?? service.title, "$95.00 / hr"],
    ["/projects", project.title, "2h 00m"],
    ["/bills", vendorName, "$62.40"],
    ["/vendors", vendorName, "$62.40 outstanding"],
    ["/recurring-templates", client.organization, "$100.00"],
    ["/recurring-expenses", merchant, "$18.75"],
    ["/mileage", purpose, "$5.80"],
    ["/journal-entries", entry.name, "$25.00"],
  ]) {
    await page.goto(path);
    if (path === "/items#services")
      await page
        .getByRole("tab", { name: "Services" })
        .or(page.getByRole("button", { name: "Services", exact: true }))
        .first()
        .click();
    const row = page.locator("tbody tr").filter({ hasText: name }).first();
    const summary = row.locator(".list-narrow-summary").first();
    await expect(summary, path).toBeVisible();
    await expect(summary, path).toContainText(amount);
    // The amount itself: a long name elsewhere in the list can stretch the column.
    await expectOnScreen(page, summary.locator("> *").first());
  }
});

test("a client sees what each invoice costs, and can pay it, at 390px wide", async ({
  page,
  browser,
}) => {
  const client = await createClient(page);
  await createInvoice(page, client.sourceId, 1234.5);
  const context = await browser.newContext({
    storageState: { cookies: [], origins: [] },
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
  });
  const clientPage = await context.newPage();
  await signInToPortal(clientPage, client.email);
  const row = clientPage.locator("tbody tr").first();
  const summary = row.locator(".list-narrow-summary");
  await expect(summary).toContainText("$1,234.50");
  await expectOnScreen(clientPage, summary);
  const pay = row.getByRole("link", { name: "View & pay" });
  await expect(pay).toHaveCount(1);
  await expectOnScreen(clientPage, pay);
  // On a wide screen the same button sits in the last column.
  await clientPage.setViewportSize({ width: 1200, height: 800 });
  await expect(pay).toHaveCount(1);
  await expect(summary).toBeHidden();
  await clientPage.setViewportSize({ width: 390, height: 844 });
  await pay.click();
  await expect(clientPage).toHaveURL(/\/view\/invoice\//);
  await context.close();
});

test("an invoice line of a million fits a 320px phone, for the owner and the client", async ({
  page,
  browser,
}) => {
  const client = await createClient(page);
  const invoice = await createInvoice(page, client.sourceId, 1234567.89);
  const { url } = await api(page, "GET", `/api/invoices/${invoice.sourceId}/share-link`);
  const viewport = { width: 320, height: 800 };
  const context = await browser.newContext({
    storageState: { cookies: [], origins: [] },
    viewport,
    isMobile: true,
    hasTouch: true,
  });
  const clientPage = await context.newPage();
  await page.setViewportSize(viewport);
  await page.goto(`/invoices/${invoice.sourceId}`);
  await clientPage.goto(url);
  for (const shown of [page, clientPage]) {
    const cells = shown.locator(".ui-paper-lines-table tbody tr").first().getByRole("cell");
    await expect(cells).toHaveText(["Consulting", "$1,234,567.89", "1", "$1,234,567.89"]);
    await expectOnScreen(shown, cells.last());
    await expectNoSideScroll(shown);
  }
  await context.close();
});

test("an open expense fits a phone: its details, then the receipt, with Save in reach", async ({
  page,
}) => {
  const vendor = uniq("Corner Cafe");
  await create(page, "expenses", { vendor, amount: 18.4, date: today() });
  await page.goto("/expenses");
  await page.getByText(vendor).first().tap();
  const dialog = page.getByRole("dialog");
  const merchant = dialog.getByLabel("Merchant / Vendor");
  await expect(merchant).toHaveValue(vendor);
  await dialog.locator('input[type="file"]').setInputFiles({
    name: "receipt.png",
    mimeType: "image/png",
    buffer: await page.screenshot(),
  });
  await expect(page.getByText("Attached receipt.png")).toBeVisible();
  const receipt = dialog.getByRole("img", { name: "receipt.png" });
  await expect(receipt).toHaveJSProperty("complete", true);

  // Every field and button is within the screen's width.
  for (const control of await dialog.locator("button, a, input, select, textarea").all())
    if (await control.isVisible()) await expectOnScreen(page, control);

  // The receipt's buttons are on one line.
  const first = (await dialog.getByTitle("Zoom Out").boundingBox())!;
  const last = (await dialog.getByTitle("Download Original").boundingBox())!;
  expect(Math.abs(first.y - last.y)).toBeLessThan(5);

  // Scrolling to the receipt moves the details away (one page, not two halves), and the buttons at
  // the top stay.
  await receipt.scrollIntoViewIfNeeded();
  await expect(receipt).toBeInViewport({ ratio: 0.5 });
  await expectOnScreen(page, receipt);
  await expect(merchant).not.toBeInViewport();
  const save = dialog.getByRole("button", { name: "Save Changes" });
  await expect(save).toBeInViewport({ ratio: 1 });
  await save.tap();
  await expect(page.getByText("Expense updated")).toBeVisible();
  await dialog.getByRole("button", { name: "Close" }).tap();
  await expect(dialog).toBeHidden();
});

/** Every field and button of a form is on the screen, wide enough to use, and none covers another. */
async function expectFormFits(page: Page, form: Locator, name: string) {
  await expect(form, name).toBeVisible();
  const problems = await form.evaluate((root) => {
    const width = document.documentElement.clientWidth;
    const found: string[] = [];
    const fields: Array<[string, DOMRect]> = [];
    for (const el of root.querySelectorAll<HTMLElement>("input, select, textarea, button")) {
      const box = el.getBoundingClientRect();
      const cell = el.closest("td");
      // A table inside the form scrolls sideways in its own box.
      if (!box.width || (cell && root.contains(cell))) continue;
      const label = `${el.tagName.toLowerCase()} ${el.id || el.getAttribute("aria-label") || el.getAttribute("placeholder") || el.textContent}`;
      if (box.left < -1 || box.right > width + 1) found.push(`${label} is off the screen`);
      if (!el.matches("select, textarea, input:not([type=checkbox], [type=file])")) continue;
      if (box.width < 55) found.push(`${label} is ${Math.round(box.width)}px wide`);
      for (const [other, b] of fields)
        if (
          Math.min(box.right, b.right) - Math.max(box.left, b.left) > 1 &&
          Math.min(box.bottom, b.bottom) - Math.max(box.top, b.top) > 1
        )
          found.push(`${label} overlaps ${other}`);
      fields.push([label, box]);
    }
    return found;
  });
  expect.soft(problems, name).toEqual([]);
}

test("forms fit a phone: no field is cut off, squeezed or covered", async ({ page }) => {
  test.setTimeout(120_000);
  const client = await createClient(page);
  const project = await create(page, "projects", {
    title: uniq("Website redesign"),
    clientSourceId: client.sourceId,
  });
  const button = (name: string | RegExp) => page.getByRole("button", { name }).first();
  const dialog = page.getByRole("dialog");

  await page.goto("/payments");
  await button("Add a new payment").tap();
  await expectFormFits(
    page,
    page.getByText("Record New Invoice Payment").locator("xpath=../.."),
    "Record New Invoice Payment",
  );

  await page.goto("/clients/new");
  await button("Add Contact").tap();
  const contact = page.getByPlaceholder("Email address").locator("xpath=..");
  await expectFormFits(page, contact, "Secondary contact");
  expect
    .soft((await contact.getByPlaceholder("Email address").boundingBox())?.width)
    .toBeGreaterThan(200);

  await page.goto("/journal-entries");
  await button("New Journal Entry").tap();
  await expectFormFits(page, dialog, "New Journal Entry");
  // Its lines scroll in their own box; the dialog itself doesn't.
  expect.soft(await dialog.evaluate((d) => d.scrollWidth - d.clientWidth)).toBeLessThanOrEqual(1);

  await page.goto(`/projects/${project.sourceId}`);
  await button("New Time Entry").tap();
  await expectFormFits(page, page.locator(".time-entry-fields"), "Project, New Time Entry");

  await page.goto("/mileage");
  await button("Log Trip").tap();
  await page.locator("#trip-rate").selectOption({ label: "Custom rate" });
  await expectFormFits(page, dialog, "Log Trip");

  await page.goto("/invoices");
  await button("More Actions").tap();
  await page.getByRole("menuitem", { name: "Import Invoices" }).tap();
  await dialog
    .locator("textarea")
    .fill(
      "client,description,amount,currency,dueDate\nAcme Inc.,Consulting,1200.00,USD,2026-01-31",
    );
  await expect(dialog.locator("select").first()).toBeVisible();
  await expectFormFits(page, dialog, "Import Invoices");

  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto("/projects");
  const row = page.getByRole("row").filter({ hasText: project.title });
  await row.getByRole("button", { name: "More Actions" }).tap();
  await page.getByRole("menuitem", { name: "Log Time" }).tap();
  await expectFormFits(page, dialog, "Log Time at 320px");
});

test("the weekly timesheet's buttons and Add Row fit a phone", async ({ page }) => {
  await page.goto("/time-tracking");
  await page.getByText("Week", { exact: true }).first().tap();
  await page.getByRole("button", { name: "Add Row" }).tap();
  await expectFormFits(
    page,
    page.locator("#add-row-project").locator("xpath=../.."),
    "Weekly timesheet, Add Row",
  );
  expect((await page.locator("#add-row-project").boundingBox())!.width).toBeGreaterThan(200);
  await expectNoSideScroll(page);
});

test("AI settings fit a phone when expenses failed", async ({ page }) => {
  await page.route(/\/api\/(expenses\/ai\/status|settings\/ai)$/, async (route) => {
    const res = await route.fetch();
    const json = await res.json();
    const data = json.data ?? json;
    Object.assign(data, { enabled: true, provider: "cloudflare", model: "demo", problem: null });
    if (data.counts) data.counts.failed = 3;
    await route.fulfill({ response: res, json });
  });
  await page.goto("/settings/ai");
  await expect(page.getByRole("button", { name: "Retry 3 failed" })).toBeVisible();
  await expectNoSideScroll(page);
});

test("a zoomed receipt can be scrolled to every edge", async ({ page }) => {
  const vendor = uniq("Harbor Print Shop");
  const { sourceId } = await create(page, "expenses", { vendor, amount: 48.6, date: today() });
  await page.goto(`/expenses/${sourceId}`);
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByLabel("Merchant / Vendor")).toHaveValue(vendor);
  await dialog.locator('input[type="file"]').setInputFiles({
    name: "receipt.png",
    mimeType: "image/png",
    buffer: await page.screenshot(),
  });
  const receipt = dialog.getByRole("img", { name: "receipt.png" });
  await expect(receipt).toHaveJSProperty("complete", true);
  const before = (await receipt.boundingBox())!.width;
  for (let i = 0; i < 4; i++) await dialog.getByTitle("Zoom In").tap();
  await expect.poll(async () => (await receipt.boundingBox())!.width).toBeGreaterThan(before * 1.9);

  // How far each edge stays outside the scrolling box, with the box scrolled to that edge.
  const hidden = await receipt.evaluate((img) => {
    let box = img.parentElement!;
    while (getComputedStyle(box).overflowX !== "auto") box = box.parentElement!;
    const past = (left: number, side: (i: DOMRect, b: DOMRect) => number) => {
      box.scrollLeft = left;
      return Math.max(
        0,
        Math.round(side(img.getBoundingClientRect(), box.getBoundingClientRect())),
      );
    };
    return {
      left: past(0, (i, b) => b.left - i.left),
      right: past(box.scrollWidth, (i, b) => i.right - b.right),
    };
  });
  expect(hidden).toEqual({ left: 0, right: 0 });
});

test.describe("on a computer", () => {
  test.use({ viewport: { width: 1440, height: 900 }, isMobile: false, hasTouch: false });

  test("a receipt's name and buttons share one line, whatever the name", async ({ page }) => {
    const image = await page.screenshot();
    for (const [file, mimeType, buffer] of [
      ["a.png", "image/png", image],
      ["IMG_20261218_142233_harbor_print_shop_business_cards.png", "image/png", image],
      ["harbor-print-shop-invoice.pdf", "application/pdf", Buffer.from("%PDF-1.4\n%%EOF\n")],
    ] as const) {
      const { sourceId } = await create(page, "expenses", {
        vendor: uniq("Harbor Print Shop"),
        amount: 48.6,
        date: today(),
      });
      await page.goto(`/expenses/${sourceId}`);
      const dialog = page.getByRole("dialog");
      const upload = dialog.getByRole("button", { name: "Upload Receipt", exact: true });
      await expect(upload).toHaveText("Upload Receipt");
      await dialog.locator('input[type="file"]').setInputFiles({ name: file, mimeType, buffer });

      // The buttons are icons: their names show on hover, and a screen reader says them.
      const replace = dialog.getByRole("button", { name: "Replace Receipt" });
      const remove = dialog.getByRole("button", { name: "Remove", exact: true });
      const download = dialog.getByRole("link", { name: "Download Original" });
      await expect(download).toHaveAttribute("download", file);
      const name = dialog.locator(`span[title="${file}"]`);
      const top = (await name.boundingBox())!;
      for (const control of [replace, remove, download]) {
        const box = (await control.boundingBox())!;
        expect(box.y, `${file}: on the name's line`).toBeLessThan(top.y + top.height);
        expect(box.width, `${file}: an icon`).toBeLessThan(50);
      }

      // The type badge never touches the first button, at any length of the name.
      const gaps = await name.evaluate((n) => {
        const badge = n.nextElementSibling!;
        const tools = n.parentElement!.nextElementSibling!;
        return [1, 5, 10, 20, 30, 40, 50, 60, 100].map((length) => {
          n.textContent = "n".repeat(length);
          return tools.getBoundingClientRect().left - badge.getBoundingClientRect().right;
        });
      });
      expect(Math.min(...gaps), file).toBeGreaterThanOrEqual(12);
    }
  });
});

test.describe("at 320px wide (#523)", () => {
  test.use({ viewport: { width: 320, height: 640 }, isMobile: true, hasTouch: true });

  test("pages don't scroll sideways and forms stack", async ({ page }) => {
    const client = await createClient(page);
    await createInvoice(page, client.sourceId, 1234.5);

    for (const path of ["/", "/invoices", "/clients/new", "/agreements/new"]) {
      await page.goto(path);
      await expect(page.getByRole("heading", { level: 1 }).first(), path).toBeVisible();
      await expectNoSideScroll(page);
    }

    // New Agreement's main column (title, agreement text) is not squeezed to nothing.
    const title = page.getByRole("textbox", { name: /^Title/ }).first();
    expect((await title.boundingBox())?.width ?? 0).toBeGreaterThan(200);

    // The invoice list shows each row's amount and status without scrolling the table.
    await page.goto("/invoices");
    const summary = page.locator(".list-narrow-summary").first();
    await expect(summary).toBeVisible();
    const box = await summary.boundingBox();
    expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(320);
    // The row's action pill sits under it, on screen, not in the off-screen last cell (#542).
    const row = page.locator("tbody tr").filter({ has: summary }).first();
    const pill = row.locator(".ui-row-hover-pill-first");
    await expect(pill).toBeVisible();
    await expect(row.locator(".ui-row-hover-pill-last")).toBeHidden();
    const p = await pill.boundingBox();
    expect((p?.x ?? 0) + (p?.width ?? 0)).toBeLessThanOrEqual(320);
    expect(p?.y ?? 0).toBeGreaterThan(box?.y ?? 0);

    // The notifications menu stays on screen.
    await page.getByRole("button", { name: /Notifications/ }).click();
    const menu = page.locator(".notif-menu");
    await expect(menu).toBeVisible();
    const m = await menu.boundingBox();
    expect(m?.x ?? -1).toBeGreaterThanOrEqual(0);
    expect((m?.x ?? 0) + (m?.width ?? 0)).toBeLessThanOrEqual(320);
  });
});

test.describe("phones, part 2 (#686)", () => {
  test("Accounting's bank accounts table scrolls inside its card at 390px", async ({ page }) => {
    await create(page, "bankConnections", {
      institutionName: "Acme Bank of Examples",
      accountName: "Acme Everyday Checking",
      accountMask: "1234",
      balance: 110,
    });
    await page.goto("/accounting");
    await expect(page.getByText("Acme Bank of Examples").first()).toBeVisible();
    await expectNoSideScroll(page);
    await expectOnScreen(page, page.getByRole("button", { name: /menu/i }).first());
  });

  test.describe("at 320px", () => {
    test.use({ viewport: { width: 320, height: 640 }, isMobile: true, hasTouch: true });

    test("staff pages don't scroll sideways", async ({ page }) => {
      await create(page, "bankConnections", {
        institutionName: "Acme Bank of Examples",
        accountName: "Acme Everyday Checking",
        balance: 110,
      });
      const client = await createClient(page);
      const invoice = await createInvoice(page, client.sourceId, 1234.5);
      for (const path of [
        "/accounting",
        `/clients/${client.sourceId}`,
        `/invoices/${invoice.sourceId}`,
        `/invoices/${invoice.sourceId}/edit`,
        "/reports/general-ledger",
        "/reports/accounts-aging",
        "/settings/payments",
      ]) {
        await page.goto(path);
        await expect(page.getByRole("heading", { level: 1 }).first(), path).toBeVisible();
        await expectNoSideScroll(page);
      }

      // The invoice's actions fit, and More Actions opens on screen.
      await page.goto(`/invoices/${invoice.sourceId}`);
      await expect(page.getByRole("heading", { level: 1 }).first()).toBeVisible();
      await expectOnScreen(page, page.getByRole("button", { name: /^Send/ }).first());
      await page.getByRole("button", { name: "More Actions" }).first().click();
      const menu = page.getByRole("menu").first();
      await expect(menu).toBeVisible();
      await expectOnScreen(page, menu);
      // It ends above the bottom of the screen (scrolling inside itself when it's long).
      const m = await menu.boundingBox();
      expect((m?.y ?? 0) + (m?.height ?? 0)).toBeLessThanOrEqual(640);
      const del = menu.getByRole("menuitem", { name: "Delete" });
      await del.scrollIntoViewIfNeeded();
      await expect(del).toBeInViewport();
    });

    test("the signed-in client portal doesn't scroll sideways", async ({ page, browser }) => {
      const client = await createClient(page);
      await createInvoice(page, client.sourceId, 1234.5);
      const context = await browser.newContext({
        storageState: { cookies: [], origins: [] },
        viewport: { width: 320, height: 640 },
        isMobile: true,
        hasTouch: true,
      });
      const clientPage = await context.newPage();
      await signInToPortal(clientPage, client.email);
      await expect(clientPage.getByRole("main")).toContainText(client.organization);
      await expect(clientPage.getByRole("main")).toContainText("$1,234.50");
      await expectNoSideScroll(clientPage);
      await context.close();
    });
  });
});

test.describe("phones, part 3 (#760)", () => {
  for (const width of [390, 320]) {
    test.describe(`at ${width}px`, () => {
      test.use({ viewport: { width, height: 700 }, isMobile: true, hasTouch: true });

      test("Time Tracking, the estimate view and Apps don't scroll sideways", async ({ page }) => {
        const client = await createClient(page);
        const project = await create(page, "projects", {
          title: uniq("Website redesign"),
          clientSourceId: client.sourceId,
          projectType: "hourly_rate",
          billingMethod: "project_rate",
          rateAmount: 90,
        });
        const note = uniq("Homepage wireframes and a long note about the work");
        await create(page, "timeEntries", {
          projectSourceId: project.sourceId,
          clientSourceId: client.sourceId,
          duration: 9000,
          billable: true,
          isLogged: true,
          note,
          startedAt: `${today()}T12:00:00`,
        });
        const estimate = await create(page, "estimates", {
          clientSourceId: client.sourceId,
          lines: [{ name: "Consulting", qty: 1, unitCost: 100 }],
        });

        await page.goto("/time-tracking");
        await expect(page.getByRole("row").filter({ hasText: note })).toBeVisible();
        await expectNoSideScroll(page);

        await page.goto(`/estimates/${estimate.sourceId}`);
        await expect(page.getByRole("heading", { level: 1 }).first()).toBeVisible();
        await expectNoSideScroll(page);
        await expectOnScreen(page, page.getByRole("button", { name: /^Send/ }).first());
        await expectOnScreen(page, page.getByRole("button", { name: /on behalf of client/ }));

        // Email set up with Cloudflare, the longest status label ("Configured (Cloudflare Email Service)").
        await page.route("**/api/settings", async (route) => {
          const res = await route.fetch();
          const json = await res.json();
          const settings = json.data ?? json;
          settings.emails = { ...settings.emails, configured: true, activeProvider: "cloudflare" };
          await route.fulfill({ response: res, json });
        });
        await page.goto("/apps");
        await expect(page.getByText("Configured (Cloudflare Email Service)")).toBeVisible();
        await expectNoSideScroll(page);
      });
    });
  }
});
