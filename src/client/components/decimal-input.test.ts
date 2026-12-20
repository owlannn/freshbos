// The decimal field used for rates, quantities and amounts (#269).
import { describe, expect, it } from "vite-plus/test";
import type { DecimalRules } from "./decimal-input";
import {
  acceptDecimalText,
  decimalChange,
  decimalTextOf,
  formatMoneyText,
  localeDecimalSeparator,
  moneyEditText,
  parseDecimalText,
  tidyDecimalText,
  withDescription,
  withoutTypedCurrency,
} from "./decimal-input";

const RATE = { allowNegative: true, maxDecimals: 4, maxIntegerDigits: 9 };
const MONEY = { maxDecimals: 2, maxIntegerDigits: 9 };

/** Types `keys` one at a time into a field showing `start`, as the field does (a refused key blocks the rest). */
function typed(keys: string, rules: DecimalRules = RATE, start = "") {
  let text = start;
  let blocked: string | null = null;
  for (const k of keys) {
    const change = decimalChange(text + k, text, rules, blocked);
    blocked = change.refused ?? null;
    text = change.text;
  }
  return { text, blocked };
}
function type(keys: string, rules: DecimalRules = RATE, start = "") {
  return typed(keys, rules, start).text;
}

describe("acceptDecimalText", () => {
  it("keeps a partial negative instead of resetting it to 0", () => {
    expect(type("-100")).toBe("-100");
    expect(parseDecimalText(type("-"))).toBe(0);
    expect(type("-", MONEY)).toBe("");
  });

  it("refuses scientific notation and other letters", () => {
    // Typed: the "e" is refused and so is every key after it. Pasted: the whole text is refused.
    expect(type("2e10")).toBe("2");
    expect(acceptDecimalText("2e10", "", RATE)).toBe("");
    expect(acceptDecimalText("1e309", "1", RATE)).toBe("1");
    expect(acceptDecimalText("abc", "5", RATE)).toBe("5");
  });

  it("takes one separator, a dot or a comma, and the allowed decimals", () => {
    expect(type("12.34567")).toBe("12.3456");
    expect(type("12,5")).toBe("12,5");
    expect(parseDecimalText("12,5")).toBe(12.5);
    expect(type("1.2.3")).toBe("1.2");
    expect(type("9.999", MONEY)).toBe("9.99");
  });

  it("caps the digits at 999,999,999 before the separator", () => {
    expect(type("1234567890")).toBe("123456789");
    expect(type("999999999.99", MONEY)).toBe("999999999.99");
  });

  it("a minus only goes first", () => {
    expect(acceptDecimalText("10-", "10", RATE)).toBe("10");
    expect(acceptDecimalText("-10", "10", RATE)).toBe("-10");
  });

  it("cleans pasted amounts with currency symbols and thousands separators", () => {
    expect(acceptDecimalText("$1,234.50", "", MONEY)).toBe("1234.50");
    expect(acceptDecimalText("1.234,50 €", "", MONEY)).toBe("1234.50");
    expect(acceptDecimalText(" 1 000 ", "", MONEY)).toBe("1000");
    // Typed in English, "1,000" is a thousand (a lone comma before three digits groups them).
    expect(parseDecimalText(type("1,000", MONEY))).toBe(1000);
    expect(acceptDecimalText("-$200.00", "", RATE)).toBe("-200.00");
  });

  it("cleans pasted currency codes and accounting negatives, and says why a paste is refused", () => {
    expect(acceptDecimalText("USD 99.99", "", MONEY)).toBe("99.99");
    expect(acceptDecimalText("-$20", "", RATE)).toBe("-20");
    expect(acceptDecimalText("(50.00)", "", RATE)).toBe("-50.00");
    expect(decimalChange("(50.00)", "", MONEY)).toEqual({
      text: "",
      refused: "This amount can't be negative.",
      pastedNumber: "-50.00",
    });
    expect(decimalChange("2e10", "", RATE).refused).toMatch(/Paste a number/);
    expect(decimalChange("2e10", "", RATE).pastedNumber).toBeUndefined();
  });

  it("hands back a pasted number refused for its decimals, for a field that keeps it (#701)", () => {
    // Pasted over 75.55: one character longer, so only the browser's inputType says it's a paste.
    expect(decimalChange("75.555", "75.55", MONEY, null, true)).toEqual({
      text: "75.55",
      refused: "Up to 2 decimals.",
      pastedNumber: "75.555",
    });
    expect(decimalChange("$75.555", "", MONEY).pastedNumber).toBe("75.555");
  });
});

describe("thousands separators, typed (R4 bug 1)", () => {
  it('reads "1,234.50" typed key by key as 1234.50, never 1.23', () => {
    const text = type("1,234.50", MONEY);
    expect(text).toBe("1,234.50");
    expect(parseDecimalText(text)).toBe(1234.5);
    expect(tidyDecimalText(text)).toBe("1234.50");
    expect(parseDecimalText(type("1,234,567.891"))).toBe(1234567.891);
  });

  it("takes the last of two separators as the decimal one, in any locale", () => {
    expect(parseDecimalText("1.234,50", ",")).toBe(1234.5);
    expect(parseDecimalText("1.234,50", ".")).toBe(1234.5);
    expect(parseDecimalText("1,234.50", ",")).toBe(1234.5);
  });

  it("reads a lone separator by the business locale", () => {
    // English: a comma before exactly three digits groups thousands; otherwise it's the decimal.
    expect(parseDecimalText("1,234", ".")).toBe(1234);
    expect(parseDecimalText("12,5", ".")).toBe(12.5);
    expect(parseDecimalText("0,500", ".")).toBe(0.5);
    // German: the comma is the decimal, and a dot before three digits groups thousands.
    expect(parseDecimalText("1,234", ",")).toBe(1.234);
    expect(parseDecimalText("1.234", ",")).toBe(1234);
    expect(parseDecimalText("1.5", ",")).toBe(1.5);
    const de = { ...RATE, decimalSeparator: "," as const };
    expect(parseDecimalText(type("1.234,5", de), ",")).toBe(1234.5);
  });

  it("never drops a digit silently: one it can't take is refused with the reason", () => {
    expect(decimalChange("9.999", "9.99", MONEY)).toEqual({
      text: "9.99",
      refused: "Up to 2 decimals.",
    });
    expect(decimalChange("-", "", MONEY).refused).toBe("This amount can't be negative.");
    // A letter is refused too, with the reason.
    expect(decimalChange("9e", "9", MONEY)).toEqual({
      text: "9",
      refused: "Type digits only, like 1,234.50.",
    });
    // Deleting from a stored value with more decimals than the field takes is still allowed.
    expect(acceptDecimalText("12.34", "12.345", MONEY)).toBe("12.34");
    expect(acceptDecimalText("1.345", "12.345", MONEY)).toBe("1.345");
  });

  it("shows a stored number with the locale's decimal separator", () => {
    expect(decimalTextOf(1.234, 4, false, ",")).toBe("1,234");
    expect(parseDecimalText(decimalTextOf(1.234, 4, false, ","), ",")).toBe(1.234);
    expect(decimalTextOf("7.10", 2, false, ",")).toBe("7,10");
    expect(localeDecimalSeparator("de-DE")).toBe(",");
    expect(localeDecimalSeparator("en-US")).toBe(".");
  });
});

describe("tidyDecimalText and decimalTextOf", () => {
  it("tidies the text when the field is left", () => {
    expect(tidyDecimalText("030")).toBe("30");
    expect(tidyDecimalText("12,")).toBe("12");
    expect(tidyDecimalText("-")).toBe("");
    expect(tidyDecimalText(",5")).toBe("0.5");
    expect(tidyDecimalText("-0")).toBe("0");
    expect(tidyDecimalText("-12.50")).toBe("-12.50");
  });

  it("shows a stored number without exponent notation", () => {
    expect(decimalTextOf(12.5)).toBe("12.5");
    expect(decimalTextOf(0.0000001, 4)).toBe("0");
    expect(decimalTextOf(0, 2, true)).toBe("");
    expect(decimalTextOf("7.10")).toBe("7.10");
  });
});

describe("a refused key stops the typing (R5 bug 1)", () => {
  const WHOLE = { maxDecimals: 0, maxIntegerDigits: 9 };
  const SMALL = { maxDecimals: 2, maxIntegerDigits: 3 };

  it("never turns the keys typed into a different number", () => {
    // Each case: what was typed, the rules, what the field ends up showing (and reporting).
    const cases: [string, DecimalRules, string][] = [
      ["12.345", MONEY, "12.34"],
      ["-5", MONEY, ""],
      ["1,234.50", WHOLE, "1,234"],
      ["1,234.50", SMALL, "1,23"],
      ["1.234,50", MONEY, "1.23"],
      ["1,00.00", MONEY, "1,00"],
      ["12,34.5", MONEY, "12,34"],
      ["2e10", RATE, "2"],
    ];
    for (const [keys, rules, shown] of cases) {
      const r = typed(keys, rules);
      expect(r.text, keys).toBe(shown);
      expect(r.blocked, keys).toBeTruthy();
    }
    // Before, the digits after the refused key went in: "1,00.00" was 1,000 and "-5" was 5.
    expect(parseDecimalText(type("1,00.00", MONEY))).toBe(1);
    expect(parseDecimalText(type("-5", MONEY))).toBe(0);
  });

  it("a whole-number field (JPY) takes thousands separators but no decimals", () => {
    expect(typed("12,345", WHOLE)).toEqual({ text: "12,345", blocked: null });
    expect(parseDecimalText("12,345", ".", true)).toBe(12345);
    expect(tidyDecimalText("1,234", ".", true)).toBe("1234");
    expect(typed("100.5", WHOLE).text).toBe("100");
    expect(typed("100.5", WHOLE).blocked).toBe("Enter a whole number.");
    expect(decimalChange("1,234.5", "", WHOLE).refused).toBe("Enter a whole number.");
  });

  it("takes keys again after a deletion or a replaced text", () => {
    const { text, blocked } = typed("12.345", MONEY);
    // Backspace: the field takes keys again.
    const deleted = decimalChange("12.3", text, MONEY, blocked);
    expect(deleted).toEqual({ text: "12.3" });
    expect(typed("5", MONEY, deleted.text).text).toBe("12.35");
    // Select all and type over it.
    expect(decimalChange("7", text, MONEY, blocked)).toEqual({ text: "7" });
    // A valid paste replaces it too.
    expect(decimalChange("1,234.50", "", MONEY, blocked)).toEqual({ text: "1234.50" });
  });

  it("allowed values still type through", () => {
    expect(typed("1,234.50", MONEY)).toEqual({ text: "1,234.50", blocked: null });
    expect(typed("-5", RATE)).toEqual({ text: "-5", blocked: null });
    expect(typed("12.345", RATE)).toEqual({ text: "12.345", blocked: null });
  });
});

describe("withDescription", () => {
  it("adds and removes one id, keeping the field's hint and error", () => {
    expect(withDescription("hint err", "refused", true)).toBe("hint err refused");
    expect(withDescription("hint err refused", "refused", true)).toBe("hint err refused");
    expect(withDescription("hint refused err", "refused", false)).toBe("hint err");
    expect(withDescription(null, "refused", true)).toBe("refused");
    expect(withDescription("refused", "refused", false)).toBe("");
  });
});

// Intl puts a no-break space (U+00A0 or U+202F) between some amounts and their currency.
const spaces = (s: string) => s.replaceAll(/[\u00a0\u202f]/g, " ");

describe("formatMoneyText (#663)", () => {
  it("shows the amount in the field's currency with its decimals", () => {
    expect(formatMoneyText("10", "USD", { locale: "en-US" })).toBe("$10.00");
    expect(formatMoneyText("1234.5", "USD", { locale: "en-US" })).toBe("$1,234.50");
    expect(formatMoneyText("-5", "USD", { locale: "en-US" })).toBe("-$5.00");
    expect(formatMoneyText("0", "USD", { locale: "en-US" })).toBe("$0.00");
  });

  it("keeps extra decimals that were typed", () => {
    expect(formatMoneyText("10.1234", "USD", { locale: "en-US", maxDecimals: 4 })).toBe("$10.1234");
    expect(formatMoneyText("10.5", "USD", { locale: "en-US", maxDecimals: 4 })).toBe("$10.50");
  });

  it("writes the amount the way the locale does", () => {
    expect(spaces(formatMoneyText("10,5", "EUR", { locale: "de-DE", decimalSeparator: "," }))).toBe(
      "10,50 €",
    );
    expect(
      spaces(formatMoneyText("1234,5", "EUR", { locale: "de-DE", decimalSeparator: "," })),
    ).toBe("1.234,50 €");
    expect(
      spaces(formatMoneyText("1234,5", "EUR", { locale: "fr-FR", decimalSeparator: "," })),
    ).toBe("1 234,50 €");
    expect(formatMoneyText("10", "CAD", { locale: "en-CA" })).toBe("$10.00");
  });

  it("keeps the decimals of three-decimal and whole-unit currencies", () => {
    expect(spaces(formatMoneyText("10", "KWD", { locale: "en-US", maxDecimals: 3 }))).toBe(
      "KWD 10.000",
    );
    expect(formatMoneyText("1235", "JPY", { locale: "en-US", maxDecimals: 0 })).toBe("¥1,235");
  });

  it("can leave the symbol out when it is shown beside the field", () => {
    expect(formatMoneyText("1234.5", "USD", { locale: "en-US", symbol: false })).toBe("1,234.50");
  });

  it("leaves empty text and text that isn't a number as they are", () => {
    expect(formatMoneyText("", "USD", { locale: "en-US" })).toBe("");
    expect(formatMoneyText("-", "USD", { locale: "en-US" })).toBe("-");
  });
});

describe("moneyEditText (#663)", () => {
  it("is the plain number with the currency's decimals", () => {
    expect(moneyEditText("10", "USD")).toBe("10.00");
    expect(moneyEditText("10.1234", "USD", 4)).toBe("10.1234");
    expect(moneyEditText("1,234.5", "USD")).toBe("1234.50");
    expect(moneyEditText("10", "KWD", 3)).toBe("10.000");
    expect(moneyEditText("1235", "JPY", 0)).toBe("1235");
    expect(moneyEditText("", "USD")).toBe("");
  });

  it("uses the locale's decimal separator", () => {
    expect(moneyEditText("10", "EUR", 2, ",")).toBe("10,00");
    expect(moneyEditText("1.234,5", "EUR", 2, ",")).toBe("1234,50");
  });

  it("reads back as the same number", () => {
    expect(parseDecimalText(moneyEditText("10", "EUR", 2, ","), ",")).toBe(10);
    expect(parseDecimalText(moneyEditText("12.5", "USD"))).toBe(12.5);
  });
});

describe("a typed currency symbol (#663)", () => {
  it("is dropped before or after the number", () => {
    expect(withoutTypedCurrency("$10")).toBe("10");
    expect(withoutTypedCurrency("-$5")).toBe("-5");
    expect(withoutTypedCurrency("$-5")).toBe("-5");
    expect(withoutTypedCurrency("10 €")).toBe("10");
    expect(withoutTypedCurrency("CA$1")).toBe("1");
    expect(withoutTypedCurrency("12.5")).toBe("12.5");
  });

  it("is taken while typing, never refused", () => {
    expect(typed("$10", MONEY)).toEqual({ text: "10", blocked: null });
    expect(typed("-$5", RATE)).toEqual({ text: "-5", blocked: null });
    expect(typed("€12,5", { ...MONEY, decimalSeparator: "," })).toEqual({
      text: "12,5",
      blocked: null,
    });
    expect(typed("10€", MONEY)).toEqual({ text: "10", blocked: null });
  });

  it("is dropped when typed over a formatted amount", () => {
    // The whole formatted amount replaced at once (select all, then paste or autofill).
    expect(decimalChange("$10.00", "", MONEY)).toEqual({ text: "10.00" });
    expect(decimalChange("KWD 10.000", "5", { maxDecimals: 3 })).toEqual({ text: "10.000" });
    // A "$" typed in front of the plain number.
    expect(decimalChange("$10.00", "10.00", MONEY)).toEqual({ text: "10.00" });
  });

  it("still refuses letters", () => {
    expect(typed("$1x", MONEY).text).toBe("1");
    expect(typed("$1x", MONEY).blocked).toBeTruthy();
  });
});
