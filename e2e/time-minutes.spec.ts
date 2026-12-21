import { api, create, createClient, expect, test, today, uniq } from "./helpers";

// Time is saved in whole minutes, so the Week view's cells add up to the row's total (audit bug 2):
// .78 is 46.8 minutes and .33 is 19.8, and with those seconds kept the total under 0:47, 0:20, 0:20
// and 0:20 said 1:46.
test("decimal hours add up to the row's total in the Week view", async ({ page }) => {
  const client = await createClient(page);
  const project = await create(page, "projects", {
    title: uniq("Whole minutes"),
    clientSourceId: client.sourceId,
  });
  await create(page, "timeEntries", {
    clientSourceId: client.sourceId,
    projectSourceId: project.sourceId,
    duration: 2808,
    billable: true,
    isLogged: true,
    startedAt: `${today()}T12:00:00`,
  });
  await page.goto("/time-tracking");
  await page.getByRole("tab", { name: "Week" }).click();
  const row = page.getByRole("row").filter({ hasText: project.title });
  const cells = row.getByRole("textbox");
  await expect(cells).toHaveCount(7);
  const valuesOf = () =>
    cells.evaluateAll((els) => els.map((el) => (el as HTMLInputElement).value).filter(Boolean));
  await expect.poll(valuesOf).toEqual(["0:47"]);

  for (let logged = 2; logged <= 4; logged++) {
    const values = await cells.evaluateAll((els) =>
      els.map((el) => (el as HTMLInputElement).value),
    );
    const empty = cells.nth(values.indexOf(""));
    await empty.fill(".33");
    await empty.press("Enter");
    // Wait for the saved whole-minute value, not just non-empty length (which matches the unsaved ".33" draft).
    await expect(empty).toHaveValue("0:20");
    await expect.poll(async () => (await valuesOf()).length).toBe(logged);
  }

  await expect
    .poll(async () => (await valuesOf()).sort())
    .toEqual(["0:20", "0:20", "0:20", "0:47"]);
  await expect(row).toContainText("1:47");
  const { data } = await api<{ data: Array<{ duration: number }> }>(
    page,
    "GET",
    `/api/resources/timeEntries?projectSourceId=${project.sourceId}`,
  );
  expect(data.map((e) => e.duration).sort((a, b) => a - b)).toEqual([1200, 1200, 1200, 2820]);
});
