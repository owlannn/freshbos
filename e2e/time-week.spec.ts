import { api, create, createClient, expect, test, today, uniq } from "./helpers";
import type { Page } from "@playwright/test";

// Week view cells (audit bugs 1 and 17; QA W2 and W3).
test.describe("Week cells", () => {
  async function weekRow(page: Page, entries: Array<{ duration: number; billable?: boolean }>) {
    const client = await createClient(page);
    const project = await create(page, "projects", {
      title: uniq("Timesheet"),
      clientSourceId: client.sourceId,
    });
    for (const e of entries)
      await create(page, "timeEntries", {
        clientSourceId: client.sourceId,
        projectSourceId: project.sourceId,
        duration: e.duration,
        billable: e.billable ?? true,
        isLogged: true,
        startedAt: `${today()}T12:00:00`,
      });
    await page.goto("/time-tracking");
    await page.getByRole("tab", { name: "Week" }).click();
    const row = page.getByRole("row").filter({ hasText: project.title });
    const cells = row.getByRole("textbox");
    await expect(cells).toHaveCount(7);
    const values = await cells.evaluateAll((els) =>
      els.map((el) => (el as HTMLInputElement).value),
    );
    const entriesOf = async () =>
      (
        await api<{ data: Array<{ duration: number; billable: boolean }> }>(
          page,
          "GET",
          `/api/resources/timeEntries?projectSourceId=${project.sourceId}`,
        )
      ).data;
    return {
      client,
      project,
      row,
      filled: cells.nth(values.findIndex((v) => v !== "")),
      empty: cells.nth(values.indexOf("")),
      entriesOf,
    };
  }

  test("focusing and leaving a cell keeps the entry's exact seconds", async ({ page }) => {
    // New time is saved in whole minutes, but imported or older time can have seconds: the page gets
    // 0.78 h (2808 s), which shows as 0:47. Saving the 0:47 back would make it 2820 s.
    await page.route("**/api/time-entries/list*", async (route) => {
      const response = await route.fetch();
      const body = (await response.text()).replaceAll('"duration":2820', '"duration":2808');
      await route.fulfill({ response, body });
    });
    const saves: string[] = [];
    page.on("request", (r) => {
      if (r.method() === "PUT") saves.push(r.url());
    });
    const { filled } = await weekRow(page, [{ duration: 2820 }]);
    await expect(filled).toHaveValue("0:47");
    await filled.focus();
    await filled.blur();
    await page.waitForLoadState("networkidle");
    await expect(page.getByText(/^Updated /)).toHaveCount(0);
    expect(saves).toEqual([]);
  });

  test("Enter saves a cell", async ({ page }) => {
    const { empty, entriesOf } = await weekRow(page, [{ duration: 3600 }]);
    await empty.fill("1:00");
    await empty.press("Enter");
    await expect(page.getByText(/^Logged 1:00 on /)).toBeVisible();
    await expect(empty).not.toBeFocused();
    await expect.poll(async () => (await entriesOf()).length).toBe(2);
  });

  test("a new day on a Non-Billable row is Non-Billable", async ({ page }) => {
    const { empty, entriesOf } = await weekRow(page, [{ duration: 3600, billable: false }]);
    await empty.fill("1:00");
    await empty.blur();
    await expect(page.getByText(/^Logged 1:00 on /)).toBeVisible();
    await expect.poll(async () => (await entriesOf()).length).toBe(2);
    expect((await entriesOf()).map((e) => e.billable)).toEqual([false, false]);
  });

  test("a cell that sums several entries says why it can't be typed in", async ({ page }) => {
    const { filled, entriesOf } = await weekRow(page, [{ duration: 3600 }, { duration: 1800 }]);
    await expect(filled).toHaveValue("1:30");
    await filled.click();
    await filled.press("2");
    await expect(page.getByText(/This day has several entries/)).toHaveCount(1);
    await filled.press("Backspace");
    // Once per visit to the cell, not a message per key.
    await expect(page.getByText(/This day has several entries/)).toHaveCount(1);
    await expect(filled).toHaveValue("1:30");
    expect((await entriesOf()).map((e) => e.duration).sort((a, b) => a - b)).toEqual([1800, 3600]);
  });

  test("adding a row that's already there says so", async ({ page }) => {
    const { client, project, row } = await weekRow(page, [{ duration: 3600 }]);
    await page.getByRole("button", { name: "Add Row" }).click();
    // Picking the project picks its client too.
    await page.locator("#add-row-project").selectOption({ label: project.title });
    await expect(page.locator("#add-row-client")).toContainText(client.organization);
    await page.getByRole("button", { name: "Add", exact: true }).click();
    await expect(page.getByText(/is already on this week's timesheet/)).toBeVisible();
    await expect(row).toHaveCount(1);
  });

  test("Escape cancels a cell's edit, and the next edit saves", async ({ page }) => {
    const { filled, entriesOf } = await weekRow(page, [{ duration: 3600 }]);
    await expect(filled).toHaveValue("1:00");
    await filled.fill("2:00");
    await filled.press("Escape");
    await expect(filled).not.toBeFocused();
    await expect(filled).toHaveValue("1:00");
    await filled.focus();
    await filled.blur();
    await page.waitForLoadState("networkidle");
    expect((await entriesOf()).map((e) => e.duration)).toEqual([3600]);
    await filled.fill("3:00");
    await filled.press("Enter");
    await expect(page.getByText(/^Updated .* to 3:00/)).toBeVisible();
    expect((await entriesOf()).map((e) => e.duration)).toEqual([10800]);
  });

  test("copying from a cell that sums several entries shows no error", async ({ page }) => {
    const { filled } = await weekRow(page, [{ duration: 3600 }, { duration: 1800 }]);
    await expect(filled).toHaveValue("1:30");
    await filled.click();
    await filled.press("ControlOrMeta+c");
    await filled.press("ControlOrMeta+a");
    await page.waitForTimeout(250);
    await expect(page.getByText(/This day has several entries/)).toHaveCount(0, { timeout: 1000 });
    await filled.press("2");
    await expect(page.getByText(/This day has several entries/)).toHaveCount(1);
  });
});

// Settings → Time Tracking → "Start and end times": an entry that runs past midnight shows its end
// as the next morning, and its edit form saves (audit bug 18).
test.describe("start and end times", () => {
  /** Logs an entry from 23:30 today and opens it in the edit form. */
  async function editFrom2330(page: Page, duration: number) {
    await page.route("**/api/business-profile", async (route) => {
      const res = await route.fetch();
      const body = await res.json();
      const profile = body.data ?? body;
      profile.timeEntryFormat = "startEnd";
      await route.fulfill({ response: res, json: body });
    });
    const note = uniq("Overnight deploy");
    const entry = await create(page, "timeEntries", {
      duration,
      billable: false,
      isLogged: true,
      note,
      startedAt: `${today()}T23:30:00`,
    });
    await page.goto("/time-tracking");
    const row = page.getByRole("row").filter({ hasText: note });
    await row.getByRole("button", { name: "Edit entry" }).click();
    await expect(page.getByLabel("Start", { exact: true })).toHaveValue("23:30");
    return async () =>
      (await api(page, "GET", `/api/resources/timeEntries/${entry.sourceId}`)).data;
  }

  test("an entry past midnight can be edited", async ({ page }) => {
    const stored = await editFrom2330(page, 3600);
    await expect(page.getByLabel("End", { exact: true })).toHaveValue("00:30");
    await expect(page.getByText(/^Ends .* \(1:00 total\)$/)).toBeVisible();
    await page.getByLabel("End", { exact: true }).fill("22:30");
    await expect(page.getByText(/^Ends .* \(23:00 total\)$/)).toBeVisible();
    await page.getByLabel("End", { exact: true }).fill("00:30");
    await page.getByLabel("Start", { exact: true }).fill("23:00");
    await expect(page.getByText(/^Ends .* \(1:30 total\)$/)).toBeVisible();
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByText("Time entry updated")).toBeVisible();
    const data = await stored();
    expect(data.duration).toBe(5400);
    expect(String(data.startedAt)).toMatch(/T23:00:00$/);
  });

  // Two times can't give the length of an entry of 24 hours or more: 23:30 plus 25 hours ends at
  // 00:30 too. An end before the start is refused there, not saved as an hour.
  for (const { hours, end, start } of [
    { hours: 25, end: "00:30", start: "23:00" },
    { hours: 24, end: "23:30", start: "23:45" },
  ])
    test(`a ${hours}-hour entry keeps its hours`, async ({ page }) => {
      const service = await create(page, "services", { title: uniq("Night shift") });
      const stored = await editFrom2330(page, hours * 3600);
      await expect(page.getByLabel("End", { exact: true })).toHaveValue(end);
      await expect(page.getByText(/^Ends /)).toHaveCount(0);
      await page.getByLabel("Start", { exact: true }).fill(start);
      await expect(page.getByText(/^Ends /)).toHaveCount(0);
      await page.getByRole("button", { name: "Save", exact: true }).click();
      await expect(page.getByText("The end time must be after the start time")).toBeVisible();
      expect((await stored()).duration).toBe(hours * 3600);

      // With its times as they were, a new note and service still save.
      const note = uniq("New note");
      await page.getByLabel("Start", { exact: true }).fill("23:30");
      await page.getByLabel("Note", { exact: true }).fill(note);
      await page.getByLabel("Service", { exact: true }).selectOption(String(service.sourceId));
      await page.getByRole("button", { name: "Save", exact: true }).click();
      await expect(page.getByText("Time entry updated")).toBeVisible();
      const data = await stored();
      expect(data).toMatchObject({
        note,
        serviceSourceId: service.sourceId,
        duration: hours * 3600,
      });
      expect(String(data.startedAt)).toMatch(/T23:30:00$/);
    });
});
