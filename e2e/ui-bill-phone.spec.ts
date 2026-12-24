import type { Locator, Page } from "@playwright/test";
import { create, expect, test, uniq } from "./helpers";

/** Bills on a phone: a line's fields say what they are, and the handwritten note is clear of the totals. */

const LINE_NAMES = ["Category", "Description", "Rate", "Qty", "Amount", "Tax", "Tax amount"];

async function expectNoSideScroll(page: Page) {
  const overflow = await page.evaluate(() => {
    const doc = document.scrollingElement ?? document.documentElement;
    return doc.scrollWidth - doc.clientWidth;
  });
  expect(overflow, `${page.url()} scrolls sideways`).toBeLessThanOrEqual(1);
}

/** Every field of the line has its name, visible, right above it and in the same column. */
async function expectNamedFields(line: Locator, names: string[], suffix = "") {
  for (const name of names) {
    const label = line.getByText(name, { exact: true });
    await expect(label, `${name}${suffix} has one visible name`).toBeVisible();
    // The name is for the eyes: the field itself carries it for a screen reader.
    await expect(label).toHaveAttribute("aria-hidden", "true");
    const field = line.getByLabel(`${name}${suffix}`, { exact: true });
    await expect(field, `${name}${suffix} is one field`).toHaveCount(1);
    // Measured again if the form is still redrawing as its lists load.
    await expect(async () => {
      const above = (await label.boundingBox())!;
      const box = (await field.boundingBox())!;
      const gap = box.y - (above.y + above.height);
      expect(gap, `${name}${suffix}: the name is above its field`).toBeGreaterThanOrEqual(0);
      expect(gap, `${name}${suffix}: the name is next to its field`).toBeLessThan(12);
      expect(above.x, `${name}${suffix}: same column`).toBeLessThan(box.x + box.width);
      expect(above.x + above.width, `${name}${suffix}: same column`).toBeGreaterThan(box.x);
    }).toPass({ timeout: 10_000 });
  }
}

/** Answers the page's totals with this amount (in tenths of a cent); everything else in the answer stays the server's. */
async function setTotals(page: Page, url: string, mills: number) {
  await page.route(url, async (route) => {
    const response = await route.fetch();
    const json = await response.json();
    json.data.totals = { overdue: { USD: mills }, outstanding: { USD: mills } };
    await route.fulfill({ response, json });
  });
}

/** The note's drawn box (it is tilted) touches none of the card's amounts, and they stay in the card. */
async function expectNoteClear(note: Locator, amount: string) {
  const card = note.locator("xpath=..");
  await expect(card.getByText(amount)).toHaveCount(2);
  const touching = await note.evaluate((el, text) => {
    const boxOf = (node: Element) => {
      const range = document.createRange();
      range.selectNodeContents(node);
      return range.getBoundingClientRect();
    };
    const a = boxOf(el);
    const cardBox = el.parentElement!.getBoundingClientRect();
    return [...el.parentElement!.querySelectorAll("div")]
      .filter((d) => d.childElementCount === 0 && d.textContent?.trim() === text)
      .map(boxOf)
      .filter(
        (b) =>
          (Math.min(a.right, b.right) > Math.max(a.left, b.left) &&
            Math.min(a.bottom, b.bottom) > Math.max(a.top, b.top)) ||
          b.left < cardBox.left ||
          b.right > cardBox.right,
      ).length;
  }, amount);
  expect(touching, "amounts the note touches, or that leave the card").toBe(0);
}

for (const width of [320, 390]) {
  test.describe(`at ${width}px wide`, () => {
    test.use({ viewport: { width, height: 844 }, isMobile: true, hasTouch: true });

    test("every field of a new bill's lines has a visible name", async ({ page }) => {
      await page.goto("/bills/new");
      const lines = page.getByRole("group", { name: "Bill lines" }).locator(".bill-line");
      // The first .bill-line is the row of column headings, hidden here.
      await expectNamedFields(lines.nth(1), LINE_NAMES);
      await page.getByRole("button", { name: "Add a Line" }).tap();
      await expectNamedFields(lines.nth(1), LINE_NAMES, " (line 1)");
      await expectNamedFields(lines.nth(2), LINE_NAMES, " (line 2)");
      await expectNoSideScroll(page);
    });

    test("a saved bill shows the names, with a second tax too", async ({ page }) => {
      const tax = uniq("GST");
      const tax2 = uniq("PST");
      await create(page, "taxes", { name: tax, amount: "5" });
      await create(page, "taxes", { name: tax2, amount: "7" });
      const vendor = uniq("Acme Supplies");
      const { sourceId } = await create(page, "billVendors", { name: vendor });
      await create(page, "bills", {
        vendorSourceId: sourceId,
        billNumber: uniq("PHONE"),
        issueDate: "2026-03-01",
        dueDate: "2026-03-15",
        currencyCode: "USD",
        lines: [{ quantity: "2", unitCost: "150", taxName: tax, taxName2: tax2 }],
      });
      await page.goto("/bills");
      await page.getByRole("row").filter({ hasText: vendor }).tap();
      await page.getByRole("button", { name: "Edit Bill" }).tap();
      const line = page.getByRole("dialog", { name: /^Edit Bill/ }).locator(".bill-line");
      await expectNamedFields(line.nth(1), [...LINE_NAMES, "Second tax", "Second tax amount"]);
    });

    for (const [path, totals, text] of [
      ["/bills", "**/api/bills/list?*", "Manage your unpaid Bills here"],
      ["/vendors", "**/api/bills/vendors", "Keep track of your Vendors here"],
    ] as const)
      test(`the handwritten note on ${path} is clear of the amounts`, async ({ page }) => {
        const note = page.getByText(text);
        for (const [mills, shown] of [
          [0, "$0.00"],
          [987654320, "$987,654.32"],
        ] as const) {
          await setTotals(page, totals, mills);
          await page.goto(path);
          await expectNoteClear(note, shown);
          await expectNoSideScroll(page);
        }
      });
  });
}
