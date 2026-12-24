import { api, expect, test, uniq } from "./helpers";
import {
  apiIn,
  createBusiness,
  email,
  expectNoSeriousViolations,
  firstName,
  linkIn,
  newLogin,
  switcher,
  waitForEmail,
} from "./business-helpers";

/**
 * My Account (docs/multiple-businesses.md): the person's own name and sign-in email, the same in
 * every business they belong to. A new sign-in email takes effect only from its emailed link.
 */

test("My Account: a name saved in one business shows in every business", async ({
  page,
  browser,
}, testInfo) => {
  const person = await newLogin(page, browser, { role: "owner", name: firstName("Robin") });
  const home = person.home.id;
  const betaName = uniq("Beta Studio");
  const beta = await createBusiness(person.page, betaName, person.home.id);

  await person.page.goto(`/account?business=${beta}`);
  await expect(person.page.getByRole("heading", { name: "My Account", level: 1 })).toBeVisible();
  await expect(switcher(person.page)).toContainText(betaName);
  const yours = person.page.locator("section").filter({ hasText: "Your businesses" });
  await expect(yours).toContainText(betaName);
  await expect(yours).toContainText("this business");
  await expectNoSeriousViolations(person.page, "My Account", testInfo);

  const renamed = firstName("Rowan");
  const first = person.page.getByLabel("First Name");
  await expect(first).toHaveValue(person.firstName);
  await first.fill(renamed);
  await person.page.getByRole("button", { name: "Save Profile" }).click();
  await expect(person.page.getByText("Profile saved")).toBeVisible();

  // Their first business has it too: in its team list (as its other owner sees it) and their
  // session there.
  const team = await apiIn<{ data: Array<{ email: string; firstName: string }> }>(
    page,
    home,
    "GET",
    "/api/team-members",
  );
  expect(team.data.find((m) => m.email === person.email)?.firstName).toBe(renamed);
  const session = await apiIn(person.page, home, "GET", "/api/auth/session");
  expect(session.user.firstName).toBe(renamed);
  const there = await apiIn(person.page, beta, "GET", "/api/auth/session");
  expect(there.user.firstName).toBe(renamed);

  await person.context.close();
});

test("a first profile save keeps a time zone set in another tab", async ({ page, browser }) => {
  const person = await newLogin(page, browser, { role: "employee" });
  try {
    const profile = person.page;
    await profile.goto("/account");
    await expect(profile.getByLabel("First Name")).toHaveValue(person.firstName);
    const session = async () => (await api(profile, "GET", "/api/auth/session")).user;
    expect((await session()).timezone).toBe("");
    await api(profile, "PUT", "/api/auth/profile", { timezone: "Asia/Tokyo" });
    await profile.getByLabel("Phone", { exact: true }).fill("555-0142");
    await profile.getByRole("button", { name: "Save Profile" }).click();
    await expect(profile.getByText("Profile saved")).toBeVisible();
    expect(await session()).toMatchObject({ phone: "555-0142", timezone: "Asia/Tokyo" });
    await expect(profile.getByText("Asia/Tokyo", { exact: true })).toBeVisible();
  } finally {
    await person.context.close();
  }
});

test("signing out stops this browser's push notifications, also when it is slow to answer", async ({
  page,
  browser,
}) => {
  const person = await newLogin(page, browser, { role: "owner" });
  await person.page.goto("/");
  await person.page.evaluate(() => navigator.serviceWorker.ready.then(() => null));
  // A made-up subscription: nothing is ever sent to it.
  const endpoint = "https://push.example.com/device-1";
  await person.page.evaluate((url) => {
    const sub = { endpoint: url, unsubscribe: async () => true };
    PushManager.prototype.getSubscription = () =>
      new Promise((resolve) => setTimeout(() => resolve(sub as never), 700));
  }, endpoint);
  const logout = person.page.waitForRequest((r) => r.url().endsWith("/api/auth/logout"));
  await person.page.getByRole("button", { name: "Account menu" }).click();
  await person.page.getByRole("button", { name: "Sign out" }).click();
  expect((await logout).postData() ?? "nothing sent").toContain(endpoint);
  await expect(person.page.getByLabel("Email or username")).toBeVisible();
  await person.context.close();
});

test("My Account: a new sign-in email takes effect only from the link sent to it", async ({
  page,
  browser,
}) => {
  const person = await newLogin(page, browser, { role: "employee", name: firstName("Casey") });
  const newEmail = email("casey-new");

  await person.page.goto("/account");
  await expect(person.page.getByLabel("First Name")).toHaveValue(person.firstName);
  const since = Date.now() - 1000;
  await person.page.getByLabel("Account Email").fill(newEmail);
  // The current password is asked for, and a wrong one is refused.
  const current = person.page.getByLabel("Current Password (to change your email)");
  await current.fill("not-the-password");
  await person.page.getByRole("button", { name: "Save Profile" }).click();
  await expect(person.page.getByText(/Enter your current password/).first()).toBeVisible();
  await current.fill(person.password);
  await person.page.getByRole("button", { name: "Save Profile" }).click();
  await expect(person.page.getByText(`We sent a link to ${newEmail}`)).toBeVisible();

  // Until the link is opened, the old address is still the sign-in, and it was told.
  let session = await api(person.page, "GET", "/api/auth/session");
  expect(session.user.email).toBe(person.email);
  await waitForEmail(
    since,
    (text) =>
      text.includes(`Hi ${person.firstName},`) && text.includes("asked to change its sign-in"),
  );
  const mail = await waitForEmail(
    since,
    (text) =>
      text.includes(`Hi ${person.firstName},`) &&
      text.includes("with this address from now on") &&
      text.includes("/account?verify="),
  );

  await person.page.goto(linkIn(mail, "/account?verify="));
  await expect(person.page.getByRole("status").filter({ hasText: "sign-in email" })).toContainText(
    `Your sign-in email is now ${newEmail}`,
  );
  session = await api(person.page, "GET", "/api/auth/session");
  expect(session.user.email).toBe(newEmail);
  // The link works once.
  await api(
    person.page,
    "POST",
    "/api/auth/verify-email",
    { token: new URL(linkIn(mail, "/account?verify=")).searchParams.get("verify") },
    { expectStatus: 400 },
  );

  // Signing in: the new address works, the old one doesn't.
  const fresh = await browser.newContext({ storageState: { cookies: [], origins: [] } });
  const signIn = await fresh.newPage();
  await signIn.goto("/login");
  await signIn.getByLabel("Email or username").fill(person.email);
  await signIn.getByLabel("Password").fill(person.password);
  await signIn.getByRole("button", { name: "Sign in" }).click();
  await expect(signIn.getByRole("alert")).toBeVisible();
  await signIn.getByLabel("Email or username").fill(newEmail);
  await signIn.getByRole("button", { name: "Sign in" }).click();
  await expect(signIn.getByRole("button", { name: "Account menu" })).toBeVisible();
  await fresh.close();

  await person.context.close();
});
