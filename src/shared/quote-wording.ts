// "Quote" for "Estimate" in English (UK). Apart from document-i18n.ts, whose dictionaries in 15
// languages every page would otherwise download just for these.

export function localeParts(locale: string | null | undefined): {
  language: string;
  region: string;
} {
  const parts = String(locale ?? "")
    .trim()
    .split(/[-_]/);
  const language = (parts[0] ?? "").toLowerCase();
  const region = parts.slice(1).find((p) => /^[A-Za-z]{2}$/.test(p)) ?? "";
  return { language, region: region.toUpperCase() };
}

/**
 * FreshBooks calls Estimates "Quotes" when the account language is English (UK) (#514). Only the
 * words change: routes, API names and stored values stay "estimate".
 */
export function usesQuotes(businessLocale: string | null | undefined): boolean {
  const { language, region } = localeParts(businessLocale);
  return language === "en" && region === "GB";
}

/** English text with Estimate(s) said as Quote(s): "an estimate" → "a quote", "ESTIMATE" → "QUOTE". */
export function quoteWording(text: string): string {
  return text
    .replaceAll(
      /\b(?:([Aa])n )?([Ee])stimate(s?)\b/g,
      (_m, a: string | undefined, e: string, s: string) =>
        `${a ? `${a} ` : ""}${e === "E" ? "Q" : "q"}uote${s}`,
    )
    .replaceAll(/\bESTIMATE(S?)\b/g, "QUOTE$1");
}
