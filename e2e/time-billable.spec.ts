import { create, createClient, expect, test, today, uniq } from "./helpers";

// Billable follows the client and project until someone sets it by hand; then it stays as they set it.
test("Billable set by hand stays when the client or project changes", async ({ page }) => {
  const [first, second] = [await createClient(page), await createClient(page)];
  const flat = await create(page, "projects", {
    title: uniq("Flat rate"),
    clientSourceId: first.sourceId,
    projectType: "fixed_price",
  });
  const note = uniq("By hand");
  await create(page, "timeEntries", {
    clientSourceId: first.sourceId,
    duration: 3600,
    billable: true,
    isLogged: true,
    note,
    startedAt: `${today()}T12:00:00`,
  });
  await page.goto("/time-tracking");
  const billable = page.getByLabel("Billable", { exact: true });
  const pick = async (name: string) => {
    await page.locator("#time-entry-client").click();
    await page.getByRole("combobox", { name: "Search clients" }).fill(name);
    await page.getByRole("option", { name }).click();
  };

  // Untouched, it follows the default: internal time is not billable, a client's is, flat-rate isn't.
  await page.getByRole("button", { name: "New Entry" }).first().click();
  await expect(billable).not.toBeChecked();
  await pick(first.organization);
  await expect(billable).toBeChecked();
  await page.getByLabel("Project", { exact: true }).selectOption(flat.sourceId);
  await expect(billable).not.toBeChecked();
  await page.getByLabel("Project", { exact: true }).selectOption("");
  await expect(billable).toBeChecked();

  // Unchecked by hand, it stays unchecked.
  await billable.uncheck();
  await pick(second.organization);
  await expect(billable).not.toBeChecked();
  await pick(first.organization);
  await expect(billable).not.toBeChecked();
  // Checked by hand, it stays checked too.
  await billable.check();
  await page.getByLabel("Project", { exact: true }).selectOption(flat.sourceId);
  await expect(billable).toBeChecked();

  // The next entry starts over: its Billable follows the client again.
  await billable.uncheck();
  await page.getByLabel("Time (H:MM)").fill("0:10");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText(/^Logged 0:10 on/)).toBeVisible();
  await page.getByRole("button", { name: "New Entry" }).first().click();
  await pick(second.organization);
  await expect(billable).toBeChecked();

  // Editing an entry: the same.
  await page
    .getByRole("row")
    .filter({ hasText: note })
    .getByRole("button", { name: "Edit" })
    .click();
  await expect(billable).toBeChecked();
  await billable.uncheck();
  await pick(second.organization);
  await expect(billable).not.toBeChecked();
});

// A Month cell's breakdown adds up to its total: Non-Billable time has its own line.
test("a Month cell lists Non-Billable time beside Billed and Unbilled", async ({ page }) => {
  // A day of its own (each retry too), months back, so no other time is in the cell.
  const dayNum = 15 + test.info().retry;
  const day = `${today(-200).slice(0, 7)}-${dayNum}`;
  const entry = (duration: number, extra: Record<string, unknown> = {}) =>
    create(page, "timeEntries", {
      duration,
      billable: true,
      isLogged: true,
      startedAt: `${day}T12:00:00`,
      ...extra,
    });
  await entry(60);
  await entry(1800, { billed: true });
  await entry(3240, { billable: false });
  await page.goto("/time-tracking");
  await page.getByRole("tab", { name: "Month" }).click();
  const heading = new Date(`${day}T12:00:00`).toLocaleDateString("en-US", {
    month: "long",
    year: "numeric",
  });
  while (!(await page.getByText(heading, { exact: true }).isVisible()))
    await page.getByRole("button", { name: "Previous period" }).click();
  const cell = page.getByRole("button").filter({ hasText: new RegExp(`^${dayNum}`) });
  await expect(cell).toContainText("1:25");
  await expect(cell).toContainText("Billed: 0:30");
  await expect(cell).toContainText("Unbilled: 0:01");
  await expect(cell).toContainText("Non-Billable: 0:54");
});
