import { api, createClient, expect, test } from "./helpers";

// After a FreshBooks import: its API doesn't list retainers, only which clients have one (#435).
// The list itself is tested with the fake FreshBooks in src/server/freshbooks/import-e2e.test.ts;
// here its answer names a real client that has no retainer until the form saves one.
test("a retainer to set up again: the Retainers page links to the client's form, then drops it", async ({
  page,
}) => {
  const client = await createClient(page);
  const retainers = async () =>
    (
      await api<{ data: Array<{ clientSourceId: string; startDate: string }> }>(
        page,
        "GET",
        "/api/resources/retainers",
      )
    ).data.filter((r) => r.clientSourceId === client.sourceId);
  await page.route("**/api/retainers/setup", async (route) => {
    const done = (await retainers()).length > 0;
    await route.fulfill({
      json: { data: done ? [] : [{ sourceId: client.sourceId, name: client.organization }] },
    });
  });

  await page.goto("/retainers");
  const notice = page.getByRole("region", { name: "Retainers to set up" });
  await expect(notice).toContainText("These clients have a retainer in FreshBooks");
  await expect(
    notice.getByRole("button", { name: `No longer needed for ${client.organization}` }),
  ).toBeVisible();
  await notice.getByRole("link", { name: `Set Up Retainer for ${client.organization}` }).click();

  // The client's own Set Up Retainer form, open; a reload wouldn't open it again.
  const fee = page.getByRole("textbox", { name: "Monthly Fee" });
  await expect(fee).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`/clients/${client.sourceId}$`));
  await fee.fill("500");
  await page.getByRole("button", { name: "Activate Retainer" }).click();
  await expect(fee).toBeHidden();
  await expect.poll(async () => (await retainers()).length).toBe(1);

  await page.goto("/retainers");
  await expect(page.getByRole("heading", { name: "Retainers", exact: true })).toBeVisible();
  await expect(page.getByRole("main")).toContainText(client.organization);
  await expect(notice).toBeHidden();
});
