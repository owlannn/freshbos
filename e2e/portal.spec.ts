import { api, create, createClient, createInvoice, expect, test, signInToPortal } from "./helpers";
import { clientFromOwnAddress } from "./client-helpers";
import { enableStripe, MOCK_STRIPE, NO_MOCK_STRIPE } from "./stripe-helpers";

test("paying several invoices checks each amount and resets on Select all and Back", async ({
  page,
  browser,
}) => {
  test.skip(!MOCK_STRIPE, NO_MOCK_STRIPE);
  await enableStripe(page);
  const client = await createClient(page);
  const partial = { allowPartialPayments: true };
  const one = await createInvoice(page, client.sourceId, 75.55, partial);
  const two = await createInvoice(page, client.sourceId, 30, partial);
  const { page: portal, context } = await clientFromOwnAddress(browser);
  await portal.route("**/api/portal/pay-saved?*", (route) =>
    route.fulfill({
      json: { methods: [{ id: "visa", kind: "card", brand: "visa", last4: "4242" }] },
    }),
  );
  await signInToPortal(portal, client.email);
  await portal.getByLabel(`Select invoice ${one.invoiceNumber}`).check();
  const amount = portal.getByLabel(`Amount to pay (${one.invoiceNumber})`);
  const pay = portal.getByRole("button", { name: /^Pay( |$)/ }).and(portal.locator(".primary"));
  const saved = portal.getByRole("button", { name: "Pay with Visa ending 4242" });
  await expect(saved).toBeVisible();
  await amount.fill("65.555");
  await expect(amount).toHaveAccessibleDescription("Up to 2 decimals.");
  await expect(pay).toBeDisabled();
  await expect(saved).toHaveCount(0);

  // A refused value equal to the balance as a number still needs its text reset.
  await amount.fill("75.550");
  await portal.getByLabel("Select all", { exact: true }).check();
  await expect(amount).toHaveValue("$75.55");
  await expect(saved).toBeVisible();
  const other = portal.getByLabel(`Amount to pay (${two.invoiceNumber})`);
  await amount.fill("0.01");
  await other.fill("31");
  await expect(amount).toHaveAccessibleDescription("Enter an amount between $0.50 and $75.55.");
  await expect(other).toHaveAccessibleDescription("Enter an amount between $0.50 and $30.00.");
  await amount.fill("10");
  await expect(pay).toBeDisabled();
  await other.fill("20");
  await expect(saved).toBeVisible();
  await expect(pay).toHaveText("Pay $30.00");

  await portal.route("**/api/portal/checkout", (route) =>
    route.fulfill({ json: { url: "#checkout-held" } }),
  );
  await pay.click();
  await expect(portal).toHaveURL(/#checkout-held$/);
  await expect(saved).toBeDisabled();
  await portal.evaluate(() =>
    window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })),
  );
  await expect(pay).toBeEnabled();
  await expect(saved).toBeEnabled();
  await context.close();
});

test("a renewed card with the same number is told apart from the old one by its expiry", async ({
  page,
  browser,
}) => {
  test.skip(!MOCK_STRIPE, NO_MOCK_STRIPE);
  await enableStripe(page);
  const client = await createClient(page);
  const invoice = await createInvoice(page, client.sourceId, 80);
  const { page: portal, context } = await clientFromOwnAddress(browser);
  const visa = { kind: "card", brand: "visa", last4: "4242", expMonth: 4 };
  await portal.route("**/api/portal/pay-saved?*", (route) =>
    route.fulfill({
      json: {
        methods: [
          { ...visa, id: "renewed", expYear: 2035 },
          { ...visa, id: "old", expYear: 2031 },
        ],
      },
    }),
  );
  const names = ["Visa ending 4242 · Expires 04/2035", "Visa ending 4242 · Expires 04/2031"];
  await signInToPortal(portal, client.email);
  await portal.getByLabel(`Select invoice ${invoice.invoiceNumber}`).check();
  for (const name of names)
    await expect(portal.getByRole("radio", { name, exact: true })).toBeVisible();
  const { url } = await api(page, "GET", `/api/invoices/${invoice.sourceId}/share-link`);
  await portal.goto(url);
  for (const name of names)
    await expect(portal.getByRole("radio", { name, exact: true })).toBeVisible();
  await context.close();
});

test("portal partial payments explain the currency step", async ({ page, browser }) => {
  test.skip(!MOCK_STRIPE, NO_MOCK_STRIPE);
  await enableStripe(page);
  const client = await createClient(page);
  const kwd = await createInvoice(page, client.sourceId, 80, { allowPartialPayments: true });
  const yen = await createInvoice(page, client.sourceId, 800, {
    allowPartialPayments: true,
    currencyCode: "JPY",
  });
  const { page: portal, context } = await clientFromOwnAddress(browser);
  // The mock US account doesn't take KWD. Show one payable invoice as KWD.
  await portal.route("**/api/portal/documents", async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    for (const invoice of body.data.invoices) {
      if (invoice.invoiceNumber === kwd.invoiceNumber) invoice.currencyCode = "KWD";
    }
    await route.fulfill({ response, json: body });
  });
  await signInToPortal(portal, client.email);
  const selectYen = portal.getByLabel(`Select invoice ${yen.invoiceNumber}`);
  await selectYen.check();
  const amount = portal.getByLabel(/Amount to pay/);
  await expect(amount).toHaveValue("¥800");
  await expect(portal.getByRole("button", { name: "Pay ¥800" })).toBeEnabled();
  await selectYen.uncheck();
  await portal.getByLabel(`Select invoice ${kwd.invoiceNumber}`).check();
  await amount.fill("10.005");
  await expect(amount).toHaveAccessibleDescription(/KWD.*steps of 0\.010/);
  await expect(portal.getByRole("button", { name: /^Pay( |$)/ })).toBeDisabled();
  await amount.fill("10.010");
  await expect(portal.getByRole("button", { name: /^Pay( |$)/ })).toBeEnabled();
  await context.close();
});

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
  const sendDialog = page.getByRole("dialog", { name: /^Send Estimate/ });
  // Wait for the client query to populate To before submitting: clicking Send Estimate while the
  // required To input is still empty is blocked by browser form validation (#1019).
  await expect(sendDialog.getByPlaceholder("client@example.com")).toHaveValue(client.email);
  await sendDialog.getByRole("button", { name: /^Send Estimate/ }).click();
  await expect(sendDialog).toBeHidden();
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
  const { context: clientContext, page: clientPage } = await clientFromOwnAddress(browser);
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
  const comment = clientPage.getByPlaceholder("Write a comment…");
  await comment.fill("Please send a copy.");
  await api(page, "PUT", `/api/resources/estimates/${estimate.sourceId}`, {
    lines: [{ name: "Brand workshop", qty: 1, unitCost: 1800 }],
  });
  await accept.click();
  await expect(clientPage.getByRole("alert")).toContainText("This document changed");
  await expect(clientPage.getByRole("main")).toContainText("$1,800.00");
  await expect(clientPage.getByLabel("Your full name")).toHaveValue("Jane Client");
  await expect(comment).toHaveValue("Please send a copy.");
  await expect(accept).toBeDisabled();
  await clientPage.getByRole("checkbox").check();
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
  await expect(page.getByRole("main")).toContainText("Accepted and signed by Jane Client");

  // Client portal: sign in with the emailed one-time link and find the estimate there.
  await signInToPortal(clientPage, client.email);
  const portal = clientPage.getByRole("main");
  await expect(portal).toContainText(client.organization);
  await portal.getByRole("tab", { name: "Estimates (1)" }).click();
  await expect(portal).toContainText(estimate.estimateNumber);
  await expect(portal).toContainText(/accepted/i);
  await clientContext.close();
});
