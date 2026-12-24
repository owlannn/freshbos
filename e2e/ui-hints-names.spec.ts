import type { Locator } from "@playwright/test";
import { api, createClient, createInvoice, create, expect, test } from "./helpers";

/** The hint in an empty box, or the choice shown in a select, fits in the room it has. */
async function expectReadsInFull(field: Locator, what: string) {
  await expect(field, what).toBeVisible();
  const { need, has } = await field.evaluate((el) => {
    if (el instanceof HTMLSelectElement) {
      // As wide as the browser makes a select that holds only the chosen option.
      el.insertAdjacentHTML(
        "afterend",
        `<select class="${el.className}" style="position: absolute; width: max-content"><option>${el.selectedOptions[0]?.text}</option></select>`,
      );
      const alone = el.nextElementSibling!;
      const need = alone.getBoundingClientRect().width;
      alone.remove();
      return { need, has: el.getBoundingClientRect().width };
    }
    const input = el as HTMLInputElement;
    const style = getComputedStyle(input);
    const text = document.createElement("canvas").getContext("2d")!;
    text.font = style.font;
    return {
      need: text.measureText(input.placeholder).width,
      has:
        input.clientWidth -
        Number.parseFloat(style.paddingLeft) -
        Number.parseFloat(style.paddingRight),
    };
  });
  expect(need, `${what} has text to show`).toBeGreaterThan(0);
  expect.soft(has, `${what} needs ${need}px`).toBeGreaterThanOrEqual(need);
}

for (const width of [320, 390, 1440]) {
  test.describe(`at ${width}px`, () => {
    const phone = width < 700;
    test.use({ viewport: { width, height: 844 }, isMobile: phone, hasTouch: phone });

    test("hints and filters read in full", async ({ page }) => {
      const client = await createClient(page);
      const invoice = await createInvoice(page, client.sourceId, 40);
      const estimate = await create(page, "estimates", {
        clientSourceId: client.sourceId,
        lines: [{ name: "Design", qty: 1, unitCost: 40 }],
      });
      await api(page, "POST", "/api/agreements", {
        clientSourceId: client.sourceId,
        title: "Services",
        bodyHtml: "<p>Terms</p>",
        signers: [{ name: "J. Client", email: client.email }],
      });

      for (const path of ["/team-members", "/recurring-expenses", "/recurring-templates"]) {
        await page.goto(path);
        await expectReadsInFull(page.getByRole("main").getByRole("searchbox"), path);
      }
      for (const path of [`/invoices/${invoice.sourceId}`, `/estimates/${estimate.sourceId}`]) {
        await page.goto(path);
        await expectReadsInFull(page.getByRole("textbox", { name: "Comment" }), path);
        await expect(page.getByRole("button", { name: "Add Comment" })).toBeVisible();
      }
      await page.goto("/agreements");
      await expectReadsInFull(page.getByLabel("Client", { exact: true }), "client filter");
      const sideways = await page.evaluate(
        () => document.scrollingElement!.scrollWidth - document.documentElement.clientWidth,
      );
      expect(sideways, "/agreements doesn't scroll sideways").toBeLessThanOrEqual(1);
    });
  });
}

test("pages are headed as the menu and the tab name them", async ({ page }) => {
  for (const [path, name] of [
    ["/recurring-expenses", "Recurring Expenses"],
    ["/apps", "Apps"],
  ] as const) {
    await page.goto(path);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(name);
    await expect(page).toHaveTitle(new RegExp(`^${name}\\b`));
  }
});
