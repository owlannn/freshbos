/**
 * A line's amount (quantity × price) and a tax (a percent of an amount) are worked out in one place, so
 * the page, the client's link, the print, the reports and the API can't differ by a cent. This fails when
 * a file works one out by hand. Use instead:
 *   - a line's amount: lineAmountIn or lineAmountMinor (money.ts)
 *   - a percent of an amount: percentOfMinor (money.ts); taxes on it: taxesOnAmountMinor (document-math.ts)
 *   - a document being edited: computeDocumentMath; a saved one: storedDocumentTotals (stored-totals.ts)
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { expect, it } from "vite-plus/test";

const PRICE = String.raw`(?:rate|cost|price|unitCost|unitCostAmount|unit_cost|unit_cost_amount)`;
const QTY = String.raw`(?:qty|quantity|hours)`;
const OPEN = String.raw`\(?(?:(?:Number|num|n)\()?[\w.]*?`;
const LINE = [
  new RegExp(String.raw`\b${QTY}\)*\s*\*\s*${OPEN}${PRICE}\b`, "i"),
  new RegExp(String.raw`\b${PRICE}\)*\s*\*\s*${OPEN}${QTY}\b`, "i"),
];
const MONEY = /tax|amount|amt\b|total|gross|base\b|price|cost|minor|cents|discount/i;
const PERCENT = [
  // amount * rate / 100, and a tax taken out of a total: / (100 + rate)
  new RegExp(
    String.raw`\*\s*${OPEN}(?:(?:rate|percent|pct)\w*|\br\d*)(?:\([^)]*\))?\)*\s*\/\s*100\b`,
    "i",
  ),
  /\/\s*\(100\s*\+/,
];
const byHand = (line: string) =>
  !/^\s*(?:\*|\/\/|\/\*)/.test(line) &&
  (LINE.some((re) => re.test(line)) || (MONEY.test(line) && PERCENT.some((re) => re.test(line))));

const ALLOWED = new Set([
  "src/shared/document-math.ts", // the rule itself
  "src/server/freshbooks/fake-freshbooks.ts", // stands in for FreshBooks, which does its own math
]);

it.each([
  "const amount = num(l.amount ?? qty * unitCost);",
  "const lineTotal = amt(l.amount) || rate * qty;",
  "amount: l.amount ?? l.qty * l.unitCost,",
  "const taxAmount1 = (amount * rawLineTaxPercent(l, 1)) / 100;",
  "const t1 = fmt2((num(lineAmt) * num(r1)) / 100, cur);",
  "const tax = (total * rate) / (100 + rate);",
  "const levy = (subtotal * rate) / 100;",
])("spots %s", (line) => expect(byHand(line)).toBe(true));

it.each([
  "const filled = totalWidth * progress / 100;",
  "const opacity = (alpha * percent) / 100;",
  "const zoom = width / (100 + padding);",
])("allows non-money arithmetic in %s", (line) => expect(byHand(line)).toBe(false));

const root = path.resolve(__dirname, "../..");
// Only skipped for a source archive (no .git entry), as in no-personal-data.test.ts.
it.skipIf(!existsSync(path.join(root, ".git")))("no file works out a line or a tax by hand", () => {
  const files = execFileSync("git", ["ls-files", "-z", "src"], { cwd: root, encoding: "utf-8" })
    .split("\0")
    .filter((f) => /\.tsx?$/.test(f) && !/\.test\.|^src\/db\/migrations/.test(f) && !ALLOWED.has(f))
    .filter((f) => existsSync(path.join(root, f)));
  expect(files.length).toBeGreaterThan(500);
  const found = files.flatMap((f) =>
    readFileSync(path.join(root, f), "utf-8")
      .split("\n")
      .flatMap((line, i) => (byHand(line) ? [`${f}:${i + 1} ${line.trim()}`] : [])),
  );
  expect(found).toEqual([]);
});
