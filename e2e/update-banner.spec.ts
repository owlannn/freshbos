import { expectNoSeriousViolations } from "./axe-helpers";
import { expect, test } from "./helpers";
import type { Page } from "@playwright/test";

/**
 * The update banner (src/client/components/UpdateBanner.tsx): one Update button that opens the two
 * steps on GitHub, or the How to update page when the copy's repository isn't known. The update
 * check is faked: the real one asks GitHub.
 */
const links = {
  pullRequest:
    "https://github.com/your-name/freshbos/pulls?q=is%3Apr%20is%3Aopen%20head%3Afreshbos-update",
  runWorkflow: "https://github.com/your-name/freshbos/actions/workflows/update-freshbos.yml",
};
const howToUpdateUrl = "https://github.com/wesbos/freshbos/blob/main/docs/updating.md";

// The off-site backup and access review banners share the class.
const updateBanner = (page: Page) => page.locator(".update-banner", { hasText: /Freshbos \d/ });

async function fakeUpdate(page: Page, overrides: Record<string, unknown> = {}) {
  await page.route("**/api/system/update", (route) =>
    route.fulfill({
      json: {
        current: { version: "0.8.7", commit: "abc1234" },
        latest: {
          version: "0.8.8",
          url: "https://github.com/wesbos/freshbos/releases/tag/v0.8.8",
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
  await expect(banner).toContainText("Freshbos 0.8.8 is ready.");
  await expect(banner).not.toContainText(/pull request|0\.8\.7/i);
  await expect(banner.getByRole("button", { name: "Update" })).toHaveCount(1);
  await expect(banner.getByRole("link")).toHaveText(["What's new"]);

  const update = banner.getByRole("button", { name: "Update" });
  await update.click();
  const panel = page.getByRole("dialog", { name: "Update Freshbos" });
  await expect(panel).toContainText("You have 0.8.7. The new version is 0.8.8.");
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
  expect(await page.evaluate(() => localStorage.getItem("freshbos:update-dismissed"))).toBe(
    "0.8.8",
  );

  await page.unroute("**/api/system/update");
  await fakeUpdate(page, {
    latest: {
      version: "0.8.9",
      url: "https://github.com/wesbos/freshbos/releases",
      publishedAt: null,
      name: null,
    },
  });
  await page.reload();
  await expect(banner).toContainText("Freshbos 0.8.9 is ready.");
});

test("a release with a security fix says so in the banner", async ({ page }) => {
  await fakeUpdate(page, { security: true });
  await page.goto("/");
  await expect(page.locator(".update-banner-security")).toContainText(
    "Security update: Freshbos 0.8.8 is ready.",
  );
});
