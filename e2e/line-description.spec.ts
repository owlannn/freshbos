import { create, createClient, expect, test } from "./helpers";

/** The description was a one-line field: it hid long text, and typing in it dropped line breaks. */
test("an invoice line's description and the notes show all their text and keep their lines", async ({
  page,
}) => {
  const client = await createClient(page);
  const text = Array.from({ length: 12 }, (_, i) => `Step ${i + 1} of the work`).join("\n");
  const invoice = await create(page, "invoices", {
    clientSourceId: client.sourceId,
    lines: [{ name: "Work", description: text, qty: 1, unitCost: 100 }],
  });
  await page.goto(`/invoices/${invoice.sourceId}/edit`);
  const description = page.getByPlaceholder("Optional line item description...").first();
  const notes = page.getByRole("textbox", { name: "Notes" });
  await expect(description).toHaveValue(text);
  await notes.fill(text);
  for (const box of [description, notes])
    expect(await box.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeLessThanOrEqual(1);

  const before = (await description.boundingBox())!.height;
  await description.fill(`${text}\nOne more line`);
  await expect.poll(async () => (await description.boundingBox())!.height).toBeGreaterThan(before);
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/invoices/${invoice.sourceId}$`));
  await expect(page.locator(".ui-paper-line-desc").first()).toHaveText(`${text}\nOne more line`, {
    useInnerText: true,
  });
});
