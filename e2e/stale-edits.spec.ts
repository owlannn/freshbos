import type { Page } from "@playwright/test";
import { api, expect, OWNER, test, today, uniq } from "./helpers";

/**
 * An edit form saves only what was changed on it. What it showed can be out of date by then: an
 * invoice sold some of the stock, a schedule ran, or someone else saved from another tab.
 */

type Row = Record<string, any> & { sourceId: string };

const create = async (page: Page, resource: string, body: Record<string, unknown>) =>
  (await api<{ data: Row }>(page, "POST", `/api/resources/${resource}`, body)).data;
const read = async (page: Page, resource: string, id: string) =>
  (await api<{ data: Row }>(page, "GET", `/api/resources/${resource}/${id}`)).data;
const change = (page: Page, resource: string, id: string, body: Record<string, unknown>) =>
  api(page, "PUT", `/api/resources/${resource}/${id}`, body);

const save = (page: Page, name: string | RegExp = "Save") =>
  page
    .getByRole("button", { name, exact: typeof name === "string" })
    .first()
    .click();

async function sell(page: Page, item: Row, qty: number) {
  await create(page, "invoices", {
    status: "sent",
    lines: [{ name: item.name, itemSourceId: item.sourceId, qty, unitCost: 10 }],
  });
}

test("renaming an item keeps the stock an invoice sold while the page was open", async ({
  page,
}) => {
  const item = await create(page, "items", {
    name: uniq("Oak Shelf"),
    amount: "10.00",
    trackInventory: true,
    inventory: "10",
  });
  await page.goto(`/items/${item.sourceId}/edit`);
  const name = page.getByLabel(/^Name/);
  await expect(name).toHaveValue(item.name);
  await sell(page, item, 3);

  await name.fill(`${item.name} (large)`);
  await save(page);
  await expect(page).toHaveURL(/\/items$/);
  const saved = await read(page, "items", item.sourceId);
  expect(saved.name).toBe(`${item.name} (large)`);
  expect(Number(saved.inventory)).toBe(7);
});

test("a new stock count is refused when an invoice sold some meanwhile", async ({ page }) => {
  const item = await create(page, "items", {
    name: uniq("Pine Shelf"),
    amount: "10.00",
    trackInventory: true,
    inventory: "10",
  });
  await page.goto(`/items/${item.sourceId}/edit`);
  await expect(page.getByLabel(/^Name/)).toHaveValue(item.name);
  await sell(page, item, 3);

  await page.getByLabel(/^(Current )?(Stock|Quantity|In stock)/i).fill("25");
  await save(page);
  await expect(page.getByText(/This item was changed somewhere else/)).toBeVisible();
  expect(Number((await read(page, "items", item.sourceId)).inventory)).toBe(7);
});

test("renaming a project keeps a rate set elsewhere and the time logged on it", async ({
  page,
}) => {
  const project = await create(page, "projects", {
    title: uniq("Website"),
    projectType: "hourly_rate",
    billingMethod: "project_rate",
    rate: "100.00",
  });
  await page.goto(`/projects/${project.sourceId}/edit`);
  const name = page.getByLabel(/^Project Name/);
  await expect(name).toHaveValue(project.title);
  await change(page, "projects", project.sourceId, { rate: "150.00" });
  await create(page, "timeEntries", {
    projectSourceId: project.sourceId,
    duration: 3600,
    startedAt: `${today()}T09:00:00Z`,
  });

  await name.fill(`${project.title} redesign`);
  await save(page);
  await expect(page).toHaveURL(new RegExp(`/projects/${project.sourceId}$`));
  const saved = await read(page, "projects", project.sourceId);
  expect(saved.title).toBe(`${project.title} redesign`);
  expect(Number(saved.rateAmount)).toBe(150);
});

test("editing a bill's notes from the list keeps a due date set elsewhere", async ({ page }) => {
  const vendorName = uniq("Paper Supplier");
  const vendor = await create(page, "billVendors", { name: vendorName });
  const bill = await create(page, "bills", {
    vendorSourceId: vendor.sourceId,
    billNumber: uniq("B"),
    issueDate: today(-3),
    dueDate: today(27),
    currencyCode: "USD",
    lines: [{ description: "Paper", amount: "40.00" }],
  });
  await page.goto("/bills");
  const row = page.getByRole("row").filter({ hasText: vendorName });
  await expect(row).toBeVisible();
  // The list on screen now shows the old due date.
  await change(page, "bills", bill.sourceId, { dueDate: today(57) });

  await row.hover();
  await row.getByRole("button", { name: /^Edit/ }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel(/^Notes/).fill("Paid by card");
  const answer = page.waitForResponse(
    (r) => r.request().method() === "PUT" && r.url().includes(`/bills/${bill.sourceId}`),
  );
  await dialog.getByRole("button", { name: /^Save/ }).click();
  expect((await answer).status()).toBe(200);
  const saved = await read(page, "bills", bill.sourceId);
  expect(saved.notes).toBe("Paid by card");
  expect(saved.dueDate).toBe(today(57));
});

test("editing a recurring expense doesn't put back a next date the schedule moved on from", async ({
  page,
}) => {
  const vendor = uniq("Web Host");
  const { data: made } = await api<{ data: Row }>(page, "POST", "/api/expenses/recurring", {
    frequency: "m",
    nextDate: today(5),
    template: { vendor, amount: "20.00", currencyCode: "USD", notes: "Hosting" },
  });
  const url = `/api/expenses/recurring/${made.sourceId}`;
  await page.goto(`/recurring-expenses/${made.sourceId}/edit`);
  await expect(page.getByLabel(/^Merchant/)).toHaveValue(vendor);
  // What a run does to the schedule, and a price set from another tab.
  await api(page, "PUT", url, {
    nextDate: today(35),
    template: { vendor, amount: "24.00", currencyCode: "USD", notes: "Hosting" },
  });

  await page.getByLabel(/^Merchant/).fill(`${vendor} Ltd`);
  await save(page, "Save Recurring Expense");
  await expect(page).toHaveURL(/\/recurring-expenses$/);
  const { data: saved } = await api<{ data: Row }>(page, "GET", url);
  expect(saved.vendor).toBe(`${vendor} Ltd`);
  expect(saved.nextDate).toBe(today(35));
  expect(Number(saved.amount)).toBe(24);
});

/** Opens a list row's edit dialog. The list on screen is older than a change made just before. */
async function editRow(page: Page, text: string) {
  const row = page.getByRole("row").filter({ hasText: text });
  await row.hover();
  await row.getByTitle(/^Edit/).first().click();
  return page.getByRole("dialog");
}

/** Clicks a dialog's save button and waits for the answer. */
async function saveDialog(page: Page, name: string, path: string) {
  const answer = page.waitForResponse(
    (r) => r.request().method() === "PUT" && new URL(r.url()).pathname.includes(path),
  );
  await page.getByRole("dialog").getByRole("button", { name, exact: true }).click();
  expect((await answer).status()).toBe(200);
}

test("editing a service's description keeps a rate set elsewhere", async ({ page }) => {
  const service = await create(page, "services", {
    name: uniq("Design"),
    rate: "80.00",
    currencyCode: "USD",
  });
  await page.goto("/items");
  await page.getByRole("tab", { name: "Services" }).click();
  await expect(page.getByRole("row").filter({ hasText: service.name })).toBeVisible();
  await change(page, "services", service.sourceId, { rate: "95.00", currencyCode: "USD" });
  const dialog = await editRow(page, service.name);
  await dialog.getByLabel(/^Description/).fill("Logos and pages");
  await saveDialog(page, "Save Service", `/services/${service.sourceId}`);
  const rates = await api<{ data: Row[] }>(page, "GET", "/api/resources/serviceRates?limit=500");
  const rate = rates.data.find((r) => String(r.serviceSourceId) === service.sourceId);
  expect(Number(rate?.amount)).toBe(95);
});

test("editing a sales tax's number keeps a rate set elsewhere", async ({ page }) => {
  const tax = await create(page, "taxes", { name: uniq("City Tax"), amount: "5" });
  await page.goto("/settings/finance");
  await expect(page.getByRole("row").filter({ hasText: tax.name })).toBeVisible();
  await change(page, "taxes", tax.sourceId, { amount: "6" });
  const dialog = await editRow(page, tax.name);
  await dialog.getByLabel(/^Tax Registration Number/).fill("REG-1");
  await saveDialog(page, "Save Tax", `/taxes/${tax.sourceId}`);
  const savedTax = await read(page, "taxes", tax.sourceId);
  expect(savedTax.number).toBe("REG-1");
  expect(Number(savedTax.amount)).toBe(6);
});

test("editing a team member's job title keeps a role changed elsewhere", async ({ page }) => {
  const name = uniq("Robin").replace(" ", "");
  const { data: member } = await api<{ data: Row }>(page, "POST", "/api/team-members", {
    firstName: name,
    lastName: "Doe",
    email: `${name.toLowerCase()}@example.com`,
    role: "admin",
  });
  const url = `/api/team-members/${member.sourceId}`;
  await page.goto("/team-members");
  await expect(page.getByRole("row").filter({ hasText: name })).toBeVisible();
  await api(page, "PUT", url, { role: "employee" });
  const dialog = await editRow(page, name);
  await dialog.getByLabel("Job Title").fill("Designer");
  await saveDialog(page, "Save Changes", url);
  const { data: saved } = await api<{ data: Row }>(page, "GET", url);
  expect(saved.jobTitle).toBe("Designer");
  expect(saved.role).toBe("employee");
});

test("editing a trip's purpose keeps a distance corrected elsewhere", async ({ page }) => {
  const from = uniq("Depot");
  const trip = {
    date: today(-2),
    distance: "12",
    rateId: "custom",
    customRate: "0.50",
    customUnit: "km",
    customCurrency: "USD",
    startLocation: from,
    purpose: from,
  };
  const { data: made } = await api<{ data: Row }>(page, "POST", "/api/expenses/mileage", trip);
  const url = `/api/expenses/mileage/${made.source_id}`;
  await page.goto("/mileage");
  await expect(page.getByRole("row").filter({ hasText: from })).toBeVisible();
  await api(page, "PUT", url, { ...trip, distance: "21" });
  const dialog = await editRow(page, from);
  await dialog.getByLabel("Purpose").fill("Client visit");
  await saveDialog(page, "Save Trip", url);
  const { data: saved } = await api<{ data: Row }>(page, "GET", url);
  expect(saved.purpose).toBe("Client visit");
  expect(Number(saved.distance)).toBe(21);
});

test("changing a journal entry's name and memo keeps lines corrected elsewhere", async ({
  page,
}) => {
  const accounts = await api<{ data: Row[] }>(
    page,
    "GET",
    "/api/resources/journalEntryAccounts?limit=500",
  );
  const lines = (amount: number) => [
    { accountSourceId: accounts.data[0].sourceId, debit: amount, credit: 0 },
    { accountSourceId: accounts.data[1].sourceId, debit: 0, credit: amount },
  ];
  const entry = await create(page, "manualJournalEntries", {
    name: uniq("Opening"),
    userEnteredDate: today(-1),
    lines: lines(10),
  });
  await page.goto("/journal-entries");
  const row = page.getByRole("row").filter({ hasText: entry.name }).first();
  await expect(row).toBeVisible();
  const corrected = lines(25);
  await change(page, "manualJournalEntries", entry.sourceId, {
    lines: [corrected[0], { ...corrected[1], description: "Separate memo" }],
  });
  await row.click();
  await page.getByLabel(/^Entry Name/).fill(`${entry.name} balances`);
  await page.getByLabel("Description / Memo").fill("Opening balances");
  await saveDialog(page, "Save Changes", `/manualJournalEntries/${entry.sourceId}`);
  const saved = await read(page, "manualJournalEntries", entry.sourceId);
  expect(saved.name).toBe(`${entry.name} balances`);
  expect(Number(saved.linesJson[0].debit)).toBe(25);
  expect(saved.linesJson[0].description).toBe("Opening balances");
  expect(saved.linesJson[1].description).toBe("Separate memo");
});

test("saving a client's notes keeps an address changed elsewhere", async ({ page }) => {
  const client = await create(page, "clients", {
    organization: uniq("Acme"),
    p_street: "1 Old Road",
  });
  await page.goto(`/clients/${client.sourceId}`);
  await page.getByRole("tab", { name: "Relationship" }).click();
  await expect(page.getByLabel("Street Address").first()).toHaveValue("1 Old Road");
  await change(page, "clients", client.sourceId, { p_street: "2 New Street" });
  await page.getByLabel("Internal Notes").fill("Prefers email");
  await page.getByRole("button", { name: "Save Settings" }).click();
  await expect(page.getByText("Saved relationship details")).toBeVisible();
  const saved = await read(page, "clients", client.sourceId);
  expect(saved.rawJson.note ?? saved.note).toBe("Prefers email");
  expect(saved.rawJson.p_street).toBe("2 New Street");

  // The first save's notes are no longer a pending edit on this tab.
  await change(page, "clients", client.sourceId, { note: "Prefers phone" });
  await page.getByLabel("Street Address").first().fill("3 New Street");
  const updated = page.waitForResponse(
    (r) => r.request().method() === "PUT" && r.url().endsWith(`/clients/${client.sourceId}`),
  );
  await page.getByRole("button", { name: "Save Settings" }).click();
  expect((await updated).ok()).toBe(true);
  const again = await read(page, "clients", client.sourceId);
  expect(again.rawJson.p_street).toBe("3 New Street");
  expect(again.rawJson.note ?? again.note).toBe("Prefers phone");
});

test("a first tax number uses the displayed default only while the client has no tax name", async ({
  page,
}) => {
  for (const name of ["GST", null]) {
    const client = await create(page, "clients", { organization: uniq("Acme") });
    await page.goto(`/clients/${client.sourceId}`);
    await page.getByRole("tab", { name: "Relationship" }).click();
    await expect(page.getByLabel("Tax / VAT Name")).toHaveValue("VAT / GST");
    if (name) await change(page, "clients", client.sourceId, { vat_name: name });
    await page.getByLabel("Tax / VAT ID Number").fill("12345");
    await save(page, "Save Settings");
    await expect(page.getByText("Saved relationship details")).toBeVisible();
    const saved = await read(page, "clients", client.sourceId);
    expect(saved.rawJson.vat_number).toBe("12345");
    expect(saved.rawJson.vat_name).toBe(name ?? "VAT / GST");
  }
});

test("editing a contact's phone keeps an email corrected elsewhere", async ({ page }) => {
  const client = await create(page, "clients", { organization: uniq("Acme") });
  const contact = await create(page, "clientContacts", {
    clientSourceId: client.sourceId,
    firstName: "Robin",
    email: "robin@example.com",
    phone: "555-0100",
  });
  await page.goto(`/clients/${client.sourceId}`);
  await page.getByRole("tab", { name: "Contacts" }).click();
  await expect(page.getByRole("cell", { name: "robin@example.com" })).toBeVisible();
  await change(page, "clientContacts", contact.sourceId, { email: "robin.doe@example.com" });
  await page.getByRole("button", { name: "Edit Robin" }).click();
  await page.getByRole("dialog").getByLabel("Phone").fill("555-0199");
  await saveDialog(page, "Save Contact", `/clientContacts/${contact.sourceId}`);
  const saved = await read(page, "clientContacts", contact.sourceId);
  expect(saved.phone).toBe("555-0199");
  expect(saved.email).toBe("robin.doe@example.com");
});

test("saving one business detail keeps another changed elsewhere", async ({ page }) => {
  const url = "/api/settings/business";
  await page.goto("/settings/business");
  const mobile = page.getByLabel("Mobile Phone");
  await expect(mobile).toBeEditable();
  const industry = uniq("Joinery");
  await api(page, "PUT", url, { industry });
  const number = `555-${String(Date.now()).slice(-4)}`;
  await mobile.fill(number);
  await save(page, "Save Changes");
  await expect(page.getByText("Basic Information saved")).toBeVisible();
  const saved = await api<Record<string, unknown>>(page, "GET", url);
  expect(saved.mobilePhone).toBe(number);
  expect(saved.industry).toBe(industry);
});

test("saving the reminder email keeps a late fee changed elsewhere", async ({ page }) => {
  const url = "/api/settings/reminders";
  const before = await api<Record<string, any>>(page, "GET", url);
  try {
    await page.goto("/settings/reminders");
    const subject = page.getByLabel("Subject");
    await expect(subject).toHaveValue(before.subject);
    // Switched off, so the invoices other tests make don't get it.
    await api(page, "PUT", url, { lateFee: { ...before.lateFee, enabled: false, value: "7" } });
    await subject.fill(`${before.subject} (please pay)`);
    await save(page);
    await expect(page.getByText("Reminders saved")).toBeVisible();
    const saved = await api<Record<string, any>>(page, "GET", url);
    expect(saved.subject).toBe(`${before.subject} (please pay)`);
    expect(Number(saved.lateFee.value)).toBe(7);
  } finally {
    await api(page, "PUT", url, { subject: before.subject, lateFee: before.lateFee });
  }
});

/**
 * For settings other tests depend on: answers the page's PUT to `path` without saving it, and
 * returns what it sent.
 */
async function sentTo(page: Page, path: string, answer: unknown, submit: () => Promise<unknown>) {
  await page.route(`**${path}`, (route) =>
    route.request().method() === "PUT" ? route.fulfill({ json: answer }) : route.fallback(),
  );
  const [request] = await Promise.all([
    page.waitForRequest(
      (r) => r.method() === "PUT" && new URL(r.url()).pathname === path && r.postData() !== null,
    ),
    submit(),
  ]);
  return request.postDataJSON() as Record<string, any>;
}

test("saving your profile sends only what you changed", async ({ page }) => {
  await page.goto("/account");
  await expect(page.getByLabel("First Name")).toHaveValue(OWNER.firstName);
  await page.getByLabel("Phone", { exact: true }).fill("555-0142");
  const sent = await sentTo(page, "/api/auth/profile", { ok: true }, () =>
    save(page, "Save Profile"),
  );
  expect(sent).toEqual({ phone: "555-0142" });
});

test("changing the AI model doesn't send the provider or a cleared key", async ({ page }) => {
  const url = "/api/settings/ai";
  await page.route(`**${url}`, (route) =>
    route.fulfill({
      json: { provider: "cloudflare", model: "first-model", autoApplyThreshold: 85, apiKey: "" },
    }),
  );
  await page.goto("/settings/ai");
  await expect(page.getByLabel("Model", { exact: true })).toHaveValue("first-model");
  await page.getByLabel("Model", { exact: true }).fill("second-model");
  const sent = await sentTo(page, url, { ok: true }, () => save(page));
  expect(sent).toEqual({ model: "second-model" });
});

test("renaming the sign-in provider keeps provisioning switched off elsewhere", async ({
  page,
}) => {
  const url = "/api/settings/oidc";
  const opened = {
    enabled: true,
    providerName: "Pocket ID",
    issuerUrl: "https://id.example.com",
    clientId: "books",
    hasClientSecret: true,
    autoProvision: true,
    defaultRole: "employee",
    defaultBusinessId: "1",
    allowedDomains: ["example.com"],
    callbackUrl: "https://books.example.com/api/auth/oidc/callback",
    twoFactorRequired: false,
    businesses: [{ id: "1", name: "Acme Inc.", primary: true }],
  };
  let data = opened;
  await page.route(`**${url}`, (route) => route.fulfill({ json: { ok: true, data } }));
  await page.goto("/settings/oidc");
  await expect(page.getByLabel("Provider Name")).toHaveValue("Pocket ID");
  data = { ...opened, autoProvision: false, issuerUrl: "https://login.example.com" };
  await page.getByLabel("Provider Name").fill("Acme ID");
  await save(page, "Save Single Sign-On settings");
  await page.getByLabel("Your password").fill(OWNER.password);
  const sent = await sentTo(page, url, { ok: true, data }, () => save(page, "Confirm & Save"));
  expect(sent).toMatchObject({
    providerName: "Acme ID",
    autoProvision: false,
    issuerUrl: "https://login.example.com",
  });
  // The saved secret is kept by leaving it out.
  expect(sent).not.toHaveProperty("clientSecret");
});

test("changing how many backups to keep doesn't move them back to an old bucket", async ({
  page,
}) => {
  const url = "/api/backups/offsite";
  const status = (bucket: string, updatedAt: string) => ({
    config: {
      enabled: true,
      provider: "s3",
      endpoint: "https://s3.example.com",
      region: "auto",
      bucket,
      pathPrefix: "bosbooks",
      accessKeyId: "key-1",
      secretAccessKeySet: true,
      secretAccessKeyReadable: true,
      passphraseSet: true,
      passphraseReadable: true,
      schedule: "daily",
      keepCopies: 14,
      updatedAt,
    },
    configured: true,
    googleOAuthConfigured: false,
    googleEncryptionReady: true,
    minPassphraseLength: 12,
  });
  let json = status("old-books", "2026-12-01T00:00:00.000Z");
  await page.route(`**${url}/list`, (route) => route.fulfill({ json: { backups: [] } }));
  await page.route(`**${url}`, (route) => route.fulfill({ json }));
  await page.goto("/settings/backups");
  await expect(page.getByLabel("Bucket", { exact: true })).toHaveValue("old-books");
  json = status("new-books", "2026-12-02T00:00:00.000Z");
  await page.getByLabel("Copies to keep").fill("30");
  await save(page, "Save off-site backups");
  await page.getByLabel("Your password").fill(OWNER.password);
  const sent = await sentTo(page, url, json, () =>
    page.getByRole("dialog").getByRole("button", { name: "Save", exact: true }).click(),
  );
  expect(sent.config).toMatchObject({ keepCopies: 30, bucket: "new-books", secretAccessKey: "" });
});
