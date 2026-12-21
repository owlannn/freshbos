import { api, create, createClient, expect, test, today, uniq } from "./helpers";

async function hourlyProject(page: import("@playwright/test").Page) {
  const client = await createClient(page);
  const project = await create(page, "projects", {
    title: uniq("Durations"),
    clientSourceId: client.sourceId,
  });
  const durationsOf = async () =>
    (
      await api<{ data: Array<{ duration: number }> }>(
        page,
        "GET",
        `/api/resources/timeEntries?projectSourceId=${project.sourceId}`,
      )
    ).data
      .map((e) => e.duration)
      .sort((a, b) => a - b);
  return { client, project, durationsOf };
}

// The same seconds show the same minutes everywhere (audit bug 3). 0.78 h is saved as 47 minutes.
test("0.78 h shows as 0:47 on Time Tracking and 0h 47m on its project", async ({ page }) => {
  const { project } = await hourlyProject(page);
  const note = uniq("Decimal hours");
  await create(page, "timeEntries", {
    clientSourceId: project.clientSourceId,
    projectSourceId: project.sourceId,
    duration: 2808,
    billable: true,
    isLogged: true,
    note,
    startedAt: `${today()}T12:00:00`,
  });
  await page.goto("/time-tracking");
  await expect(page.getByRole("row").filter({ hasText: note })).toContainText("0:47");

  await page.goto(`/projects/${project.sourceId}`);
  await expect(page.getByRole("main")).toContainText("0h 47m");
  await expect(page.getByRole("main")).not.toContainText("0h 46m");
});

// A project's Log Time reads durations as Time Tracking does (audit bug 4), and says what's wrong
// with one it refuses (QA D1).
test("a project's Log Time takes 1h30m and 1:30:15, and refuses -1:90", async ({ page }) => {
  const { project, durationsOf } = await hourlyProject(page);
  await page.goto(`/projects/${project.sourceId}`);
  const logTime = async (value: string) => {
    await page.getByRole("button", { name: "Log Time" }).click();
    await page.getByLabel("Duration", { exact: true }).fill(value);
    await page.getByRole("button", { name: "Save", exact: true }).click();
  };

  await logTime("1h30m");
  await expect(page.getByText(`Logged 1h 30m to ${project.title}`)).toBeVisible();
  await expect.poll(durationsOf).toEqual([5400]);

  await logTime("1:30:15");
  await expect.poll(durationsOf).toEqual([5400, 5400]);

  await logTime("-1:90");
  await expect(page.getByText('"-1:90" is not a valid duration.')).toBeVisible();
  expect(await durationsOf()).toEqual([5400, 5400]);
});

test("Time Tracking says why it refuses a duration", async ({ page }) => {
  await page.goto("/time-tracking");
  await page.getByRole("button", { name: "New Entry" }).click();
  await page.getByLabel("Time (H:MM)").fill("1:2abc");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText('"1:2abc" is not a valid duration.')).toBeVisible();
  await page.getByLabel("Time (H:MM)").fill("0:00");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText("Enter a duration greater than zero (e.g. 1:30)")).toBeVisible();
});
