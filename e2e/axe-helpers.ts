import AxeBuilder from "@axe-core/playwright";
import type { Page, TestInfo } from "@playwright/test";
import { expect } from "./helpers";

/**
 * axe-core on part of a page (a dialog, the inbox), as a11y.spec.ts does for whole pages: any
 * `serious` or `critical` WCAG 2.2 A/AA violation fails the test; `moderate` and `minor` ones are
 * attached to the report.
 */
const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];
const FAILING_IMPACTS = new Set(["serious", "critical"]);

export async function expectNoSeriousViolations(
  page: Page,
  label: string,
  testInfo: TestInfo,
  include?: string,
) {
  let builder = new AxeBuilder({ page }).withTags(TAGS);
  if (include) builder = builder.include(include);
  const results = await builder.analyze();
  const describe = (v: (typeof results.violations)[number]) =>
    `${v.impact} ${v.id}: ${v.help}\n${v.nodes
      .slice(0, 5)
      .map((n) => `    ${n.target.join(" ")}  ${n.failureSummary?.split("\n").join(" ") ?? ""}`)
      .join("\n")}`;
  const failing = results.violations.filter((v) => FAILING_IMPACTS.has(v.impact ?? ""));
  const other = results.violations.filter((v) => !FAILING_IMPACTS.has(v.impact ?? ""));
  if (other.length)
    await testInfo.attach(`axe ${label} (moderate)`, {
      body: other.map(describe).join("\n"),
      contentType: "text/plain",
    });
  expect(failing.map(describe), `${label} (${page.url()})`).toEqual([]);
}
