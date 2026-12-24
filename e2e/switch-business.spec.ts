import type { Page } from "@playwright/test";
import { expect, test, uniq } from "./helpers";
import {
  apiIn,
  createBusiness,
  firstName,
  newLogin,
  openSwitcher,
  switchTo,
  switcher,
} from "./business-helpers";
import type { Login } from "./business-helpers";

/**
 * Going to another business with unsaved changes and choosing to stay: the page is still the first
 * business's, so its saves, a reload and new tabs have to stay there too.
 */

/** A tab whose "Leave site?" prompt is answered with Stay until `leave` is set. */
async function tabThatStays(login: Login) {
  const page = await login.context.newPage();
  const prompts = { stayed: 0, leave: false };
  page.on("dialog", (d) => {
    if (d.type() !== "beforeunload" || prompts.leave) return void d.accept();
    prompts.stayed++;
    void d.dismiss();
  });
  await page.goto(`/?business=${login.home.id}`);
  await expect(switcher(page)).toContainText(login.home.name);
  return { page, prompts };
}

/** Opens New Client and types a company that isn't saved yet. */
async function typeClient(page: Page, company: string) {
  await page.goto("/clients/new");
  // Clicked and typed, as a person does: that is what counts as an unsaved change.
  await page.getByLabel("First Name").click();
  await page.keyboard.type("Jane");
  await page.getByLabel("Last Name").fill("Client");
  await page.getByLabel("Company / Organization Name").fill(company);
}

/** Whether a business has a client of exactly this name. */
async function hasClient(login: Login, businessId: string, company: string) {
  const { data } = await apiIn<{ data: Array<{ organization: string }> }>(
    login.page,
    businessId,
    "GET",
    `/api/resources/clients?search=${encodeURIComponent(company)}`,
  );
  return data.some((c) => c.organization === company);
}

/** The typed client is saved in the login's home business, and not in `other`. */
async function expectSavedAtHome(login: Login, page: Page, other: string, company: string) {
  await expect(page.getByLabel("Company / Organization Name")).toHaveValue(company);
  await page.getByRole("button", { name: "Save Client" }).click();
  await expect(page).toHaveURL(/\/clients\/\d+$/);
  expect(await hasClient(login, login.home.id, company)).toBe(true);
  expect(await hasClient(login, other, company)).toBe(false);
}

test("staying on a page after picking another business keeps the tab, and new ones, in the first", async ({
  page: inviter,
  browser,
}) => {
  const owner = await newLogin(inviter, browser, { role: "owner" });
  const betaName = uniq("Beta Studio");
  const beta = await createBusiness(owner.page, betaName, owner.home.id);
  const { page, prompts } = await tabThatStays(owner);
  const company = uniq("Alpha Client");
  await typeClient(page, company);
  const menu = await openSwitcher(page);
  await menu.getByRole("menuitem").filter({ hasText: betaName }).click();
  await expect.poll(() => prompts.stayed).toBe(1);

  // Another tab opened now shows the first business too.
  const second = await owner.context.newPage();
  await second.goto("/");
  await expect(switcher(second)).toContainText(owner.home.name);

  await expectSavedAtHome(owner, page, beta, company);
  await page.reload();
  await expect(switcher(page)).toContainText(owner.home.name);

  // Leaving for real does switch, and new tabs follow; the address stays clean.
  await switchTo(page, betaName);
  expect(new URL(page.url()).search).toBe("");
  await page.reload();
  await expect(switcher(page)).toContainText(betaName);
  const third = await owner.context.newPage();
  await third.goto("/");
  await expect(switcher(third)).toContainText(betaName);
  await owner.context.close();
});

test("staying after creating a business closes the dialog and keeps saving in the first", async ({
  page: inviter,
  browser,
}) => {
  const owner = await newLogin(inviter, browser, { role: "owner" });
  const { page, prompts } = await tabThatStays(owner);
  const company = uniq("Alpha Client");
  await typeClient(page, company);
  const menu = await openSwitcher(page);
  await menu.getByRole("menuitem", { name: "Create a business" }).click();
  const name = uniq("Gamma Studio");
  const dialog = page.getByRole("dialog", { name: "Create a business" });
  await dialog.getByLabel("Business name").fill(name);
  await dialog.getByRole("button", { name: "Create business" }).click();
  await expect.poll(() => prompts.stayed).toBe(1);
  await expect(dialog).toHaveCount(0);

  // It was created: the menu has it.
  const created = (await openSwitcher(page)).getByRole("menuitem").filter({ hasText: name });
  await expect(created).toBeVisible();
  await page.keyboard.press("Escape");
  const { data } = await apiIn<{ data: Array<{ businessId: string; name: string }> }>(
    page,
    owner.home.id,
    "GET",
    "/api/businesses",
  );
  await expectSavedAtHome(owner, page, data.find((b) => b.name === name)!.businessId, company);
  await owner.context.close();
});

test("staying after accepting an invitation keeps saving in the first", async ({
  page: inviter,
  browser,
}) => {
  const pat = await newLogin(inviter, browser, { role: "owner", name: firstName("Pat") });
  const olivia = await newLogin(inviter, browser, { role: "owner", name: firstName("Olivia") });
  await apiIn(olivia.page, olivia.home.id, "POST", "/api/team-members", {
    firstName: "Pat",
    lastName: "Tester",
    email: pat.email,
    role: "admin",
  });
  const { page, prompts } = await tabThatStays(pat);
  const company = uniq("Alpha Client");
  await typeClient(page, company);
  const menu = await openSwitcher(page);
  await menu.getByRole("button", { name: "Accept" }).click();
  await expect.poll(() => prompts.stayed).toBe(1);

  // Accepted: it's a business to open now, no longer an invitation.
  await expect(
    (await openSwitcher(page)).getByRole("menuitem").filter({ hasText: olivia.home.name }),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  await expectSavedAtHome(pat, page, olivia.home.id, company);
  await pat.context.close();
  await olivia.context.close();
});

test("staying on a page of a business you were removed from never saves in another one", async ({
  page: inviter,
  browser,
}) => {
  const pat = await newLogin(inviter, browser, { role: "owner", name: firstName("Pat") });
  const olivia = await newLogin(inviter, browser, { role: "owner", name: firstName("Olivia") });
  await apiIn(olivia.page, olivia.home.id, "POST", "/api/team-members", {
    firstName: "Pat",
    lastName: "Tester",
    email: pat.email,
    role: "admin",
  });
  await apiIn(pat.page, pat.home.id, "POST", `/api/businesses/${olivia.home.id}/accept`, {});
  const { page, prompts } = await tabThatStays(pat);
  await page.goto(`/clients/new?business=${olivia.home.id}`);
  await expect(switcher(page)).toContainText(olivia.home.name);
  const company = uniq("Olivia Client");
  await typeClient(page, company);

  const team = await apiIn<{ data: Array<{ sourceId: string; email: string }> }>(
    olivia.page,
    olivia.home.id,
    "GET",
    "/api/team-members",
  );
  const member = team.data.find((m) => m.email === pat.email)!;
  await apiIn(
    olivia.page,
    olivia.home.id,
    "DELETE",
    `/api/team-members/${encodeURIComponent(member.sourceId)}`,
  );
  // Any request finds out, such as the session check when the tab gets the focus again.
  await page.evaluate(() => void fetch("/api/auth/session"));
  await expect.poll(() => prompts.stayed).toBe(1);
  // Still the page that was typed in: saving it is refused, not sent to Pat's own business.
  const saved = page.waitForResponse(
    (r) => r.request().method() === "POST" && r.url().includes("/api/resources/clients"),
  );
  await page.getByRole("button", { name: "Save Client" }).click();
  expect((await saved).status()).toBe(403);
  expect(await hasClient(pat, pat.home.id, company)).toBe(false);

  // Going to another page moves the tab to a business Pat does belong to.
  prompts.leave = true;
  await page
    .getByRole("navigation", { name: "Main" })
    .getByRole("link", { name: "Projects", exact: true })
    .click();
  await expect(switcher(page)).toContainText(pat.home.name);
  await pat.context.close();
  await olivia.context.close();
});

test("staying when a link opens another business keeps the tab in the first", async ({
  page: inviter,
  browser,
}) => {
  const owner = await newLogin(inviter, browser, { role: "owner" });
  const beta = await createBusiness(owner.page, uniq("Beta Studio"), owner.home.id);
  const { page, prompts } = await tabThatStays(owner);
  const company = uniq("Alpha Client");
  await typeClient(page, company);
  await page.evaluate((id) => window.location.assign(`/clients?business=${id}`), beta);
  await expect.poll(() => prompts.stayed).toBe(1);
  await expectSavedAtHome(owner, page, beta, company);
  await owner.context.close();
});

test("Back and Forward restore the business the page shows before saving", async ({
  page: inviter,
  browser,
}) => {
  const owner = await newLogin(inviter, browser, { role: "owner" });
  const beta = await createBusiness(owner.page, uniq("Beta Studio"), owner.home.id);
  const { page } = await tabThatStays(owner);
  const company = uniq("Alpha Client");
  await typeClient(page, company);
  // The test browser disables the back/forward cache. Simulate both event orders.
  await page.evaluate((other) => {
    window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
    window.sessionStorage.setItem("bosbooks.business", other);
    window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
  }, beta);
  expect(await page.evaluate(() => sessionStorage.getItem("bosbooks.business"))).toBe(
    owner.home.id,
  );
  // On a history traversal the other page can restore its business before this one's pagehide.
  await page.evaluate((other) => {
    window.sessionStorage.setItem("bosbooks.business", other);
    window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
    window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
  }, beta);
  await expectSavedAtHome(owner, page, beta, company);
  await owner.context.close();
});
