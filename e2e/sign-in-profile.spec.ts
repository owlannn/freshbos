import type { Page } from "@playwright/test";
import { apiIn, firstName, newLogin } from "./business-helpers";
import { api, expect, test, uniq } from "./helpers";

/**
 * The first page after signing in formats money and dates the business's way: the profile isn't
 * asked for on the sign-in page, and a refused or failed answer is never kept as the profile.
 */

/** A business of the owner's, and someone who works there, signed out. */
async function businessWithLogin(
  owner: Page,
  browser: Parameters<typeof newLogin>[1],
  body: { country: string; currency: string },
  locale: string,
) {
  const created = await api<{ businessId: string }>(owner, "POST", "/api/businesses", {
    name: uniq("Sign In Co"),
    timezone: "UTC",
    ...body,
  });
  const login = await newLogin(owner, browser, {
    role: "admin",
    name: firstName("Robin"),
    businessId: created.businessId,
  });
  await apiIn(login.page, created.businessId, "PUT", "/api/business-profile", { locale });
  await login.context.close();
  return login;
}

async function signIn(page: Page, login: { email: string; password: string }) {
  await page.getByLabel("Email or username").fill(login.email);
  await page.getByLabel("Password").fill(login.password);
  await page.getByRole("button", { name: "Sign in" }).click();
}

/** Types 05/01/2027 on the New Expense page that's open, saves, and returns the stored date. */
async function storedDate(page: Page): Promise<string> {
  await page.getByLabel(/^Expense Date/).fill("05/01/2027");
  await page.getByLabel(/^Expense Date/).press("Tab");
  // A new amount each time, so the possible-duplicate question doesn't come up.
  await page.getByLabel(/^Total/).fill((10 + Math.random() * 900).toFixed(2));
  await page.getByLabel(/^Merchant/).fill(uniq("Corner Cafe"));
  const answer = page.waitForResponse(
    (r) =>
      r.request().method() === "POST" && new URL(r.url()).pathname === "/api/resources/expenses",
  );
  await page.getByRole("button", { name: "Save Expense" }).first().click();
  return (await (await answer).json()).data.date;
}

test("the first page after signing in uses the business's currency, dates and wording", async ({
  page: owner,
  browser,
}) => {
  const uk = await businessWithLogin(owner, browser, { country: "GB", currency: "GBP" }, "en-GB");
  const us = await businessWithLogin(owner, browser, { country: "US", currency: "USD" }, "en-US");
  const context = await browser.newContext({ storageState: { cookies: [], origins: [] } });
  try {
    const page = await context.newPage();
    const profileAnswers: number[] = [];
    page.on("response", (r) => {
      if (new URL(r.url()).pathname === "/api/business-profile") profileAnswers.push(r.status());
    });

    await page.goto("/expenses/new");
    await signIn(page, uk);
    const nav = page.getByRole("navigation").first();
    await expect(nav.getByRole("link", { name: "Quotes" })).toBeVisible();
    await expect(page.getByLabel(/^Total/)).toHaveAccessibleName(/GBP/);
    await expect(page).toHaveTitle(/^New Expense/);
    expect(await storedDate(page)).toBe("2027-01-05");

    // Signed out and in again in the same tab, without a reload in between.
    const signOut = async () => {
      await page.getByRole("button", { name: "Account menu" }).click();
      await page.getByRole("button", { name: "Sign out" }).click();
    };
    await page.goto("/expenses/new");
    await expect(page.getByLabel(/^Total/)).toHaveAccessibleName(/GBP/);
    await signOut();
    await signIn(page, uk);
    await nav.getByRole("link", { name: "Expenses", exact: true }).click();
    await page.getByRole("button", { name: "New Expense", exact: true }).first().click();
    await page.getByRole("menuitem", { name: "Full Expense Form" }).click();
    await expect(page.getByLabel(/^Total/)).toHaveAccessibleName(/GBP/);
    await expect(nav.getByRole("link", { name: "Quotes" })).toBeVisible();
    expect(await storedDate(page)).toBe("2027-01-05");

    // Someone else, whose business writes the month first (the tab opens on their Dashboard).
    await signOut();
    await signIn(page, us);
    await expect(nav.getByRole("link", { name: "Estimates" })).toBeVisible();
    await page.goto("/expenses/new");
    await expect(page.getByLabel(/^Total/)).toHaveAccessibleName(/USD/);
    expect(await storedDate(page)).toBe("2027-05-01");

    // Signed out, nothing asked for the profile.
    expect(profileAnswers.filter((status) => status !== 200)).toEqual([]);
  } finally {
    await context.close();
  }
});

test("a profile that can't be loaded is asked for again, never replaced by defaults", async ({
  page,
}) => {
  await page.route("**/api/business-profile", (route) =>
    route.fulfill({ status: 503, json: { error: "The database is busy." } }),
  );
  await page.goto("/expenses/new");
  await expect(page.getByRole("heading", { name: "Can't reach the server" })).toBeVisible({
    timeout: 20_000,
  });
  await expect(page.getByText("The database is busy.").first()).toBeVisible();
  await expect(page.getByLabel(/^Total/)).toHaveCount(0);

  await page.unroute("**/api/business-profile");
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByLabel(/^Total/)).toHaveAccessibleName(/USD/);
});
