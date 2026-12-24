import type { Locator, Page } from "@playwright/test";
import { expect, test } from "./helpers";

/** Recurring schedule fields keep their gap, and the editor's number hint is never cut off. */
const WIDTHS = [320, 390, 768, 1024, 1280, 1440, 1920];

const boxOf = async (locator: Locator) => {
  const box = await locator.boundingBox();
  if (!box) throw new Error("not laid out");
  return box;
};

/** The room an input has for its text, less the width of the text (or the hint) in its own font. */
const spareRoom = (input: Locator) =>
  input.evaluate((el: HTMLInputElement) => {
    const s = getComputedStyle(el);
    const probe = document.createElement("span");
    probe.textContent = el.value || el.placeholder;
    probe.style.cssText = "position:absolute;visibility:hidden;white-space:pre";
    for (const k of ["fontFamily", "fontSize", "fontWeight", "letterSpacing"] as const)
      probe.style[k] = s[k];
    probe.style.fontVariantNumeric = s.fontVariantNumeric;
    document.body.appendChild(probe);
    const text = probe.getBoundingClientRect().width;
    probe.remove();
    const px = (v: string) => Number.parseFloat(v);
    const edges =
      px(s.paddingLeft) + px(s.paddingRight) + px(s.borderLeftWidth) + px(s.borderRightWidth);
    return el.getBoundingClientRect().width - edges - text;
  });

async function expectNoSidewaysScroll(page: Page, what: string) {
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
    `${what} doesn't scroll sideways`,
  ).toBeLessThanOrEqual(0);
}

async function expectScheduleFits(page: Page, dateLabel: string, what: string) {
  const date = page.getByLabel(dateLabel);
  const often = page.getByRole("button", { name: /^How Often/ });
  const many = page.getByRole("button", { name: /^How Many\?/ });
  await expect(date).toHaveValue(/\d/);
  const [d, o, m] = [await boxOf(date), await boxOf(often), await boxOf(many)];
  const grid = page.locator(".form-grid").filter({ has: often });
  const gap = await grid.evaluate((el) => Number.parseFloat(getComputedStyle(el).columnGap));
  expect(gap, `${what}: the grid has a gap`).toBeGreaterThan(0);
  // Side by side with the grid's own gap, or one under the other on a phone.
  if (Math.abs(d.y - o.y) < 2)
    expect(Math.abs(o.x - (d.x + d.width) - gap), `${what}: date to How Often`).toBeLessThan(1);
  else expect(o.y, `${what}: How Often under the date`).toBeGreaterThan(d.y + d.height);
  expect(Math.abs(m.width - d.width), `${what}: the column lines up`).toBeLessThan(1);
  expect(await spareRoom(date), `${what}: the whole date shows`).toBeGreaterThanOrEqual(0);
  const word = often.locator(".val");
  expect(
    await word.evaluate((el) => el.scrollWidth - el.clientWidth),
    `${what}: the whole frequency shows`,
  ).toBeLessThanOrEqual(0);
  await expectNoSidewaysScroll(page, what);
}

test("a recurring template's date and How Often keep their gap", async ({ page }) => {
  await page.goto("/recurring-templates/new");
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: 900 });
    await expectScheduleFits(page, "Next Issue Date", `template at ${width}px`);
  }
});

test("How Many? and Invoices Remaining stay level in the narrow panel", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto("/recurring-templates/new");
  await page.getByRole("button", { name: /^How Many\?/ }).click();
  await page.getByRole("option", { name: "A number of invoices" }).click();
  const many = await boxOf(page.getByRole("button", { name: /^How Many\?/ }));
  const left = await boxOf(page.getByLabel("Invoices Remaining"));
  expect(Math.abs(left.y - many.y)).toBeLessThan(1);
});

test("a recurring expense's date and How Often keep their gap", async ({ page }) => {
  await page.goto("/expenses/new");
  await page.getByText("Make Recurring", { exact: true }).click();
  await page.getByRole("button", { name: /^How Many\?/ }).click();
  await page.getByRole("option", { name: "Until a date" }).click();
  const lastDate = page.getByLabel("Last Expense Date");
  // At 901px the sidebar reappears, leaving the expense form at its narrowest.
  for (const width of [...WIDTHS, 901]) {
    await page.setViewportSize({ width, height: 900 });
    await expectScheduleFits(page, "Next Expense Date", `expense at ${width}px`);
    const last = await boxOf(lastDate);
    const grid = await boxOf(page.locator(".form-grid").filter({ has: lastDate }));
    expect(last.x + last.width).toBeLessThanOrEqual(grid.x + grid.width + 1);
  }
});

for (const [path, label] of [
  ["/invoices/new", "Invoice Number"],
  ["/estimates/new", "Estimate Number"],
]) {
  test(`the number hint is readable in full on ${path}`, async ({ page }) => {
    // Without a suggested number the field shows its hint.
    await page.route("**/next-number**", (r) => r.fulfill({ status: 500, json: {} }));
    await page.goto(path);
    const number = page.getByLabel(label, { exact: true });
    await expect(number).toHaveValue("");
    await expect(number).toHaveAttribute("placeholder", /\S/);
    for (const width of WIDTHS) {
      await page.setViewportSize({ width, height: 900 });
      expect(await spareRoom(number), `${path} at ${width}px`).toBeGreaterThanOrEqual(0);
      await expectNoSidewaysScroll(page, `${path} at ${width}px`);
    }
  });
}

test("the number hint is readable in full on a new credit note", async ({ page }) => {
  await page.goto("/payments");
  await page.getByRole("tab", { name: /^Credit Notes/ }).click();
  await page.getByRole("button", { name: /New Credit/ }).click();
  const number = page.getByLabel("Credit Note Number");
  await expect(number).toHaveValue("");
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: 900 });
    expect(await spareRoom(number), `credit note at ${width}px`).toBeGreaterThanOrEqual(0);
  }
});
