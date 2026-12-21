import type { Page } from "@playwright/test";
import { api, createClient, createInvoice, expect, test } from "./helpers";
import { enableStripe, invoiceRow, MOCK_STRIPE, NO_MOCK_STRIPE, payOnline } from "./stripe-helpers";

/**
 * The notifications bell and Settings → Notifications. The owner's notifications are shared with
 * every other spec (their online payments are news too), so this one finds its own by invoice number
 * and checks the bell's count from what it marks seen, not from a fixed number.
 */

type Notification = {
  id: string;
  title: string;
  linkUrl?: string;
  read?: boolean;
  createdAt: string;
};
type Notifications = { data: Notification[]; seenAt?: string | null };

const notifications = (page: Page) => api<Notifications>(page, "GET", "/api/notifications");

test("a payment received shows in the bell, opening it clears the count, and the item opens the invoice", async ({
  page,
  browser,
}) => {
  test.skip(!MOCK_STRIPE, NO_MOCK_STRIPE);
  await enableStripe(page);
  const client = await createClient(page);
  const invoice = await createInvoice(page, client.sourceId, 64);
  // The client pays online: news for the owner (a payment staff record themselves isn't).
  await payOnline(page, browser, invoice.sourceId, "$64.00");
  await expect
    .poll(async () => (await invoiceRow(page, invoice.sourceId)).paymentStatus)
    .toBe("paid");

  const title = `Invoice ${invoice.invoiceNumber} paid in full`;
  let item: Notification | undefined;
  await expect
    .poll(async () => {
      item = (await notifications(page)).data.find((n) => n.title === title);
      return item;
    })
    .toBeTruthy();
  expect(item!.read).not.toBe(true);

  // The bell counts what came in since it was last opened: this payment among them.
  await page.goto("/");
  const bell = page.getByRole("button", { name: /^Notifications/ });
  await expect(bell).toHaveAccessibleName(/^Notifications \d+\+? new$/);
  await bell.click();
  await expect(bell).toHaveAttribute("aria-expanded", "true");
  const entry = page.locator(".notif-menu").getByRole("button", { name: new RegExp(title) });
  await expect(entry).toBeVisible();
  await expect(entry).toContainText(`${client.organization} paid $64.00.`);
  // Opening the bell marks everything up to the newest as seen: the count goes, on every device.
  await expect(bell).toHaveAccessibleName("Notifications");
  await expect
    .poll(async () => String((await notifications(page)).seenAt ?? "") >= item!.createdAt)
    .toBe(true);

  // The item opens the invoice, and is read from then on.
  await entry.click();
  await expect(page).toHaveURL(new RegExp(`/invoices/${invoice.sourceId}$`));
  await expect(page.getByRole("main")).toContainText(client.organization);
  await expect
    .poll(async () => (await notifications(page)).data.find((n) => n.id === item!.id)?.read)
    .toBe(true);

  // Per-item read/unread toggle in the bell does not navigate away, and View all opens /notifications (#694).
  await bell.click();
  const row = page.locator(".notif-menu .notif-row", { hasText: title });
  await row.getByRole("button", { name: "Mark as unread" }).click();
  await expect(page).toHaveURL(new RegExp(`/invoices/${invoice.sourceId}$`));
  await expect(row).toHaveClass(/unread/);
  await expect
    .poll(async () => (await notifications(page)).data.find((n) => n.id === item!.id)?.read)
    .toBe(false);

  await page.locator(".notif-menu").getByRole("link", { name: "View all notifications" }).click();
  await expect(page).toHaveURL(/\/notifications$/);
  await expect(page.getByRole("heading", { name: "Notifications" })).toBeVisible();
  await page.getByRole("tab", { name: /^Unread/ }).click();
  const pageRow = page.locator(".notif-page-row", { hasText: title });
  await expect(pageRow).toBeVisible();
  await pageRow.getByRole("button", { name: /^Mark read/ }).click();
  await expect(pageRow).toBeHidden();
});

test("Settings → Notifications switches save, and stay saved", async ({ page }) => {
  const preferences = async () =>
    (
      await api<{ settings: Record<string, boolean> }>(
        page,
        "GET",
        "/api/notifications/preferences",
      )
    ).settings;
  // Switches no other spec relies on: an invoice's first view, and an accepted estimate.
  const viewed = "A client views an invoice for the first time";
  const accepted = "An estimate is accepted";
  const before = await preferences();
  try {
    await page.goto("/settings/notifications");
    const viewedSwitch = page.getByRole("switch", { name: viewed });
    const acceptedSwitch = page.getByRole("switch", { name: accepted });
    await expect(viewedSwitch).toHaveAttribute("aria-checked", String(before.invoiceViewed));
    await expect(acceptedSwitch).toHaveAttribute("aria-checked", String(before.estimateAccepted));

    await viewedSwitch.click();
    await expect(viewedSwitch).toHaveAttribute("aria-checked", String(!before.invoiceViewed));
    await expect.poll(async () => (await preferences()).invoiceViewed).toBe(!before.invoiceViewed);
    await acceptedSwitch.click();
    await expect
      .poll(async () => (await preferences()).estimateAccepted)
      .toBe(!before.estimateAccepted);
    await expect(page.getByText("Notifications saved").first()).toBeVisible();

    // Still as set after a reload.
    await page.reload();
    await expect(viewedSwitch).toHaveAttribute("aria-checked", String(!before.invoiceViewed));
    await expect(acceptedSwitch).toHaveAttribute("aria-checked", String(!before.estimateAccepted));

    // And back.
    await viewedSwitch.click();
    await acceptedSwitch.click();
    await expect
      .poll(async () => {
        const now = await preferences();
        return [now.invoiceViewed, now.estimateAccepted];
      })
      .toEqual([before.invoiceViewed, before.estimateAccepted]);
  } finally {
    await api(page, "PUT", "/api/notifications/preferences", {
      invoiceViewed: before.invoiceViewed,
      estimateAccepted: before.estimateAccepted,
    });
  }
});
