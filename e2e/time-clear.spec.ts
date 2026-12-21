import { create, createClient, expect, test, today, uniq } from "./helpers";

test("No project and No service in the Day form take them off the entry", async ({ page }) => {
  const client = await createClient(page);
  const project = await create(page, "projects", {
    title: uniq("Taken off"),
    clientSourceId: client.sourceId,
    projectType: "hourly_rate",
  });
  const service = await create(page, "services", { name: uniq("Taken off") });
  const note = uniq("Clear the project");
  await create(page, "timeEntries", {
    clientSourceId: client.sourceId,
    projectSourceId: project.sourceId,
    serviceSourceId: service.sourceId,
    duration: 3600,
    billable: true,
    isLogged: true,
    note,
    startedAt: `${today()}T12:00:00`,
  });
  await page.goto("/time-tracking");
  const row = page.getByRole("row").filter({ hasText: note });
  await expect(row).toContainText(project.title);
  await row.click();
  await page.getByLabel("Project", { exact: true }).selectOption("");
  await page.getByLabel("Service", { exact: true }).selectOption("");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText("Time entry updated")).toBeVisible();
  await expect(row).toContainText(`${client.organization} — No project`);
  await expect(row).toContainText("No service");
});
