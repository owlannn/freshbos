import { api, create, createClient, expect, test, today, uniq } from "./helpers";
import type { Locator } from "@playwright/test";

test("time entry, Generate Invoice review, then the invoice", async ({ page }) => {
  const client = await createClient(page);
  const project = await create(page, "projects", {
    title: uniq("Website redesign"),
    clientSourceId: client.sourceId,
    projectType: "hourly_rate",
    billingMethod: "project_rate",
    rateAmount: 90,
  });

  await page.goto("/time-tracking");
  await page.getByRole("button", { name: "New Entry" }).click();
  // The client picker searches clients on the server as you type (#492).
  await page.getByRole("combobox", { name: "Client", exact: true }).click();
  await page.getByRole("combobox", { name: "Search clients" }).fill(client.organization);
  await page.getByRole("option").filter({ hasText: client.organization }).first().click();
  await page.getByLabel("Project", { exact: true }).selectOption({ label: project.title });
  const note = uniq("Homepage wireframes");
  await page.getByLabel("Note", { exact: true }).fill(note);
  await page.getByLabel("Time (H:MM)").fill("2:30");
  await page.getByRole("checkbox", { name: "Billable" }).check();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  const entry = page.getByRole("row").filter({ hasText: note });
  await expect(entry).toContainText(/2:30\s*Unbilled/);

  await page.getByRole("button", { name: "Generate Invoice" }).first().click();
  const chooser = page.getByRole("dialog", { name: "Generate Invoice: Choose a Client" });
  await expect(chooser.getByRole("radiogroup", { name: "Client" })).toBeVisible();
  // The search box shows once there are many clients (a full run makes plenty).
  const search = chooser.getByRole("searchbox", { name: "Search clients" });
  if (await search.isVisible()) await search.fill(client.organization);
  await chooser.getByRole("radio", { name: `${client.organization} 2h 30m · $225.00` }).check();
  await chooser.getByRole("button", { name: "Continue" }).click();
  const review = page.getByRole("dialog", {
    name: `Review Unbilled Time for ${client.organization}`,
  });
  await expect(
    review.getByRole("checkbox", { name: `${project.title} 2h 30m · $225.00` }),
  ).toBeChecked();
  await expect(review).toContainText(`${note} (2.5 h × $90.00, project rate)`);
  await expect(review).toContainText(/Invoice Total:\s*\$225\.00/);
  await review.getByRole("button", { name: "Create Draft Invoice" }).click();

  await expect(page).toHaveURL(/\/invoices\/\d+/);
  await expect(page.getByRole("main")).toContainText(client.organization);
  await expect(page.getByRole("main")).toContainText("$225.00");
  const id = /\/invoices\/(\d+)/.exec(page.url())![1];
  const { data: invoice } = await api(page, "GET", `/api/resources/invoices/${id}`);
  expect(invoice).toMatchObject({
    clientSourceId: client.sourceId,
    amount: "225.00",
    status: "draft",
  });

  // The time is billed now, so it isn't offered again.
  await page.goto("/time-tracking");
  const billed = page.getByRole("row").filter({ hasText: note });
  await expect(billed).toContainText(/Billed/);
  await expect(billed).not.toContainText(/Unbilled/);
});

// A note with no spaces (a long link) wraps instead of pushing the time and the row's buttons off
// the screen, and a note's line breaks show, in every view that lists notes.
test("a long note wraps and keeps its line breaks in Day, Month, All and Time Entry Details", async ({
  page,
}) => {
  // Tall enough for Month's day panel under the calendar, so nothing needs scrolling into view.
  await page.setViewportSize({ width: 1440, height: 1800 });
  const tag = uniq("Spec");
  await create(page, "timeEntries", {
    duration: 3600,
    billable: false,
    isLogged: true,
    note: `${tag} https://example.com/${"a1b2c3d4".repeat(40)}\nSecond line`,
    startedAt: `${today()}T12:00:00`,
  });
  const fits = async (row: Locator, last: Locator) => {
    await expect(last).toBeVisible();
    // Scroll vertically to the row (keeping scrollX at 0) so rows added by sibling specs cannot
    // push it below the fold, while horizontal overflow still fails toBeInViewport.
    await row.evaluate((el) => {
      const rect = el.getBoundingClientRect();
      window.scrollTo(0, Math.max(0, window.scrollY + rect.top - 200));
    });
    await expect(last).toBeInViewport({ ratio: 1 });
    expect(await row.getByText(tag).innerText()).toContain("\nSecond line");
  };

  await page.goto("/time-tracking");
  const day = page.getByRole("row").filter({ hasText: tag });
  await fits(day, day.getByRole("button", { name: "Delete entry" }));

  await page.getByRole("tab", { name: "Month" }).click();
  const month = page.getByRole("row").filter({ hasText: tag });
  await fits(month, month.getByRole("cell").last());

  await page.getByRole("tab", { name: "All" }).click();
  await page.getByPlaceholder("Search note, client, or project").fill(tag);
  const all = page.getByRole("row").filter({ hasText: tag });
  await fits(all, all.getByRole("cell").last());

  // The report may be wider than the screen (it scrolls sideways); the note's own cell still fits.
  await page.goto("/reports/time-entry-details");
  const report = page.getByRole("row").filter({ hasText: tag });
  await fits(report, report.getByText(tag));
});

// The note grows as you type, like FreshBooks': Shift+Enter starts a new line and Enter still adds
// none, in the entry form and the timer.
test("the entry form's and the timer's notes take Shift+Enter for a new line", async ({ page }) => {
  const typeTwoLines = async (note: Locator) => {
    const before = (await note.boundingBox())!.height;
    await note.pressSequentially("First line");
    await note.press("Shift+Enter");
    await note.pressSequentially("Second line");
    await note.press("Enter");
    await expect(note).toHaveValue("First line\nSecond line");
    expect((await note.boundingBox())!.height).toBeGreaterThan(before);
  };

  await page.goto("/time-tracking");
  await page.getByRole("button", { name: "New Entry" }).click();
  await typeTwoLines(page.getByLabel("Note", { exact: true }));
  await page.getByLabel("Time (H:MM)").fill("0:45");
  const saved = page.waitForResponse(
    (r) => r.request().method() === "POST" && r.url().endsWith("/api/resources/timeEntries"),
  );
  await page.getByRole("button", { name: "Save", exact: true }).click();
  expect((await (await saved).json()).data.note).toBe("First line\nSecond line");

  await page.goto("/timer");
  await typeTwoLines(page.getByLabel("Note", { exact: true }));
});

// Browsers without CSS field-sizing: content (Firefox < 152, Safari < 26.2) still need the note
// field to grow as lines are added or when editing an existing multi-line note.
test("the note field grows without CSS field-sizing support", async ({ page }) => {
  await page.addInitScript(() => {
    const orig = CSS.supports.bind(CSS);
    CSS.supports = ((a: string, b?: string) =>
      a.includes("field-sizing")
        ? false
        : b === undefined
          ? orig(a)
          : orig(a, b)) as typeof CSS.supports;
  });
  const tag = uniq("Fallback");
  await create(page, "timeEntries", {
    duration: 3600,
    billable: false,
    isLogged: true,
    note: `${tag}\nSecond line\nThird line`,
    startedAt: `${today()}T12:00:00`,
  });
  await page.goto("/time-tracking");
  await page.addStyleTag({
    content: ".field textarea.note-input { field-sizing: initial !important; }",
  });

  await page.getByRole("button", { name: "New Entry" }).click();
  const note = page.getByLabel("Note", { exact: true });
  const before = (await note.boundingBox())!.height;
  await note.pressSequentially("First line");
  await note.press("Shift+Enter");
  await note.pressSequentially("Second line");
  await expect.poll(async () => (await note.boundingBox())!.height).toBeGreaterThan(before);
  await page.getByRole("button", { name: "Cancel", exact: true }).click();

  await page.getByRole("row").filter({ hasText: tag }).click();
  const editNote = page.getByLabel("Note", { exact: true });
  await expect(editNote).toHaveValue(`${tag}\nSecond line\nThird line`);
  await expect.poll(async () => (await editNote.boundingBox())!.height).toBeGreaterThan(before);
});

// Safari can emit Enter confirming an IME candidate with isComposing === false and keyCode === 229.
test("the note field leaves Enter alone during IME composition (keyCode 229)", async ({ page }) => {
  await page.goto("/time-tracking");
  await page.getByRole("button", { name: "New Entry" }).click();
  const note = page.getByLabel("Note", { exact: true });
  const result = await note.evaluate((el) => {
    const ime = new KeyboardEvent("keydown", {
      key: "Enter",
      keyCode: 229,
      bubbles: true,
      cancelable: true,
    });
    const plain = new KeyboardEvent("keydown", {
      key: "Enter",
      keyCode: 13,
      bubbles: true,
      cancelable: true,
    });
    el.dispatchEvent(ime);
    el.dispatchEvent(plain);
    return { imePrevented: ime.defaultPrevented, plainPrevented: plain.defaultPrevented };
  });
  expect(result).toEqual({ imePrevented: false, plainPrevented: true });
});

// Project and Client Time Tracking tabs also render time entry notes via StackedCell.
test("a long note wraps and keeps its line breaks on Project and Client Time Tracking tabs", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 1200 });
  const client = await createClient(page);
  const project = await create(page, "projects", {
    title: uniq("Site"),
    clientSourceId: client.sourceId,
    projectType: "hourly_rate",
  });
  const tag = uniq("TabNote");
  await create(page, "timeEntries", {
    clientSourceId: client.sourceId,
    projectSourceId: project.sourceId,
    duration: 3600,
    billable: false,
    isLogged: true,
    note: `${tag} https://example.com/${"a1b2c3d4".repeat(40)}\nSecond line`,
    startedAt: `${today()}T12:00:00`,
  });
  const check = async (url: string, tabName?: string) => {
    await page.goto(url);
    if (tabName) await page.getByRole("tab", { name: tabName }).click();
    const row = page.getByRole("row").filter({ hasText: tag });
    await expect(row.getByRole("cell").last()).toBeInViewport({ ratio: 1 });
    expect(await row.getByText(tag).innerText()).toContain("\nSecond line");
  };
  await check(`/projects/${project.sourceId}`);
  await check(`/clients/${client.sourceId}`, "Time Tracking");
});

// When the calendar views' entries fail to load, Day and Week say so with Retry instead of an empty
// day and 0:00 totals, like the All tab (#540).
test("Day, Week and Month views show a failed load with Retry", async ({ page }) => {
  let fail = true;
  await page.route(/\/api\/time-entries\/list\?.*window=1/, (route) =>
    fail
      ? route.fulfill({
          status: 500,
          contentType: "application/json",
          body: JSON.stringify({ error: "Internal error" }),
        })
      : route.fallback(),
  );
  await page.goto("/time-tracking");
  const failed = page.getByRole("alert").filter({ hasText: "Couldn't load time entries." });
  // While the 500 is retried, the day says it's loading, not "No time logged" and 0:00 (#660).
  await expect(page.getByText("Loading…").first()).toBeVisible();
  await expect(page.getByText(/No time logged on/)).toHaveCount(0);
  await expect(page.getByText(/Daily Total: \d+:\d\d/)).toHaveCount(0);
  // A 500 is retried twice before the query fails.
  await expect(failed).toBeVisible({ timeout: 20_000 });
  await expect(page.getByText(/No time logged on/)).toHaveCount(0);
  await expect(page.getByText("Daily Total: —")).toBeVisible();

  await page.getByRole("tab", { name: "Week" }).click();
  await expect(failed).toBeVisible();
  await expect(page.getByText(/No time logged this week/)).toHaveCount(0);

  // Month's day panel: no 0:00 total and no "No entries logged" line.
  await page.getByRole("tab", { name: "Month" }).click();
  await expect(page.getByRole("heading", { name: /^Entries for .*\(—\)$/ })).toBeVisible();
  await expect(page.getByText(/No entries logged on/)).toHaveCount(0);

  fail = false;
  await failed.getByRole("button", { name: "Retry" }).click();
  await expect(failed).toHaveCount(0);
  await page.getByRole("tab", { name: "Day" }).click();
  await expect(page.getByText(/Daily Total: \d+:\d\d/)).toBeVisible();
});

// A window that hasn't loaded yet, while its load is retried, says it's loading: not the previous
// window's entries standing in as an empty day (#660).
test("going to a window that hasn't loaded shows Loading while it's retried", async ({ page }) => {
  let fail = false;
  await page.route(/\/api\/time-entries\/list\?.*window=1/, (route) =>
    fail
      ? route.fulfill({
          status: 500,
          contentType: "application/json",
          body: JSON.stringify({ error: "Internal error" }),
        })
      : route.fallback(),
  );
  await page.goto("/time-tracking");
  await expect(page.getByText(/Daily Total: \d+:\d\d/)).toBeVisible();
  fail = true;
  await page.getByRole("tab", { name: "Month" }).click();
  for (let i = 0; i < 3; i++) await page.getByRole("button", { name: "Previous period" }).click();
  await page.getByRole("tab", { name: "Day" }).click();
  await expect(page.getByText("Loading…").first()).toBeVisible();
  await expect(page.getByText(/No time logged on/)).toHaveCount(0);
  await expect(page.getByText(/Daily Total: \d+:\d\d/)).toHaveCount(0);
  await expect(
    page.getByRole("alert").filter({ hasText: "Couldn't load time entries." }),
  ).toBeVisible({ timeout: 20_000 });
});

// At 390px the Week view's load error and Retry sit outside the wide week table, in full (#660).
test.describe("on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

  test("Week shows a failed load with Retry in full", async ({ page }) => {
    await page.route(/\/api\/time-entries\/list\?.*window=1/, (route) =>
      route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({ error: "Internal error" }),
      }),
    );
    await page.goto("/time-tracking");
    await page.getByRole("tab", { name: "Week" }).click();
    const failed = page.getByRole("alert").filter({ hasText: "Couldn't load time entries." });
    await expect(failed).toBeVisible({ timeout: 20_000 });
    // Not inside the week table, which is wider than the screen and scrolls sideways.
    await expect(page.locator("table").getByRole("alert")).toHaveCount(0);
    const retry = failed.getByRole("button", { name: "Retry" });
    await retry.scrollIntoViewIfNeeded();
    await expect(retry).toBeInViewport({ ratio: 1 });
    const box = await retry.boundingBox();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(390);
  });

  test("All's date range opens on screen", async ({ page }) => {
    await page.goto("/time-tracking");
    await page.getByRole("tab", { name: "All" }).click();
    await page.getByRole("button", { name: /All Dates/ }).click();
    await expect(page.getByRole("dialog", { name: "Filter by date range" })).toBeInViewport({
      ratio: 1,
    });
  });
});

test("pending timer Add ignores a second Enter and recovers after failure", async ({ page }) => {
  await page.goto("/timer");
  await page.getByLabel("Project", { exact: true }).selectOption({ label: "+ New Project" });
  const name = page.getByLabel("New project name");
  const add = page.getByRole("button", { name: "Add", exact: true });
  await name.fill(uniq("Planning"));
  let posts = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/api/resources/projects", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    posts++;
    if (posts > 1) return route.continue();
    await gate;
    await route.fulfill({ status: 500, json: { error: "Unavailable" } });
  });
  await name.press("Enter");
  await name.press("Enter");
  await expect.poll(() => posts).toBe(1);
  await expect(add).toBeDisabled();
  release();
  await expect(add).toBeEnabled();
  await add.click();
  await expect(name).toBeHidden();
  expect(posts).toBe(2);
});

test("invoiced time entry lets you edit service and note while locking billed fields", async ({
  page,
}) => {
  const client = await createClient(page);
  const project = await create(page, "projects", {
    title: uniq("Billed edit project"),
    clientSourceId: client.sourceId,
    projectType: "hourly_rate",
    billingMethod: "project_rate",
    rateAmount: 100,
  });
  const svc1 = await create(page, "services", { name: uniq("Initial svc") });
  const svc2 = await create(page, "services", { name: uniq("Updated svc") });
  const note = uniq("Before billing note");
  const entry = await create(page, "timeEntries", {
    clientSourceId: client.sourceId,
    projectSourceId: project.sourceId,
    serviceSourceId: svc1.sourceId,
    note,
    duration: 3600,
    billable: true,
    billed: false,
    isLogged: true,
    startedAt: `${new Date().toISOString().slice(0, 10)}T12:00:00`,
  });
  const invoice = (
    await api(
      page,
      "POST",
      `/api/resources/timeEntries/${entry.sourceId}/actions/generate_invoice`,
      {},
    )
  ).data;

  await page.goto("/time-tracking");
  const row = page.getByRole("row").filter({ hasText: note });
  await expect(row).toContainText("Billed");
  await row.click();

  const notice = page.getByText(/remove the time from its invoice, edit it, and add it back/i);
  await expect(notice).toBeVisible();
  // An invoice's id isn't its number (a FreshBooks import keeps FreshBooks' ids).
  await expect(notice).not.toContainText(`#${invoice.sourceId}`);
  await expect(page.getByLabel("Client", { exact: true })).toBeDisabled();
  await expect(page.getByLabel("Project", { exact: true })).toBeDisabled();
  await expect(page.getByLabel("Time (H:MM)")).toBeDisabled();
  await expect(page.getByRole("checkbox", { name: "Billable" })).toBeDisabled();
  await expect(page.getByLabel("Date", { exact: true })).toBeDisabled();
  await expect(page.getByLabel("Service", { exact: true })).toBeEnabled();
  await expect(page.getByLabel("Note", { exact: true })).toBeEnabled();

  const updatedNote = uniq("After billing note");
  await page.getByLabel("Service", { exact: true }).selectOption(svc2.sourceId);
  await page.getByLabel("Note", { exact: true }).fill(updatedNote);
  await page.getByRole("button", { name: "Save", exact: true }).click();

  const updatedRow = page.getByRole("row").filter({ hasText: updatedNote });
  await expect(updatedRow).toContainText(svc2.name);
  await expect(updatedRow).toContainText(/1:00\s*Billed/);

  // The Week view doesn't take new hours for billed time either.
  await page.getByRole("tab", { name: "Week" }).click();
  const weekRow = page.getByRole("row").filter({ hasText: client.organization });
  await expect(weekRow.locator("input")).toHaveCount(7);
  const day = await weekRow
    .locator("input")
    .evaluateAll((cells) => cells.findIndex((c) => (c as HTMLInputElement).value === "1:00"));
  await expect(weekRow.locator("input").nth(day)).not.toBeEditable();
});

test("a Week cell the server refuses shows its saved hours again", async ({ page }) => {
  const client = await createClient(page);
  const entry = await create(page, "timeEntries", {
    clientSourceId: client.sourceId,
    duration: 3600,
    billable: true,
    isLogged: true,
    startedAt: `${new Date().toISOString().slice(0, 10)}T12:00:00`,
  });
  // A refusal the page can't foresee (a retainer period billed since, a member who left…).
  await page.route(`**/api/resources/timeEntries/${entry.sourceId}`, (route) =>
    route.request().method() === "PUT"
      ? route.fulfill({ status: 409, json: { ok: false, error: "Refused for the test." } })
      : route.fallback(),
  );
  await page.goto("/time-tracking");
  await page.getByRole("tab", { name: "Week" }).click();
  const weekRow = page.getByRole("row").filter({ hasText: client.organization });
  await expect(weekRow.locator("input")).toHaveCount(7);
  const day = await weekRow
    .locator("input")
    .evaluateAll((cells) => cells.findIndex((c) => (c as HTMLInputElement).value === "1:00"));
  const cell = weekRow.locator("input").nth(day);
  await cell.fill("2:00");
  await cell.press("Tab");
  await expect(page.getByText(/Could not save time: Refused for the test/)).toBeVisible();
  await expect(cell).toHaveValue("1:00");
});

test("All view shows wide rows, date range filter, and full-match unbilled total", async ({
  page,
}) => {
  const client = await createClient(page);
  const project = await create(page, "projects", {
    title: uniq("All view redesign"),
    clientSourceId: client.sourceId,
    projectType: "hourly_rate",
    billingMethod: "project_rate",
    rateAmount: 100,
  });
  const svc = await create(page, "services", { name: uniq("Design") });
  const tag = uniq("allview");
  // Two unbilled entries this month (2:00 + 1:30 = 3:30) plus one older month (4:00) and one
  // non-billable this month (1:00). Total unbilled = 7:30; this month = 3:30.
  const now = new Date();
  const thisMonth = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
  const prev = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 15));
  const lastMonth = `${prev.getUTCFullYear()}-${String(prev.getUTCMonth() + 1).padStart(2, "0")}`;
  for (const [date, duration, billable, label] of [
    [`${thisMonth}-10`, 7200, true, `${tag} recent A`],
    [`${thisMonth}-11`, 5400, true, `${tag} recent B`],
    [`${thisMonth}-12`, 3600, false, `${tag} internal`],
    [`${lastMonth}-15`, 14400, true, `${tag} older`],
  ] as const) {
    await create(page, "timeEntries", {
      clientSourceId: client.sourceId,
      projectSourceId: project.sourceId,
      serviceSourceId: svc.sourceId,
      note: label,
      duration,
      billable,
      billed: false,
      isLogged: true,
      startedAt: `${date}T12:00:00`,
    });
  }

  await page.goto("/time-tracking");
  await page.getByRole("tab", { name: "All" }).click();

  // Wide single column combines Client / Project / Service / Note (3 data columns + checkbox).
  await expect(
    page.getByRole("columnheader", { name: /Client \/ Project \/ Service \/ Note/ }),
  ).toBeVisible();
  await expect(page.locator("table.ui-table thead th")).toHaveCount(4);

  // Search narrows both rows and the server-computed unbilled total.
  await page.getByPlaceholder("Search note, client, or project").fill(tag);
  await expect(page.getByText("Total Unbilled: 7:30")).toBeVisible();
  const row = page.getByRole("row").filter({ hasText: `${tag} recent A` });
  await expect(row).toContainText(client.organization);
  await expect(row).toContainText(project.title);
  await expect(row).toContainText(svc.name);

  // Date range button beside Search filters by last month preset and updates the unbilled total.
  await page.getByRole("button", { name: /All Dates/ }).click();
  await page.getByLabel("Date Range", { exact: true }).selectOption("lastMonth");
  await page
    .getByRole("dialog", { name: "Filter by date range" })
    .getByRole("button", { name: "Apply" })
    .click();
  await expect(page.getByText("Total Unbilled: 4:00")).toBeVisible();
  await expect(page.getByRole("row").filter({ hasText: `${tag} older` })).toBeVisible();
  await expect(page.getByRole("row").filter({ hasText: `${tag} recent A` })).toHaveCount(0);

  // Switch to this month preset: non-billable entry is excluded from Total Unbilled.
  await page.getByRole("button", { name: /Last Month/ }).click();
  await page.getByLabel("Date Range", { exact: true }).selectOption("thisMonth");
  await page
    .getByRole("dialog", { name: "Filter by date range" })
    .getByRole("button", { name: "Apply" })
    .click();
  await expect(page.getByText("Total Unbilled: 3:30")).toBeVisible();
  await expect(page.getByRole("row").filter({ hasText: `${tag} recent B` })).toBeVisible();
  await expect(page.getByRole("row").filter({ hasText: `${tag} older` })).toHaveCount(0);

  // Sorting keeps working.
  await page.getByRole("button", { name: /^Time/ }).click();
  await expect(page.getByRole("columnheader", { name: /^Time/ })).toHaveAttribute(
    "aria-sort",
    /ascending|descending/,
  );

  // Status filter works together with date range and updates Total Unbilled.
  await page.getByRole("button", { name: "Advanced Search" }).click();
  await page.getByLabel("Billing Status").selectOption("Non-Billable");
  await page.getByRole("button", { name: "Apply" }).click();
  await expect(page.getByText("Total Unbilled: 0:00")).toBeVisible();
  await expect(page.getByRole("row").filter({ hasText: `${tag} internal` })).toBeVisible();
});
