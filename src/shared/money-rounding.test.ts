/**
 * Catch new hand-rounded amounts (#1315). Hundredths lose fils in KWD, allow fractions of a yen
 * in JPY and can be a cent off for floats like 1.005.
 */
import { globSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vite-plus/test";

const SRC = path.resolve(import.meta.dirname, "..");

const HELP =
  "For money use src/shared/money.ts with the currency (lineAmountIn, percentOfMinor, " +
  "roundMoney for storage, moneyText or moneyFractionDigits for display). " +
  "If it isn't money, raise the count in ALLOWED in src/shared/money-rounding.test.ts and say what it is.";

/** Existing calls by file, with what they round. */
const ALLOWED: Record<string, [count: number, what: string]> = {
  "client/components/kit/PaperDocument.tsx": [
    4,
    "deposit percent, balance, schedule base and total",
  ],
  "client/pages/ai-settings.tsx": [1, "AI cost, when the currency has no format"],
  "client/pages/expenses.tsx": [2, "receipt zoom"],
  "client/pages/forms.tsx": [1, "hours"],
  "client/pages/import-freshbooks.tsx": [1, "import progress"],
  "client/pages/ops/project-hours-chart.tsx": [1, "hours"],
  "client/pages/ops/project-rates-modals.tsx": [1, "hours"],
  "client/pages/projects.tsx": [1, "hours"],
  "client/pages/public-portal.tsx": [2, "sums in thousandths, exact in every currency"],
  "client/pages/reporting/dashboard-data.ts": [4, "sums in thousandths, exact in every currency"],
  "db/migrations.ts": [5, "old bill and recurring expense migrations"],
  "scripts/validate-migration.ts": [1, "invoice and payment totals printed by the CLI"],
  "server/ai/categorize.ts": [1, "a probability"],
  "server/freshbooks/client.ts": [1, "retry delay in milliseconds"],
  "server/ops/domain-mileage.ts": [3, "distances"],
  "server/repositories/reports.ts": [
    7,
    "hours, quantities, distances, sums, a tax base, report totals and a tax footnote",
  ],
  "server/services/auth-service.ts": [1, "hours"],
  "server/settings-store.ts": [1, "fallback when number formatting fails"],
  "shared/demo-data.ts": [1, "half of a demo invoice"],
  "shared/deposit.ts": [1, "payment limits in the currency's decimals"],
  "shared/late-payments.ts": [1, "late fees and tax rates at 4 decimals"],
  "shared/mileage.ts": [1, "a distance"],
  "shared/payment-schedule.ts": [3, "installment amounts and percents"],
  "shared/project-settings.ts": [1, "hours and markup percents"],
  "shared/time-invoice-lines.ts": [1, "hours"],
};

const CALL =
  /Math\.round\(|\.toFixed\(\s*(?:[23]|decimals|currencyDecimals|moneyDecimals|moneyScale)\b/g;
/** Include tax on a percentage base. Leave out `/ 1000` for milliseconds to seconds. */
const TO_DECIMALS = /\*\s*(?:(?:100|1_?000|10_?000|scaleFactor)\b|10\s*\*\*)|\/\s*\(?\s*100\b/;
/** A unit label directly after a template or JSX expression. */
const SHOWN_AS_OTHER = /^\s*\}\s*(?:%|(?:h|KB|MB|px|ms)\b)/;

/** One line number per call, including multiple calls on a line. */
function roundsByItself(code: string): number[] {
  // Comments become spaces, so line numbers stay right.
  const text = code.replaceAll(/\/\*[\s\S]*?\*\/|(?<!:)\/\/.*/g, (c) =>
    c.replaceAll(/[^\n]/g, " "),
  );
  const found: number[] = [];
  const add = (index: number) => found.push(text.slice(0, index).split("\n").length);
  for (const m of text.matchAll(CALL)) {
    let end = m.index + m[0].length;
    for (let depth = 1; depth > 0 && end < text.length; end++)
      depth += text[end] === "(" ? 1 : text[end] === ")" ? -1 : 0;
    const after = text.slice(end, end + 20);
    if (SHOWN_AS_OTHER.test(after)) continue;
    // In the rounded expression, or straight after it: Math.round(x) / 100.
    if (
      m[0].startsWith(".toFixed") ||
      TO_DECIMALS.test(text.slice(m.index, end)) ||
      /^\s*\/\s*100\b/.test(after)
    )
      add(m.index);
  }
  for (const m of text.matchAll(/\{[^{}]*\bstyle:\s*["']currency["'][^{}]*\}/g)) {
    if (/\b(?:minimum|maximum)FractionDigits:\s*[23]\b/.test(m[0])) add(m.index);
  }
  return found.sort((a, b) => a - b);
}

describe("rounding money", () => {
  it("notices rounding by hand, also over several lines", () => {
    expect(roundsByItself("const a = Math.round(total * percent) / 100;")).toEqual([1]);
    expect(roundsByItself("x;\nconst a = Math.round(\n  (n || 0) * 100,\n);")).toEqual([2]);
    expect(roundsByItself("[hours.toFixed(2), Number(amount.toFixed(2))]")).toEqual([1, 1]);
    expect(roundsByItself("Math.round((total * rate) / (100 + rate))")).toEqual([1]);
    expect(roundsByItself("Math.round(rate * 10_000)")).toEqual([1]);
    expect(roundsByItself("Math.round(fee * 10 ** moneyScale(code))")).toEqual([1]);
    expect(roundsByItself("Math.round(flat * scaleFactor) / scaleFactor")).toEqual([1]);
    expect(roundsByItself("amount.toFixed(currencyDecimals(code))")).toEqual([1]);
    expect(roundsByItself('{ style: "currency", currency, maximumFractionDigits: 2 }')).toEqual([
      1,
    ]);
    expect(roundsByItself('{ notation: "compact", maximumFractionDigits: 2 }')).toEqual([]);
    expect(roundsByItself("// Math.round(1.005 * 100)\nMath.round(ms / 1000)")).toEqual([]);
    expect(roundsByItself("Math.round(width) + roundMoney(total, currency)")).toEqual([]);
    expect(roundsByItself("`${hours.toFixed(2)}h, ${Math.round(share * 100)}%`")).toEqual([]);
    expect(roundsByItself("`${kb.toFixed(2)} KB, ${Math.round(delay * 1000)}ms`")).toEqual([]);
  });

  it("is left to the shared helpers", () => {
    const problems: string[] = [];
    const files = globSync("**/*.{ts,tsx}", {
      cwd: SRC,
      // PDF drawing rounds coordinates and colors all the time.
      exclude: [
        "**/*.test.{ts,tsx}",
        "server/freshbooks/fake-freshbooks.ts",
        "server/services/pdf-*.ts",
      ],
    });
    for (const file of files) {
      const rel = file.split(path.sep).join("/");
      const lines = roundsByItself(readFileSync(path.join(SRC, file), "utf-8"));
      const allowed = ALLOWED[rel]?.[0] ?? 0;
      if (lines.length > allowed)
        problems.push(
          `src/${rel}: ${lines.length} calls, ${allowed} allowed (lines ${lines.join(", ")})`,
        );
    }
    expect(problems, HELP).toEqual([]);
  });
});
