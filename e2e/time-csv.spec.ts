import { readFileSync } from "node:fs";
import { create, createClient, expect, test, today, uniq } from "./helpers";

test("the CSV export holds what the All view's filters match, on every page", async ({ page }) => {
  const client = await createClient(page);
  const [project, otherProject] = await Promise.all(
    ["Export", "Not exported"].map((title) =>
      create(page, "projects", {
        title: uniq(title),
        clientSourceId: client.sourceId,
        projectType: "hourly_rate",
      }),
    ),
  );
  const tag = uniq("csv");
  const entry = (label: string, changes: Record<string, unknown> = {}) =>
    create(page, "timeEntries", {
      clientSourceId: client.sourceId,
      projectSourceId: project.sourceId,
      note: `${tag} ${label}`,
      duration: 4560,
      billable: true,
      isLogged: true,
      startedAt: `${today()}T12:00:00`,
      ...changes,
    });
  // 31 matches: one more than a page. Then one entry that each filter leaves out.
  const matching = Array.from({ length: 31 }, (_, i) => `match ${i}`);
  for (const label of matching) await entry(label);
  await entry("other project", { projectSourceId: otherProject.sourceId });
  await entry("non-billable", { billable: false });
  await entry("older", { startedAt: `${today(-400)}T12:00:00` });
  await entry("", { note: uniq("not searched for") });

  const exported = async () => {
    const downloading = page.waitForEvent("download");
    await page.getByRole("button", { name: "More Actions" }).click();
    await page.getByRole("button", { name: "Export Time Entries (CSV)" }).click();
    return readFileSync(await (await downloading).path(), "utf-8");
  };
  const notesIn = (csv: string) =>
    [...csv.matchAll(new RegExp(`${tag} ([^,\\r\\n]+)`, "g"))].map((m) => m[1]).sort();

  await page.goto("/time-tracking");
  await page.getByRole("tab", { name: "All" }).click();
  await page.getByPlaceholder("Search note, client, or project").fill(tag);
  await page.getByRole("button", { name: "All Dates" }).click();
  await page.getByLabel("Date Range", { exact: true }).selectOption("thisYear");
  await page
    .getByRole("dialog", { name: "Filter by date range" })
    .getByRole("button", { name: "Apply" })
    .click();
  await page.getByRole("button", { name: "Advanced Search" }).click();
  await page.getByLabel("Billing Status").selectOption("Unbilled");
  await page.getByLabel("Project", { exact: true }).selectOption(project.sourceId);
  await page.getByRole("button", { name: "Apply" }).click();
  // 31 × 1:16 (76 whole minutes, saved as 4560s).
  await expect(page.getByText("Total Unbilled: 39:16")).toBeVisible();
  const csv = await exported();
  expect(notesIn(csv)).toEqual([...matching].sort());
  expect(csv.trim().split("\n")).toHaveLength(32);
  // Hours to 4 decimals, as in the Time Entry Details CSV.
  expect(csv).toContain(",1.2667,");
  await expect(page.getByText("Exported 31 time entries to CSV")).toBeVisible();

  // The other views have no filters of their own: they export everything, as before.
  await page.getByRole("tab", { name: "Day" }).click();
  expect(notesIn(await exported())).toEqual(
    [...matching, "non-billable", "older", "other project"].sort(),
  );
});
