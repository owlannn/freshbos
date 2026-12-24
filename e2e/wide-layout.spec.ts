import type { Page } from "@playwright/test";
import { create, createClient, createInvoice, expect, test } from "./helpers";

/**
 * Pages use the whole window (#1203): a phone, a laptop and a 27-inch monitor. Nothing scrolls
 * sideways, the dashboard's cards sit in columns, and an invoice's cards sit beside the paper.
 */
const PHONE = { width: 390, height: 844 };
const LAPTOP = { width: 1440, height: 900 };
const MONITOR = { width: 2560, height: 1300 };
const SIZES = [PHONE, LAPTOP, MONITOR];

async function expectNoSidewaysScroll(page: Page, what: string) {
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
    `${what} doesn't scroll sideways`,
  ).toBeLessThanOrEqual(0);
}

const boxOf = async (page: Page, selector: string) => {
  const box = await page.locator(selector).first().boundingBox();
  if (!box) throw new Error(`${selector} not laid out`);
  return box;
};

for (const size of SIZES) {
  test(`no page scrolls sideways at ${size.width}px`, async ({ page }) => {
    await page.setViewportSize(size);
    const client = await createClient(page);
    await createInvoice(page, client.sourceId, 400);
    for (const path of [
      "/",
      "/invoices",
      "/invoices/new",
      "/expenses",
      "/reports",
      "/reports/profit-loss",
      "/accounting",
      "/items/new",
      "/settings",
      "/settings/brand",
      `/clients/${client.sourceId}`,
    ]) {
      await page.goto(path);
      await expect(page.locator("main.content h1").first()).toBeVisible();
      await page.waitForLoadState("networkidle");
      await expectNoSidewaysScroll(page, path);
    }
  });
}

test("lists fill a wide window, and forms and settings keep a readable width", async ({ page }) => {
  await page.setViewportSize(MONITOR);
  // [page, its narrowest and widest]
  const widths: Array<[string, string, number, number]> = [
    ["/invoices", "main.content", 2300, 2560],
    ["/reports", "main.content", 2300, 2560],
    ["/items/new", "main.content section.card", 800, 1300],
    ["/invoices/new", ".ui-paper-editor .page-header", 800, 1300],
    ["/settings/business", ".settings-detail-layout", 800, 1120],
  ];
  for (const [path, selector, min, max] of widths) {
    await page.goto(path);
    const { width } = await boxOf(page, selector);
    expect(width, path).toBeGreaterThanOrEqual(min);
    expect(width, path).toBeLessThanOrEqual(max);
  }
});

test("the dashboard's cards sit in columns on a wide window, in the member's order", async ({
  page,
}) => {
  // The member's own order, and one card hidden. Answered here, not saved: other specs use the
  // same member's dashboard.
  await page.route("**/api/dashboard/layout", (route) =>
    route.fulfill({
      json: {
        data: {
          order: [
            "spending",
            "outstanding",
            "unbilled",
            "pl",
            "bank",
            "revenue",
            "mrr",
            "revenue-expenses",
          ],
          hidden: ["mrr"],
        },
      },
    }),
  );
  const names = [
    "Spending",
    "Outstanding Invoices",
    "Unbilled Time",
    "Profit and Loss",
    "Bank Connections",
    "Revenue Streams",
    "Revenue and Expenses",
  ];
  for (const [size, columns] of [
    [PHONE, 1],
    [LAPTOP, 1],
    [{ width: 1640, height: 900 }, 2],
    [MONITOR, 3],
  ] as const) {
    await page.setViewportSize(size);
    await page.goto("/");
    const boxes: Array<{ x: number; y: number }> = [];
    for (const name of names) {
      const card = page.getByRole("region", { name, exact: true });
      await expect(card).toBeVisible();
      // Measured in the page, which waits for the card: boundingBox() answers null when the
      // dashboard redraws the card between the check above and the measurement.
      boxes.push(
        await card.evaluate((el) => {
          const r = el.getBoundingClientRect();
          return { x: r.x, y: r.y };
        }),
      );
    }
    await expect(page.getByRole("region", { name: "Monthly Recurring Revenue" })).toHaveCount(0);
    expect(new Set(boxes.map((b) => Math.round(b.x))).size, `${size.width}px`).toBe(columns);
    // Down each column, then the next one: every card is below or right of the one before it.
    for (let i = 1; i < boxes.length; i++) {
      const [a, b] = [boxes[i - 1], boxes[i]];
      expect(b.x > a.x + 1 || (Math.abs(b.x - a.x) <= 1 && b.y > a.y), names[i]).toBe(true);
    }
    await expectNoSidewaysScroll(page, `the dashboard at ${size.width}px`);
  }
});

for (const kind of ["invoice", "estimate"] as const) {
  test(`the ${kind}'s other cards sit beside the paper on a wide window, below it otherwise`, async ({
    page,
  }) => {
    const client = await createClient(page);
    const doc = await create(page, `${kind}s`, {
      clientSourceId: client.sourceId,
      lines: [{ name: "Consulting", qty: 1, unitCost: 10 }],
    });
    const headings = [
      "Attachments",
      "Client conversation",
      ...(kind === "invoice" ? [/^All Payments/] : []),
      /^History and Comments/,
    ];
    for (const [size, beside] of [
      [PHONE, false],
      [LAPTOP, false],
      [{ width: 1639, height: 900 }, false],
      [{ width: 1640, height: 900 }, true],
      [MONITOR, true],
    ] as const) {
      await page.setViewportSize(size);
      await page.goto(`/${kind}s/${doc.sourceId}`);
      await expect(page.getByRole("heading", { name: headings.at(-1) })).toBeVisible();
      const paper = await boxOf(page, ".ui-paper-sheet");
      for (const name of headings) {
        const box = (await page.getByRole("heading", { name }).boundingBox())!;
        const where = `${String(name)} at ${size.width}px`;
        if (beside) expect(box.x, where).toBeGreaterThan(paper.x + paper.width);
        else expect(box.y, where).toBeGreaterThan(paper.y + paper.height);
      }
      if (beside) {
        // The paper keeps its full width, and the two are centred together.
        expect(paper.width).toBe(860);
        const content = await boxOf(page, "main.content");
        const side = await boxOf(page, ".doc-side");
        const left = paper.x - content.x;
        const right = content.x + content.width - (side.x + side.width);
        expect(Math.abs(left - right)).toBeLessThanOrEqual(1);
      }
      await expectNoSidewaysScroll(page, `the ${kind} at ${size.width}px`);
    }

    // On paper it's the document alone, at the page's width, whatever the window.
    await page.emulateMedia({ media: "print" });
    await expect(page.locator(".doc-view")).toHaveCSS("display", "block");
    await expect(page.locator(".doc-side")).toBeHidden();
    await expect(page.getByRole("heading", { name: "Client conversation" })).toBeHidden();
    await expect(page.locator(".ui-paper-sheet")).toBeVisible();
  });
}
