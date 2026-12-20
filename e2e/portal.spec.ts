import { api, create, createClient, expect, simulatedEmailsSince, test } from "./helpers";

test("client accepts an estimate with an e-signature, then sees it in the client portal", async ({
  page,
  browser,
}) => {
  const client = await createClient(page);
  const estimate = await create(page, "estimates", {
    clientSourceId: client.sourceId,
    status: "draft",
    lines: [{ name: "Brand workshop", qty: 1, unitCost: 1500 }],
  });

  // The owner sends it; the email (logged) links to the client's view of the estimate.
  await page.goto(`/estimates/${estimate.sourceId}`);
  await page.getByRole("button", { name: "Send..." }).click();
  await page.getByRole("button", { name: /^Send Estimate/ }).click();
  await expect
    .poll(async () => {
      const { data } = await api(
        page,
        "GET",
        `/api/emails?entityType=estimate&entitySourceId=${estimate.sourceId}`,
      );
      return data.length;
    })
    .toBe(1);
  const { data: emails } = await api(
    page,
    "GET",
    `/api/emails?entityType=estimate&entitySourceId=${estimate.sourceId}`,
  );
  const link = /https?:\/\/\S+\/view\/estimate\/\S+/.exec(emails[0].body)?.[0];
  expect(link, "the estimate email links to the estimate").toBeTruthy();

  // The client, signed out, opens the link and accepts with a typed signature.
  const clientContext = await browser.newContext({ storageState: { cookies: [], origins: [] } });
  const clientPage = await clientContext.newPage();
  await clientPage.goto(link!);
  await expect(clientPage.getByRole("main")).toContainText("$1,500.00");
  const accept = clientPage.getByRole("button", { name: "Accept and sign" });
  await expect(accept).toBeDisabled();
  await clientPage.getByLabel("Your full name").fill("Jane Client");
  await clientPage
    .getByRole("checkbox", {
      name: "I agree to sign this document electronically and accept its terms.",
    })
    .check();
  await accept.click();
  await expect(clientPage.getByRole("main")).toContainText(/accepted/i);
  await expect(clientPage.getByRole("main")).toContainText("Jane Client");

  // The owner sees it accepted, with the signature.
  await expect
    .poll(
      async () =>
        (await api(page, "GET", `/api/resources/estimates/${estimate.sourceId}`)).data.status,
    )
    .toBe("accepted");
  await page.reload();
  await expect(page.getByRole("main")).toContainText(/accepted/i);
  await expect(page.getByRole("main")).toContainText("Jane Client");

  // Client portal: sign in with the emailed one-time link and find the estimate there.
  const since = Date.now() - 1000;
  await clientPage.goto("/portal");
  await clientPage.getByLabel("Email").fill(client.email);
  await clientPage.getByRole("button", { name: "Email me a sign-in link" }).click();
  await expect(clientPage.getByRole("main")).toContainText(/emailed a sign-in link/);
  let signIn: string | undefined;
  await expect
    .poll(() => {
      signIn = simulatedEmailsSince(since)
        .map((text) => /https?:\/\/\S+\/portal#token=\S+/.exec(text)?.[0])
        .find(Boolean);
      return signIn;
    })
    .toBeTruthy();
  await clientPage.goto(signIn!);
  // The link asks for a click first, so an email scanner opening it doesn't use it up.
  await clientPage.getByRole("button", { name: "Continue" }).click();
  const portal = clientPage.getByRole("main");
  await expect(portal).toContainText(client.organization);
  await portal.getByText("Estimates (1)").click();
  await expect(portal).toContainText(estimate.estimateNumber);
  await expect(portal).toContainText(/accepted/i);
  await clientContext.close();
});
