/**
 * Comma-joined multi-value report params whose individual values may contain commas or percent
 * signs (Item Sales' `items`, #1002). Only `%` and `,` are percent-encoded so ordinary names stay
 * readable in the URL (`?items=Design,Hosting`) while names with commas round-trip cleanly
 * (`?items=Design%2C%20Print,Hosting`).
 */
export function encodeMultiValueToken(value: string): string {
  return value.replaceAll("%", "%25").replaceAll(",", "%2C");
}

export function decodeMultiValueToken(token: string): string {
  try {
    return decodeURIComponent(token);
  } catch {
    return token.replaceAll(/%2[cC]|%25/g, (m) => (m === "%25" ? "%" : ","));
  }
}

export function joinEncodedValues(values: string[]): string {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of values) {
    const v = raw.trim();
    if (!v || seen.has(v)) continue;
    seen.add(v);
    out.push(encodeMultiValueToken(v));
  }
  return out.join(",");
}

export function splitEncodedValues(value: string | undefined): string[] {
  if (!value) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const part of value.split(",")) {
    const decoded = decodeMultiValueToken(part).trim();
    if (!decoded || seen.has(decoded)) continue;
    seen.add(decoded);
    out.push(decoded);
  }
  return out;
}
