import { api, create, createClient, expect, pickClient, test } from "./helpers";

test("going from one template straight to another from the bell, then saving", async ({ page }) => {
  const client = await createClient(page);
  const template = (name: string) =>
    create(page, "recurringProfiles", {
      clientSourceId: client.sourceId,
      frequency: "m",
      nextDate: "2099-01-01",
      lines: [{ name, qty: 1, unitCost: 100 }],
    });
  const items = [await template("First retainer"), await template("Second retainer")].map(
    ({ sourceId }, i) => ({
      id: `template-${i}`,
      title: `Template ${i + 1} couldn't create its invoice`,
      message: "",
      read: true,
      createdAt: new Date().toISOString(),
      linkUrl: `/recurring-templates/${sourceId}/edit`,
    }),
  );
  await page.route(/\/api\/notifications(\?.*)?$/, (route) =>
    route.fulfill({ json: { data: items, unreadCount: 0, unseenCount: 0 } }),
  );
  const open = async (title: string) => {
    await page.getByRole("button", { name: /^Notifications/ }).click();
    await page.locator(".notif-item").filter({ hasText: title }).click();
  };
  const item = page.getByRole("combobox", { name: "Item name" });

  await page.goto("/");
  await open("Template 1");
  await expect(item).toHaveValue("First retainer");
  await open("Template 2");
  await expect(item).toHaveValue("Second retainer");
  await page.getByRole("textbox", { name: "Rate" }).fill("250");
  const saved = page.waitForResponse(
    (r) => r.url().includes("/api/resources/recurringProfiles/") && r.request().method() === "PUT",
  );
  await page.getByRole("button", { name: "Save Recurring Template" }).click();
  const res = await saved;
  expect(res.url()).toContain(`/${items[1].linkUrl.split("/")[2]}`);
  expect(res.status(), `saving the second template answered ${res.status()}`).toBe(200);
});

test("recurring template: create, pause and resume", async ({ page }) => {
  const client = await createClient(page);

  await page.goto("/recurring-templates/new");
  await pickClient(page, client.organization);
  await page.getByRole("combobox", { name: "Item name" }).fill("Monthly retainer");
  await page.getByRole("textbox", { name: "Rate" }).fill("750");
  await page.getByRole("radio", { name: "Save it as a draft for me to review and send" }).check();
  await expect(page.getByRole("main")).toContainText("$750.00");
  await page.getByRole("button", { name: "Save Recurring Template" }).click();
  // Its issue date is today, so the first invoice is made right away, as a draft.
  await expect(page.getByText("Generated a draft invoice from the template.")).toBeVisible();
  await expect(page.getByRole("main")).toContainText("This invoice is currently in draft.");
  await expect(page.getByRole("main")).toContainText(client.organization);

  await page.goto("/recurring-templates");
  await expect(page.getByRole("main")).toContainText(
    "active monthly recurring revenue (before tax)",
  );
  const row = page.getByRole("row").filter({ hasText: client.organization });
  await expect(row).toContainText(/Monthly/);
  await expect(row).toContainText(/\$750\.00 USD\s*Active/);

  const templateStatus = async () => {
    const { data } = await api(page, "GET", "/api/resources/recurringProfiles");
    return data.find((t: any) => t.clientSourceId === client.sourceId)?.status;
  };

  await row.hover();
  await row.getByRole("button", { name: "More Actions" }).click();
  await page.getByRole("menuitem", { name: "Pause" }).click();
  await expect(row).toContainText(/Paused/);
  await expect.poll(templateStatus).toMatch(/paused|disabled/i);

  await row.hover();
  await row.getByRole("button", { name: "More Actions" }).click();
  await page.getByRole("menuitem", { name: "Resume" }).click();
  await expect(row).toContainText(/Active/);
  await expect.poll(templateStatus).toMatch(/active/i);
});

test("a new template is due on the picked client's payment terms, until days are typed", async ({
  page,
}) => {
  const clientOnTerms = async (paymentTermsDays: number) => {
    const client = await createClient(page);
    await api(page, "PUT", `/api/resources/clients/${client.sourceId}`, { paymentTermsDays });
    return client;
  };
  const sixty = await clientOnTerms(60);
  const fifteen = await clientOnTerms(15);
  const standard = await createClient(page);
  const due = page.getByRole("textbox", { name: "Payment due (days after issue)" });
  const changeTo = async (client: { organization: string }) => {
    await page.getByRole("button", { name: "Remove Client" }).click();
    await pickClient(page, client.organization);
  };

  // New Recurring Template, and "Make Recurring" on a new invoice.
  for (const path of ["/recurring-templates/new", "/invoices/new"]) {
    await page.goto(path);
    if (path === "/invoices/new") await page.getByText("Make Recurring", { exact: true }).click();
    await expect(due).toHaveValue("30");
    await pickClient(page, sixty.organization);
    await expect(due).toHaveValue("60");
    // Another setting changed in between doesn't fix the days.
    await page.getByRole("radio", { name: "Save it as a draft for me to review and send" }).check();
    await changeTo(fifteen);
    await expect(due).toHaveValue("15");
    await changeTo(standard);
    await expect(due).toHaveValue("30");
    // Days typed by hand stay, whoever is picked next.
    await due.fill("45");
    await changeTo(sixty);
    await expect(due).toHaveValue("45");
  }

  // What the page says is what the template keeps.
  await page.goto("/recurring-templates/new");
  await pickClient(page, sixty.organization);
  await page.getByRole("combobox", { name: "Item name" }).fill("Monthly retainer");
  await page.getByRole("textbox", { name: "Rate" }).fill("750");
  await page.getByRole("radio", { name: "Save it as a draft for me to review and send" }).check();
  const saved = page.waitForResponse(
    (r) => r.url().endsWith("/api/resources/recurringProfiles") && r.request().method() === "POST",
  );
  await page.getByRole("button", { name: "Save Recurring Template" }).click();
  expect((await saved).request().postDataJSON().dueOffsetDays).toBe(60);
});
