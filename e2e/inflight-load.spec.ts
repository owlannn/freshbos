import type { Page, Route } from "@playwright/test";
import { create, expect, test, uniq } from "./helpers";

/**
 * Holds back the first GET that matches `path` until `release()` is called, as an uneven connection
 * can. `delivered` resolves once the held, older answer has reached the page.
 */
async function holdFirstLoad(page: Page, path: (url: URL) => boolean) {
  let release!: () => void;
  const released = new Promise<void>((done) => (release = done));
  let delivered!: () => void;
  const deliveredPromise = new Promise<void>((done) => (delivered = done));
  let held = false;
  await page.route(
    (url) => path(url),
    async (route: Route) => {
      if (held || route.request().method() !== "GET") return route.fallback();
      held = true;
      const response = await route.fetch();
      await released;
      await route.fulfill({ response });
      delivered();
    },
  );
  return { release, delivered: deliveredPromise };
}

test("a post made while the discussion is still loading stays on the page (#1241)", async ({
  page,
}) => {
  const project = await create(page, "projects", { title: uniq("Slow discussion project") });
  const commentsPath = `/api/projects/${project.sourceId}/comments`;
  const held = await holdFirstLoad(page, (url) => url.pathname === commentsPath);

  await page.goto(`/projects/${project.sourceId}`);
  await page.getByRole("tab", { name: "Discussion" }).click();
  const post = uniq("Posted during the first load");
  await page.getByLabel("Write a post").fill(post);
  const posted = page.waitForResponse(
    (r) => new URL(r.url()).pathname === commentsPath && r.request().method() === "POST",
  );
  await page.getByRole("button", { name: "Post", exact: true }).click();
  await posted;
  const item = page.getByRole("listitem").filter({ hasText: post });
  await expect(item).toBeVisible();

  // The first load, read before the post, now finishes. It must not replace the post.
  held.release();
  await held.delivered;
  await page.waitForTimeout(500);
  await expect(item).toBeVisible();
  await expect(page.getByText("No messages yet.")).toHaveCount(0);

  // A reply right after still lands in the same thread.
  await item.getByRole("button", { name: /^Reply/ }).click();
  const reply = uniq("Reply after the slow load");
  await item.getByRole("textbox", { name: /^Reply to/ }).fill(reply);
  await item.getByRole("button", { name: "Post reply" }).click();
  await expect(item.getByRole("list", { name: /^Replies to/ })).toContainText(reply);
});

test("a template created while the templates list is still loading shows up (#1241)", async ({
  page,
}) => {
  const held = await holdFirstLoad(
    page,
    (url) => url.pathname === "/api/agreements/templates" && !url.searchParams.has("deleted"),
  );

  await page.goto("/agreements");
  await page.getByRole("tab", { name: /Templates/ }).click();
  await page.getByRole("button", { name: "New template", exact: true }).click();
  const name = uniq("Template made during the first load");
  await page.getByRole("textbox", { name: "Template name" }).fill(name);
  const created = page.waitForResponse(
    (r) =>
      new URL(r.url()).pathname === "/api/agreements/templates" && r.request().method() === "POST",
  );
  await page.getByRole("button", { name: "Save template", exact: true }).click();
  await created;

  // The first load, read before the create, finishes after it.
  held.release();
  await held.delivered;
  await expect(page.getByRole("row", { name: new RegExp(name) })).toBeVisible();
});
