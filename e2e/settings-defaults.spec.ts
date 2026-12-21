import type { Page } from "@playwright/test";
import { api, create, createClient, createInvoice, expect, test, today } from "./helpers";

/**
 * Business-wide defaults in Settings: payment terms (when a new invoice is due) and the default
 * hourly rate (what time with no other rate is billed at). Each test puts the setting back as it
 * was, and they run one after the other.
 */
test.describe.configure({ mode: "serial" });

async function settingsSection(page: Page, section: string) {
  const all = await api<Record<string, Record<string, unknown>>>(page, "GET", "/api/settings");
  return all[section] ?? {};
}

/** YYYY-MM-DD as the business shows it (en-US). */
const shown = (iso: string) => {
  const [y, m, d] = iso.split("-");
  return `${m}/${d}/${y}`;
};

test("Settings → Invoices: the payment terms set a new invoice's due date", async ({ page }) => {
  const before = await settingsSection(page, "invoices");
  try {
    await page.goto("/settings/invoices");
    await page.getByRole("button", { name: /^Payment terms/ }).click();
    await page.getByRole("option", { name: "Net 15" }).click();
    await page.getByRole("button", { name: "Save Changes" }).click();
    await expect
      .poll(async () => Number((await settingsSection(page, "invoices")).paymentTermsDays))
      .toBe(15);
    await page.reload();
    await expect(page.getByRole("button", { name: /^Payment terms/ })).toContainText("Net 15");

    // New Invoice: issued today, due in 15 days.
    await page.goto("/invoices/new");
    await expect(page.getByRole("textbox", { name: "Due Date" })).toHaveValue(shown(today(15)));
  } finally {
    await api(page, "PUT", "/api/settings/invoices", {
      paymentTermsDays: Number(before.paymentTermsDays ?? 30),
    });
  }
});

test("Settings → Time Tracking: time with no other rate is billed at the default hourly rate", async ({
  page,
}) => {
  const before = await settingsSection(page, "time-tracking");
  try {
    await page.goto("/settings/time-tracking");
    const rate = page.getByRole("textbox", { name: "Default hourly rate" });
    await rate.fill("80");
    await page.getByRole("button", { name: "Save Changes" }).click();
    await expect
      .poll(async () => Number((await settingsSection(page, "time-tracking")).defaultHourlyRate))
      .toBe(80);
    await page.reload();
    await expect(rate).toHaveValue(/^\$?80(\.00)?$/);

    // An hour for a client, with no project, service or team rate: billed at $80.00.
    const client = await createClient(page);
    await create(page, "timeEntries", {
      clientSourceId: client.sourceId,
      duration: 3600,
      billable: true,
      isLogged: true,
      note: "Support call",
      startedAt: `${today()}T12:00:00`,
    });
    await page.goto("/time-tracking");
    await page.getByRole("button", { name: "Generate Invoice" }).first().click();
    const chooser = page.getByRole("dialog", { name: "Generate Invoice: Choose a Client" });
    await expect(chooser.getByRole("radiogroup", { name: "Client" })).toBeVisible();
    const search = chooser.getByRole("searchbox", { name: "Search clients" });
    if (await search.isVisible()) await search.fill(client.organization);
    const choice = chooser.getByRole("radio", { name: new RegExp(`^${client.organization} 1h`) });
    await expect(choice).toHaveAccessibleName(/· \$80\.00$/);
    await choice.check();
    await chooser.getByRole("button", { name: "Continue" }).click();
    const review = page.getByRole("dialog", {
      name: `Review Unbilled Time for ${client.organization}`,
    });
    await expect(review).toContainText("× $80.00");
    await expect(review).toContainText(/Invoice Total:\s*\$80\.00/);
  } finally {
    await api(page, "PUT", "/api/settings/time-tracking", {
      defaultHourlyRate: before.defaultHourlyRate ?? "",
      defaultHourlyRateCurrency: before.defaultHourlyRateCurrency ?? "",
    });
  }
});

test("Settings → Brand Appearance: the preview shows an invoice as its own page does", async ({
  page,
}) => {
  const before = await settingsSection(page, "business");
  const sender = {
    contactName: "Jane Doe",
    address1: "100 Example Avenue",
    address2: "Suite 4",
    city: "Springfield",
    province: "Oregon",
    postalCode: "97000",
  };
  const sheet = async (path: string) => {
    await page.goto(path);
    await expect(page.locator(".ui-paper-sender")).toContainText("97000");
    return page.locator(".ui-paper-sheet").evaluate((el: HTMLElement) => ({
      width: el.offsetWidth,
      sender: el.querySelector<HTMLElement>(".ui-paper-sender")!.innerText,
      // No brand color is saved here, so this is the default one.
      accent: el.style.getPropertyValue("--paper-accent"),
    }));
  };
  try {
    await api(page, "PUT", "/api/settings/business", sender);
    const client = await createClient(page);
    const invoice = await createInvoice(page, client.sourceId, 100);
    await page.setViewportSize({ width: 1920, height: 1080 });
    const own = await sheet(`/invoices/${invoice.sourceId}`);
    expect(await sheet("/settings/brand")).toEqual(own);
  } finally {
    await api(
      page,
      "PUT",
      "/api/settings/business",
      Object.fromEntries(Object.keys(sender).map((k) => [k, before[k] ?? ""])),
    );
  }
});
