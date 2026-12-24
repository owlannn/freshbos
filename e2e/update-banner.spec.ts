import { readFileSync } from "node:fs";
import { expectNoSeriousViolations } from "./axe-helpers";
import { expect, test } from "./helpers";
import type { Page } from "@playwright/test";

/**
 * The update banner (src/client/components/UpdateBanner.tsx): one Update button that opens the two
 * steps on GitHub, or the How to update page when the copy's repository isn't known. The update
 * check is faked: the real one asks GitHub.
 */
// The running version has to be the real one: the banner compares it with the front end's (#1212).
const running = (
  JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf-8")) as {
    version: string;
  }
).version;

const links = {
  pullRequest:
    "https://github.com/your-name/freshbos/pulls?q=is%3Apr%20is%3Aopen%20head%3Afreshbos-update",
  runWorkflow: "https://github.com/your-name/freshbos/actions/workflows/update-freshbos.yml",
};
const howToUpdateUrl = "https://github.com/wesbos/freshbos/blob/main/docs/updating.md";

// The off-site backup and access review banners share the class.
const updateBanner = (page: Page) => page.locator(".update-banner", { hasText: /BosBooks \d/ });

async function fakeUpdate(page: Page, overrides: Record<string, unknown> = {}) {
  await page.route("**/api/system/update", (route) =>
    route.fulfill({
      json: {
        current: { version: running, commit: "abc1234" },
        latest: {
          version: "99.0.0",
          url: "https://github.com/wesbos/freshbos/releases/tag/v99.0.0",
          publishedAt: null,
          name: null,
        },
        updateAvailable: true,
        security: false,
        howToUpdateUrl,
        updateLinks: links,
        ...overrides,
      },
    }),
  );
}

test("the update banner has one Update button, which opens the two steps on GitHub", async ({
  page,
}, testInfo) => {
  await fakeUpdate(page);
  await page.goto("/");
  const banner = updateBanner(page);
  await expect(banner).toContainText("BosBooks 99.0.0 is ready.");
  await expect(banner).not.toContainText(/pull request/i);
  await expect(banner.getByRole("button", { name: "Update" })).toHaveCount(1);
  await expect(banner.getByRole("link")).toHaveText(["What's new"]);

  const update = banner.getByRole("button", { name: "Update" });
  await update.click();
  const panel = page.getByRole("dialog", { name: "Update BosBooks" });
  await expect(panel).toContainText(`You have ${running}. The new version is 99.0.0.`);
  const ready = panel.getByRole("link", { name: "Get the update ready" });
  await expect(ready).toHaveAttribute("href", links.runWorkflow);
  await expect(ready).toHaveAttribute("target", "_blank");
  await expect(ready).toBeFocused();
  const install = panel.getByRole("link", { name: "Install it" });
  await expect(install).toHaveAttribute("href", links.pullRequest);
  await expect(install).toHaveAttribute("target", "_blank");
  await expect(panel.locator("ol > li")).toHaveCount(2);
  await expect(panel.locator("ol > li").first()).toContainText("It takes about a minute.");
  await expectNoSeriousViolations(page, "Update panel", testInfo, '[role="dialog"]');

  await page.keyboard.press("Escape");
  await expect(panel).toBeHidden();
  await expect(update).toBeFocused();
});

test("without the copy's repository, Update opens How to update instead of the panel", async ({
  page,
}) => {
  await fakeUpdate(page, { updateLinks: null });
  await page.goto("/");
  const banner = updateBanner(page);
  await expect(banner.getByRole("link", { name: "Update", exact: true })).toHaveAttribute(
    "href",
    howToUpdateUrl,
  );
  await expect(banner.getByRole("button", { name: "Update" })).toHaveCount(0);
});

test("dismissing the update banner hides it until the next release", async ({ page }) => {
  await fakeUpdate(page);
  await page.goto("/");
  const banner = updateBanner(page);
  await banner.getByRole("button", { name: "Dismiss until the next release" }).click();
  await expect(banner).toBeHidden();
  const checked = page.waitForResponse("**/api/system/update");
  await page.reload();
  await checked;
  await expect(page.getByRole("heading", { name: "Dashboard" })).toBeVisible();
  await expect(banner).toBeHidden();
  expect(await page.evaluate(() => localStorage.getItem("bosbooks:update-dismissed"))).toBe(
    "99.0.0",
  );

  await page.unroute("**/api/system/update");
  await fakeUpdate(page, {
    latest: {
      version: "99.0.1",
      url: "https://github.com/wesbos/freshbos/releases",
      publishedAt: null,
      name: null,
    },
  });
  await page.reload();
  await expect(banner).toContainText("BosBooks 99.0.1 is ready.");
});

test("a release with a security fix says so in the banner", async ({ page }) => {
  await fakeUpdate(page, { security: true });
  await page.goto("/");
  await expect(page.locator(".update-banner-security")).toContainText(
    "Security update: BosBooks 99.0.0 is ready.",
  );
});

test("while the server still runs the previous version, the banner says the update is finishing", async ({
  page,
}) => {
  await page.clock.install();
  await fakeUpdate(page, {
    current: { version: "0.0.1", commit: "abc1234" },
    latest: {
      version: running,
      url: "https://github.com/wesbos/freshbos/releases",
      publishedAt: null,
      name: null,
    },
  });
  await page.goto("/");
  const banner = updateBanner(page);
  await expect(banner).toContainText(`BosBooks ${running} is installed and finishing its update.`);
  await expect(banner.getByRole("button")).toHaveCount(0);
  await expect(banner.getByRole("link")).toHaveCount(0);

  // The server switches: the next check, 30 seconds later, clears the banner.
  await page.unroute("**/api/system/update");
  await fakeUpdate(page, { latest: null, updateAvailable: false });
  await page.clock.runFor(31_000);
  await expect(banner).toBeHidden();
});

test("a page loaded before an update asks for a reload", async ({ page }) => {
  await fakeUpdate(page, {
    current: { version: "99.0.0", commit: "abc1234" },
    updateAvailable: false,
  });
  await page.goto("/");
  const banner = updateBanner(page);
  await expect(banner).toContainText("BosBooks 99.0.0 is installed. Reload the page to use it.");
  await expect(banner.getByRole("button", { name: "Reload" })).toBeVisible();
});
