import type { Locator } from "@playwright/test";
import { clientFromOwnAddress } from "./client-helpers";
import {
  api,
  create,
  createClient,
  createInvoice,
  expect,
  signInToPortal,
  test,
  uniq,
} from "./helpers";

async function expectThreeLinesFit(box: Locator) {
  await box.fill("1\n2\n3");
  expect(await box.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeLessThanOrEqual(0);
  await box.fill("");
}

for (const kind of ["invoice", "estimate"] as const) {
  test(`History and Comments on an ${kind}: a comment keeps its lines, and the cards are evenly spaced`, async ({
    page,
  }) => {
    const client = await createClient(page);
    const doc =
      kind === "invoice"
        ? await createInvoice(page, client.sourceId, 40)
        : await create(page, "estimates", {
            clientSourceId: client.sourceId,
            lines: [{ name: "Design", qty: 1, unitCost: 40 }],
          });
    await api(page, "POST", "/api/agreements", {
      title: "Services",
      bodyHtml: "<p>Terms</p>",
      clientSourceId: client.sourceId,
      [`${kind}SourceId`]: doc.sourceId,
    });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`/${kind}s/${doc.sourceId}`);

    const box = page.getByRole("textbox", { name: "Comment", exact: true });
    const add = page.getByRole("button", { name: "Add Comment" });
    const reply = page.getByRole("textbox", { name: "Reply to the client" });
    for (const field of [box, reply]) await expectThreeLinesFit(field);
    await box.fill("  \n ");
    await expect(add).toBeDisabled();
    await box.fill("Called the client.");
    await box.press("Enter");
    await box.pressSequentially("Sent a new copy.");
    await expect(box).toHaveValue("Called the client.\nSent a new copy.");
    await add.click();
    await expect(box).toHaveValue("");
    const posted = page
      .locator(`#${kind}-history-body`)
      .getByText("Called the client.\nSent a new copy.");
    await expect(posted).toBeVisible();
    // innerText has the line break only when the page shows it.
    expect(await posted.innerText()).toBe("Called the client.\nSent a new copy.");
    // A comment is marked as one; what happened to the document isn't.
    await expect(page.locator(".history-comment")).toHaveCount(1);
    await expect(page.locator(".history-comment")).toContainText("Comment");

    // Too long: said while typing, not after Add Comment.
    await box.fill("x".repeat(2003));
    await expect(page.getByRole("alert")).toContainText("This one is 3 over.");
    await expect(add).toBeDisabled();
    await box.fill("x".repeat(2000));
    await expect(page.getByRole("alert")).toHaveCount(0);
    await expect(add).toBeEnabled();

    const column = page.locator(".doc-side");
    await expect(column.getByRole("heading", { name: "Agreements" })).toBeVisible();
    const gaps = await column.evaluate((side) => {
      const cards = [...side.children].map((card) => card.getBoundingClientRect());
      return cards.slice(1).map((card, i) => Math.round(card.top - cards[i].bottom));
    });
    expect(gaps.length).toBeGreaterThanOrEqual(2);
    expect(new Set(gaps), `gaps ${gaps.join(", ")}`).toEqual(new Set([24]));
  });
}

test("the client's comment, project reply and decline reason boxes show three lines", async ({
  page,
  browser,
}) => {
  const client = await createClient(page);
  const { sourceId: clientSourceId } = client;
  const invoice = await createInvoice(page, clientSourceId, 40);
  const project = await create(page, "projects", {
    clientSourceId,
    title: uniq("Brand refresh"),
    clientAccess: true,
  });
  const { data: agreement } = await api(page, "POST", "/api/agreements", {
    title: uniq("Design agreement"),
    bodyHtml: "<p>Design a logo.</p>",
    clientSourceId,
    signers: [{ name: "J. Client", email: client.email }],
  });
  await api(page, "POST", `/api/agreements/${agreement.sourceId}/send`, {});
  const { url } = await api(page, "GET", `/api/invoices/${invoice.sourceId}/share-link`);

  await page.goto(`/projects/${project.sourceId}`);
  await page.getByRole("tab", { name: "Discussion" }).click();
  await page.getByLabel("Write a post").fill("First drafts");
  await page.getByRole("button", { name: "Post", exact: true }).click();
  const post = page.getByRole("listitem").filter({ hasText: "First drafts" });
  await post.getByRole("button", { name: /^Reply/ }).click();
  await expectThreeLinesFit(post.getByRole("textbox", { name: /^Reply to/ }));

  const { page: visitor, context } = await clientFromOwnAddress(browser);
  await visitor.goto(url);
  await expectThreeLinesFit(visitor.getByRole("textbox", { name: "Write a comment…" }));

  await signInToPortal(visitor, client.email);
  await visitor.getByRole("tab", { name: /^Projects/ }).click();
  await visitor
    .getByRole("row", { name: project.title })
    .getByRole("button", { name: "View" })
    .click();
  const shared = visitor.getByRole("listitem").filter({ hasText: "First drafts" });
  await shared.getByRole("button", { name: /^Reply/ }).click();
  await expectThreeLinesFit(shared.getByRole("textbox"));

  await visitor.goto(`/portal/agreements/${agreement.sourceId}`);
  await visitor.getByRole("button", { name: "Decline" }).click();
  await expectThreeLinesFit(visitor.locator("#decline-reason"));
  await context.close();
});
