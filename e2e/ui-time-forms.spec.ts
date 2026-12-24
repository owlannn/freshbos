import type { Page } from "@playwright/test";
import { create, createClient, expect, test, today, uniq } from "./helpers";

const WIDTHS = [320, 390, 768, 1024, 1280];

// The forms ask for a team member once the business has two. Added for this page only: other specs
// share the business.
async function addSecondMember(page: Page) {
  await page.route("**/api/team-members", async (route) => {
    const res = await route.fetch();
    const body = await res.json();
    body.data.push({ userSourceId: "second-member", fullName: "Alex Example", role: "employee" });
    await route.fulfill({ response: res, json: body });
  });
}

/**
 * At every width: each field of the open time entry form is wide enough to read, nothing in the
 * form overlaps or sticks out of it, and the page doesn't scroll sideways.
 */
async function expectFormFits(page: Page, fields: string[]) {
  const save = page.getByRole("main").getByRole("button", { name: "Save", exact: true });
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: 900 });
    await expect(async () => {
      const form = await save.evaluate((button) => {
        const root = button.closest(".time-entry-fields")!;
        const edge = root.getBoundingClientRect();
        // A field counts as one box; the checkboxes and buttons stand on their own.
        const parts = [
          ...root.querySelectorAll<HTMLElement>(".field, label:not(.field label), button"),
        ]
          .filter((el) => el.classList.contains("field") || !el.closest(".field"))
          .map((el) => {
            const control = el.classList.contains("field")
              ? el.querySelector<HTMLElement>("input, select, textarea, button")!
              : el;
            const [box, inner] = [el.getBoundingClientRect(), control.getBoundingClientRect()];
            return {
              name: (el.querySelector("label") ?? el).textContent!.trim(),
              isField: el !== control,
              width: inner.width,
              left: Math.min(box.left, inner.left),
              right: Math.max(box.right, inner.right),
              top: Math.min(box.top, inner.top),
              bottom: Math.max(box.bottom, inner.bottom),
            };
          });
        const overlaps = parts.flatMap((a, i) =>
          parts
            .slice(i + 1)
            .filter(
              (b) =>
                Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1 &&
                Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1,
            )
            .map((b) => `${a.name} / ${b.name}`),
        );
        const doc = document.scrollingElement!;
        return {
          names: parts.filter((p) => p.isField).map((p) => p.name),
          narrow: parts
            .filter((p) => p.isField && p.width < 100)
            .map((p) => `${p.name}: ${Math.round(p.width)}px`),
          outside: parts
            .filter((p) => p.left < edge.left - 1 || p.right > edge.right + 1)
            .map((p) => p.name),
          overlaps,
          sideScroll: Math.max(0, doc.scrollWidth - doc.clientWidth - 1),
        };
      });
      expect(form, `the form at ${width}px`).toEqual({
        names: fields,
        narrow: [],
        outside: [],
        overlaps: [],
        sideScroll: 0,
      });
    }).toPass({ timeout: 10_000 });
  }
}

/** At 1280px the fields take two rows: Billable is right of the top one, Save and Cancel of the bottom one. */
async function expectButtonsBesideTwoRows(page: Page, topRight: string, bottomRight: string) {
  await page.setViewportSize({ width: 1280, height: 900 });
  const main = page.getByRole("main");
  await expect(async () => {
    const [top, bottom, billable, save, cancel] = await Promise.all(
      [
        main.getByLabel(topRight, { exact: true }),
        main.getByLabel(bottomRight, { exact: true }),
        main.getByText("Billable", { exact: true }),
        main.getByRole("button", { name: "Save", exact: true }),
        main.getByRole("button", { name: "Cancel", exact: true }),
      ].map(async (part) => {
        const box = (await part.boundingBox())!;
        return { left: box.x, right: box.x + box.width, middle: box.y + box.height / 2 };
      }),
    );
    expect(bottom.middle).toBeGreaterThan(top.middle + 30);
    expect(Math.abs(billable.middle - top.middle)).toBeLessThan(4);
    expect(Math.abs(save.middle - bottom.middle)).toBeLessThan(4);
    expect(Math.abs(cancel.middle - bottom.middle)).toBeLessThan(4);
    expect(billable.left).toBeGreaterThan(top.right);
    expect(save.left).toBeGreaterThan(bottom.right);
    expect(cancel.left).toBeGreaterThan(save.right);
  }).toPass({ timeout: 10_000 });
}

for (const format of ["duration", "startEnd"] as const) {
  test(`the time entry form fits phones and tablets (${format})`, async ({ page }) => {
    await addSecondMember(page);
    // Settings → Time Tracking, for this page only: other specs share the business.
    await page.route("**/api/business-profile", async (route) => {
      const res = await route.fetch();
      const body = await res.json();
      (body.data ?? body).timeEntryFormat = format;
      await route.fulfill({ response: res, json: body });
    });
    const time = format === "startEnd" ? ["Start", "End"] : ["Time (H:MM)"];
    const fields = ["Team Member", "Client", "Project", "Service", "Note"];
    const note = uniq("Narrow form");
    await create(page, "timeEntries", {
      duration: 3600,
      billable: true,
      isLogged: true,
      note,
      startedAt: `${today()}T12:00:00`,
    });

    await page.goto("/time-tracking");
    await page.getByRole("button", { name: "New Entry" }).click();
    await expect(page.getByLabel("Note", { exact: true })).toBeVisible();
    await expectFormFits(page, [...fields, ...time]);
    await expectButtonsBesideTwoRows(page, "Service", time.at(-1)!);

    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    await page.getByRole("row").filter({ hasText: note }).click();
    await expect(page.getByLabel("Note", { exact: true })).toHaveValue(note);
    await expectFormFits(page, [...fields, "Date", ...time]);
    await expectButtonsBesideTwoRows(page, "Service", time.at(-1)!);
  });
}

test("a project's New Time Entry form fits phones and tablets", async ({ page }) => {
  const client = await createClient(page);
  const project = await create(page, "projects", {
    title: uniq("Narrow project"),
    clientSourceId: client.sourceId,
    projectType: "hourly_rate",
    billingMethod: "project_rate",
    rateAmount: 90,
  });
  await addSecondMember(page);
  await page.goto(`/projects/${project.sourceId}`);
  await page.getByRole("button", { name: "New Time Entry" }).click();
  await expectFormFits(page, ["Team Member", "Date", "Service", "Note", "Duration"]);
  await expectButtonsBesideTwoRows(page, "Service", "Duration");
});

test("the Day header's columns keep a gap at 320px", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 900 });
  await page.goto("/time-tracking");
  const heading = page.getByText("Client / Project / Service / Note", { exact: true });
  await expect(heading).toBeVisible();
  const gaps = await heading.evaluate((el) => {
    // The text itself, not its column: a word too long for its column runs past it.
    const boxes = [...el.parentElement!.children].map((column) => {
      const range = document.createRange();
      range.selectNodeContents(column);
      return range.getBoundingClientRect();
    });
    return boxes.slice(1).map((box, i) => box.left - boxes[i].right);
  });
  expect(gaps).toHaveLength(2);
  for (const gap of gaps) expect(gap).toBeGreaterThanOrEqual(6);
});
