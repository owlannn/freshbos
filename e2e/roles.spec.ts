import type { Browser, Page } from "@playwright/test";
import { OWNER, api, create, createClient, createInvoice, expect, test, uniq } from "./helpers";
import { enableStripe, MOCK_STRIPE, NO_MOCK_STRIPE } from "./stripe-helpers";

/** Invites a team member (as the owner), accepts the invite in a fresh browser and signs them in. */
async function signInAs(owner: Page, browser: Browser, role: "employee" | "accountant" | "admin") {
  const email = `${role}-${Math.random().toString(36).slice(2, 10)}@example.com`;
  const password = `e2e-${role}-password-1`;
  const invite = await api(owner, "POST", "/api/team-members", {
    firstName: role === "employee" ? "Emma" : role === "admin" ? "Ada" : "Alex",
    lastName: "Member",
    email,
    role,
  });
  const context = await browser.newContext({ storageState: { cookies: [], origins: [] } });
  const page = await context.newPage();
  page.on("dialog", (d) => void d.accept());
  await page.goto(invite.inviteUrl);
  await expect(page.getByRole("heading", { name: "Set your password" })).toBeVisible();
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByLabel("Confirm password").fill(password);
  await page.getByRole("button", { name: "Set password" }).click();
  // Signed in straight away, or sent to the sign-in form.
  const signIn = page.getByRole("heading", { name: "Sign in" });
  const menu = page.getByRole("button", { name: "Account menu" });
  await expect(signIn.or(menu)).toBeVisible();
  if (await signIn.isVisible()) {
    await page.getByLabel("Email or username").fill(email);
    await page.getByLabel("Password").fill(password);
    await page.getByRole("button", { name: "Sign in" }).click();
  }
  await expect(menu).toBeVisible();
  return { page, context, email, password };
}

test("an employee can't see or use invoices, reports or settings", async ({ page, browser }) => {
  const client = await createClient(page);
  const invoice = await createInvoice(page, client.sourceId, 90);
  const { page: employee, context } = await signInAs(page, browser, "employee");

  const nav = employee.getByRole("navigation", { name: "Main" });
  await expect(nav.getByRole("link", { name: "Time Tracking" })).toBeVisible();
  await expect(nav.getByRole("link", { name: "Expenses" })).toBeVisible();
  for (const hidden of ["Invoices", "Reports", "Accounting", "Team Members", "Settings"])
    await expect(nav.getByRole("link", { name: hidden, exact: true })).toHaveCount(0);

  await employee.goto(`/invoices/${invoice.sourceId}`);
  await expect(employee.getByRole("main")).toContainText(/don.t have access/i);
  await expect(employee.getByRole("main")).not.toContainText("$90.00");

  await api(employee, "GET", "/api/resources/invoices", undefined, { expectStatus: 403 });
  await api(employee, "GET", "/api/reports/profit-loss", undefined, { expectStatus: 403 });
  await api(
    employee,
    "PUT",
    "/api/settings/accounting",
    { financialLockDate: "" },
    { expectStatus: 403 },
  );
  await api(
    employee,
    "POST",
    "/api/resources/invoices",
    { clientSourceId: client.sourceId, lines: [{ name: "x", qty: 1, unitCost: 1 }] },
    { expectStatus: 403 },
  );
  await context.close();
});

test("an accountant sees the books but can't manage clients, the team or settings", async ({
  page,
  browser,
}) => {
  const client = await createClient(page);
  const invoice = await createInvoice(page, client.sourceId, 120);
  const payment = await create(page, "payments", {
    invoiceSourceId: invoice.sourceId,
    amount: 50,
    type: "Check",
  });
  const { page: accountant, context } = await signInAs(page, browser, "accountant");

  const nav = accountant.getByRole("navigation", { name: "Main" });
  for (const shown of ["Invoices", "Reports", "Accounting"])
    await expect(nav.getByRole("link", { name: shown, exact: true })).toBeVisible();
  for (const hidden of ["Clients", "Team Members", "Settings"])
    await expect(nav.getByRole("link", { name: hidden, exact: true })).toHaveCount(0);

  // The invoice and its payment are visible, but the payment can't be removed.
  await accountant.goto(`/invoices/${invoice.sourceId}`);
  await expect(accountant.getByRole("main")).toContainText("$120.00");
  await expect(accountant.getByRole("main")).toContainText("$50.00");
  await expect(accountant.getByTitle("Remove Payment")).toHaveCount(0);

  await accountant.goto("/reports/profit-loss");
  await expect(accountant.getByRole("main")).toContainText("Net Profit");

  await api(accountant, "DELETE", `/api/resources/payments/${payment.sourceId}`, undefined, {
    expectStatus: 403,
  });
  await api(
    accountant,
    "POST",
    "/api/team-members",
    { firstName: "Sam", lastName: "Sneaky", email: "sneaky@example.com", role: "admin" },
    { expectStatus: 403 },
  );
  await api(
    accountant,
    "PUT",
    "/api/settings/accounting",
    { financialLockDate: "" },
    { expectStatus: 403 },
  );
  await context.close();
});

test("an accountant sees an invoice as the client does, with nothing to pay or comment", async ({
  page,
  browser,
}) => {
  test.skip(!MOCK_STRIPE, NO_MOCK_STRIPE);
  await enableStripe(page);
  const client = await createClient(page);
  const invoice = await createInvoice(page, client.sourceId, 120);
  const { page: accountant, context } = await signInAs(page, browser, "accountant");
  const asked: string[] = [];
  context.on("request", (r) => asked.push(new URL(r.url()).pathname));

  // The list's row menu and the invoice's menu offer a share link only to those who may have one.
  const listMenu = async (who: Page) => {
    await who.goto("/invoices");
    const row = who.getByRole("row").filter({ hasText: client.organization });
    await row.hover();
    await row.getByRole("button", { name: "More Actions" }).click();
    await expect(who.getByRole("menuitem", { name: "Download PDF" })).toBeVisible();
    return who.getByRole("menuitem", { name: "Share via Link" });
  };
  await expect(await listMenu(accountant)).toHaveCount(0);
  await expect(await listMenu(page)).toBeVisible();

  await accountant.goto(`/invoices/${invoice.sourceId}`);
  await accountant.getByRole("button", { name: "More Actions" }).first().click();
  await expect(accountant.getByRole("menuitem", { name: "Download PDF" })).toBeVisible();
  await expect(accountant.getByRole("menuitem", { name: "Get Share Link" })).toHaveCount(0);
  const opened = context.waitForEvent("page");
  await accountant.getByRole("menuitem", { name: /Open Client Portal View/ }).click();
  const view = await opened;
  await expect(view.getByRole("main")).toContainText("Preview of what your client sees");
  await expect(view.getByRole("main")).toContainText("$120.00");
  await expect(view.getByRole("navigation", { name: "Main" })).toHaveCount(0);
  // The client could pay online: no other way to pay is made up for the preview.
  await expect(view.getByRole("main")).not.toContainText("How to pay");
  await expect(view.getByRole("button", { name: "Print" })).toBeVisible();
  await expect(view.getByRole("button")).toHaveCount(1);
  await expect(view.getByRole("textbox")).toHaveCount(0);
  await expect(view.getByRole("radio")).toHaveCount(0);
  await expect(view.getByRole("link", { name: "Download PDF" })).toHaveAttribute(
    "href",
    `/api/invoices/${invoice.sourceId}/pdf?download=1`,
  );
  // Nothing went through a client link: none was asked for, and none was opened.
  expect(
    asked.filter((p) => /^\/api\/(public\/invoices|portal|.*share-link)|^\/view\//.test(p)),
  ).toEqual([]);

  // Those who send invoices still open the client's own page, where it can be paid.
  await page.goto(`/invoices/${invoice.sourceId}`);
  await page.getByRole("button", { name: "More Actions" }).first().click();
  await expect(page.getByRole("menuitem", { name: "Get Share Link" })).toBeVisible();
  const portal = page.context().waitForEvent("page");
  await page.getByRole("menuitem", { name: /Open Client Portal View/ }).click();
  const clientPage = await portal;
  await expect(clientPage).toHaveURL(/\/view\/invoice\//);
  await expect(clientPage.getByRole("button", { name: "Pay $120.00" })).toBeVisible();
  await expect(clientPage.getByRole("textbox")).toBeVisible();
  await clientPage.close();
  await context.close();
});

test("someone signing in on a tab whose session ended doesn't see the last person's records", async ({
  page,
  browser,
}) => {
  const vendor = uniq("Owner only vendor");
  await create(page, "expenses", { vendor, amount: 123 });
  const employee = await signInAs(page, browser, "employee");
  await employee.context.close();

  // The owner in a session of their own (ending it leaves the other tests' session alone).
  const context = await browser.newContext({ storageState: { cookies: [], origins: [] } });
  const tab = await context.newPage();
  await api(tab, "POST", "/api/auth/login", { identifier: OWNER.email, password: OWNER.password });
  await tab.goto("/expenses");
  await expect(tab.getByText(vendor).first()).toBeVisible();

  // Their session ends without this tab's Sign out (it expired, or was revoked elsewhere).
  await api(tab, "POST", "/api/auth/logout");
  const nav = tab.getByRole("navigation", { name: "Main" });
  await nav.getByRole("link", { name: "Clients" }).click();
  await tab.getByLabel("Email or username").fill(employee.email);
  await tab.getByLabel("Password").fill(employee.password);
  await tab.getByRole("button", { name: "Sign in" }).click();
  await expect(tab.getByRole("button", { name: "Account menu" })).toBeVisible();
  await nav.getByRole("link", { name: "Expenses" }).click();
  await expect(tab.getByRole("heading", { name: "All Expenses" })).toBeVisible();
  await expect(tab.getByText(vendor)).toHaveCount(0);
  await context.close();
});

test("an admin sees email sending fields disabled and can still save reply-to and signature", async ({
  page,
  browser,
}) => {
  const { page: admin, context } = await signInAs(page, browser, "admin");
  await admin.goto("/settings/emails");
  await expect(admin.getByRole("heading", { name: "Email Customization" })).toBeVisible();
  await expect(
    admin.getByText("Only an owner can change how this business sends email"),
  ).toBeVisible();

  await expect(admin.getByRole("button", { name: /^Provider/ })).toBeDisabled();
  await expect(admin.getByLabel("From Email Address")).toBeDisabled();

  const replyTo = admin.getByLabel("Reply-To Email Address");
  const signature = admin.getByLabel(/Email Signature/);
  await expect(replyTo).toBeEnabled();
  await expect(signature).toBeEnabled();

  await replyTo.fill("support@example.com");
  await admin.getByRole("button", { name: "Save Changes" }).click();
  await expect(admin.getByText("Email Customization saved")).toBeVisible();

  await context.close();
});
