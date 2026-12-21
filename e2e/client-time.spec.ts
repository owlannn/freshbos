import type { Page } from "@playwright/test";
import { create, createClient, expect, test, today, uniq } from "./helpers";

// The Client page's time agrees with Time Tracking and Projects (audit bugs 6 and 7).
async function clientWithTime(
  page: Page,
  entries: Array<{
    note: string;
    duration: number;
    billable: boolean;
    startedAt: string;
    isLogged?: boolean;
    activeTimer?: boolean;
  }>,
) {
  const client = await createClient(page);
  const project = await create(page, "projects", {
    title: uniq("Client time"),
    clientSourceId: client.sourceId,
  });
  for (const entry of entries)
    await create(page, "timeEntries", {
      clientSourceId: client.sourceId,
      projectSourceId: project.sourceId,
      isLogged: true,
      ...entry,
    });
  await page.goto(`/clients/${client.sourceId}`);
  await page.getByRole("tab", { name: "Time Tracking" }).click();
}

test("a client's Non-Billable time isn't unbilled", async ({ page }) => {
  const call = uniq("Client call");
  const rework = uniq("Unpaid rework");
  const startedAt = `${today()}T12:00:00`;
  await clientWithTime(page, [
    { note: call, duration: 1800, billable: true, startedAt },
    { note: rework, duration: 3600, billable: false, startedAt },
  ]);
  await expect(page.getByRole("row").filter({ hasText: call })).toContainText("Unbilled");
  await expect(page.getByRole("row").filter({ hasText: rework })).toContainText("Non-Billable");
  const unbilled = page
    .locator("div")
    .filter({ has: page.getByText("unbilled time", { exact: true }) })
    .last();
  await expect(unbilled).toContainText("0h 30m");
});

test("a client's running timer isn't unbilled", async ({ page }) => {
  const call = uniq("Logged call");
  const timer = uniq("Running timer");
  const startedAt = `${today()}T12:00:00`;
  await clientWithTime(page, [
    { note: call, duration: 1800, billable: true, startedAt },
    {
      note: timer,
      duration: 3600,
      billable: true,
      startedAt,
      isLogged: false,
      activeTimer: true,
    },
  ]);
  await expect(page.getByRole("row").filter({ hasText: timer })).toBeVisible();
  const unbilled = page
    .locator("div")
    .filter({ has: page.getByText("unbilled time", { exact: true }) })
    .last();
  await expect(unbilled).toContainText("0h 30m");
});

// The business is in UTC and this browser is in New York, where 01:30 UTC is still the day before.
test.describe("in a browser in another timezone", () => {
  test.use({ timezoneId: "America/New_York" });

  test("a client's time shows the business's day", async ({ page }) => {
    const note = uniq("Late call");
    await clientWithTime(page, [
      { note, duration: 1800, billable: true, startedAt: `${today()}T01:30:00Z` },
    ]);
    const [y, m, d] = today().split("-");
    await expect(page.getByRole("row").filter({ hasText: note })).toContainText(`${m}/${d}/${y}`);
  });
});
