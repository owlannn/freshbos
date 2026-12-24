import { expect, OWNER_STATE, test, uniq } from "./helpers";
import { apiIn, createBusiness, primaryBusinessId } from "./business-helpers";

test("an older save arriving last keeps the second block closed", async ({ page }) => {
  let received!: () => void;
  let release!: () => void;
  const first = new Promise<void>((done) => (received = done));
  const released = new Promise<void>((done) => (release = done));
  await page.route("**/api/closed-banners", async (route) => {
    if (
      route.request().method() !== "POST" ||
      route.request().postDataJSON().id !== "clients-page-v2"
    )
      return route.continue();
    const response = await route.fetch();
    received();
    await released;
    await route.fulfill({ response });
  });
  await page.goto("/clients");
  const dismiss = page.getByRole("button", { name: "Dismiss banner" });
  await dismiss.click();
  await first;
  await page.keyboard.press("g");
  await page.keyboard.press("e");
  await expect(page).toHaveURL(/\/estimates/);
  const saved = () =>
    page.waitForResponse(
      (r) => r.url().endsWith("/api/closed-banners") && r.request().method() === "POST",
    );
  const second = saved();
  await dismiss.click();
  expect((await (await second).json()).data).toContain("fb-onboard-estimates");
  const older = saved();
  release();
  await (await older).finished();
  await page.keyboard.press("g");
  await page.keyboard.press("c");
  await expect(page).toHaveURL(/\/clients/);
  await page.keyboard.press("g");
  await page.keyboard.press("e");
  await expect(page).toHaveURL(/\/estimates/);
  await expect(page.getByRole("heading", { name: "Estimates", exact: true })).toBeVisible();
  await expect(dismiss).toBeHidden();
});

test("an interrupted dismissal cannot move to another business in this browser", async ({
  page,
}) => {
  const home = await primaryBusinessId(page);
  const other = await createBusiness(page, uniq("Studio"), home);
  await page.route("**/api/closed-banners", (route) =>
    route.request().method() === "POST" ? route.abort() : route.continue(),
  );
  await page.goto("/bills?business=" + home);
  const dismiss = page.getByRole("button", { name: "Dismiss banner" });
  const failed = page.waitForEvent("requestfailed", (r) => r.url().endsWith("/api/closed-banners"));
  await dismiss.click();
  await failed;
  await page.unroute("**/api/closed-banners");
  await page.goto("/bills?business=" + other);
  await expect(dismiss).toBeVisible();
  expect((await apiIn(page, other, "GET", "/api/closed-banners")).data).toEqual([]);
  const saved = page.waitForResponse(
    (r) => r.url().endsWith("/api/closed-banners") && r.request().method() === "POST",
  );
  await page.goto("/bills?business=" + home);
  expect((await (await saved).json()).data).toContain("fb-onboard-bills-v2");
  await expect(dismiss).toBeHidden();
});

// #1287: the × on a page's introduction block was remembered by the browser, not for the person.
test("an introduction block closed in one browser stays closed in another", async ({
  page,
  browser,
}) => {
  const headline = "Guaranteed Income, Happier Clients";
  await page.goto("/retainers");
  const block = page.getByRole("region", { name: headline });
  const saved = page.waitForResponse(
    (r) => r.url().endsWith("/api/closed-banners") && r.request().method() === "POST",
  );
  await block.getByRole("button", { name: "Dismiss banner" }).click();
  await expect(block).toBeHidden();
  expect((await saved).ok()).toBe(true);

  // The same person, in a browser that has never seen the app.
  const { cookies } = await page.context().storageState();
  const other = await browser.newContext({ storageState: { cookies, origins: [] } });
  const second = await other.newPage();
  await second.route("**/api/closed-banners", (route) => route.abort());
  await second.goto("/retainers");
  await expect(second.getByRole("heading", { name: "Retainers", exact: true })).toBeVisible();
  await expect(second.getByRole("region", { name: headline })).toBeHidden();
  // Only that one: another page's block still shows.
  await second.goto("/checkout-links");
  await expect(
    second.getByRole("region", { name: "Sell Anywhere and Get Paid Upfront" }),
  ).toBeVisible();
  await other.close();
});

test("a block closed while the connection drops stays closed, and is saved later", async ({
  page,
}) => {
  await page.route("**/api/closed-banners", (route) =>
    route.request().method() === "POST" ? route.abort() : route.continue(),
  );
  await page.goto("/vendors");
  const block = page.getByRole("region", { name: "Manage Key Relationships With Vendors" });
  await block.getByRole("button", { name: "Dismiss banner" }).click();
  await expect(block).toBeHidden();

  await page.unroute("**/api/closed-banners");
  const saved = page.waitForResponse(
    (r) => r.url().endsWith("/api/closed-banners") && r.request().method() === "POST",
  );
  await page.reload();
  expect((await (await saved).json()).data).toContain("fb-onboard-vendors-v2");
  await expect(block).toBeHidden();
});

test("a block closed before the update stays closed, and moves to the server", async ({
  browser,
}) => {
  const context = await browser.newContext({ storageState: OWNER_STATE });
  await context.addInitScript(() => {
    if (!sessionStorage.getItem("seeded")) {
      sessionStorage.setItem("seeded", "1");
      localStorage.setItem("bosbooks:onboard:accounting-v1", "1");
    }
  });
  const page = await context.newPage();
  const saved = page.waitForResponse(
    (r) => r.url().endsWith("/api/closed-banners") && r.request().method() === "POST",
  );
  await page.goto("/accounting");
  expect((await (await saved).json()).data).toContain("accounting-v1");
  const block = page.getByRole("region", { name: "Keep your books up to date" });
  await expect(block).toBeHidden();
  await expect
    .poll(() => page.evaluate(() => localStorage.getItem("bosbooks:onboard:accounting-v1")))
    .toBeNull();
  await page.reload();
  await expect(page.getByRole("heading", { name: "Accounting", exact: true })).toBeVisible();
  await expect(block).toBeHidden();
  await context.close();
});
