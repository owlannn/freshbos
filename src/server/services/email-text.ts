/**
 * Text that people outside the business type (a client's name, a portal invitee's name, an
 * uploaded file's name) and that BosBooks puts into an email sent from the business's address.
 * Such text must not read as the business's own words or carry a link: see emailSafeName.
 */

import { ALLOWED_UPLOAD_TYPES, PROJECT_DOCUMENT_TYPES } from "../file-storage";

/** File extensions of the types BosBooks accepts for upload (".jpeg" as well as ".jpg"). */
const UPLOAD_EXTENSIONS = new Set([
  ...Object.values(ALLOWED_UPLOAD_TYPES),
  ...Object.values(PROJECT_DOCUMENT_TYPES),
  ".jpeg",
]);

/** Common TLDs detected as bare web addresses when a personal message omits a scheme or path. */
const BARE_LINK_TLDS = new Set([
  "com",
  "net",
  "org",
  "io",
  "co",
  "ai",
  "app",
  "dev",
  "me",
  "info",
  "biz",
  "xyz",
  "site",
  "online",
  "store",
  "shop",
  "cloud",
  "tech",
  "link",
  "click",
  "page",
  "pro",
  "top",
  "live",
  "pay",
  "bank",
  "club",
  "vip",
  "icu",
  "space",
  "support",
  "cfd",
  "sbs",
  "cyou",
  "pw",
  "ws",
  "edu",
  "gov",
  "mil",
  "int",
  "example",
  "invalid",
  "test",
  "us",
  "uk",
  "ca",
  "au",
  "de",
  "fr",
  "es",
  "it",
  "nl",
  "eu",
  "ch",
  "se",
  "no",
  "dk",
  "fi",
  "jp",
  "cn",
  "in",
  "br",
  "ru",
  "pl",
  "be",
  "at",
  "nz",
  "sg",
  "hk",
  "kr",
  "mx",
  "za",
  "ly",
  "to",
  "cc",
  "tv",
  "gg",
  "tk",
  "ml",
  "ga",
  "cf",
  "gq",
  "sh",
  "is",
  "rs",
  "ua",
  "cz",
  "ie",
  "pt",
  "gr",
  "ro",
  "hr",
  "ee",
  "il",
  "tr",
  "id",
  "vn",
  "th",
  "ph",
  "my",
  "tw",
  "ar",
  "cl",
  "pe",
]);

/**
 * True when a client-authored invite note contains a URL or link-like web address (scheme,
 * protocol-relative link, `www.`, domain or IP address with path, or bare domain). Leaves ordinary
 * prose, abbreviations (`e.g.`), decimals (`$10.50`, `v2.0`), file names (`invoices.zip`) and email
 * addresses alone.
 */
export function inviteMessageHasLink(value: string | null | undefined): boolean {
  if (!value) return false;
  if (/\b[a-z][a-z0-9+.-]{1,15}:\/\//i.test(value)) return true;
  if (/\b(?:mailto|tel|sms|javascript|data|vbscript|file):/i.test(value)) return true;
  if (/(?:^|[\s(<[{"'])\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)+/i.test(value)) return true;
  if (/(?:^|[\s(<[{"'])www\.[a-z0-9-]+(?:\.[a-z0-9-]+)+/i.test(value)) return true;
  // An @ in front (`@example.com/pay`) is still a link; after a name (`ap@example.com`) it's an email.
  if (/(?<![\w.-]|[\w.%+-]@)\b(?:[a-z0-9-]+\.)+[a-z]{2,24}\/[^\s]*/i.test(value)) return true;
  if (/(?<![\w.-])(?:\d{1,3}\.){3}\d{1,3}(?::\d{1,5})?\/[^\s]*/.test(value)) return true;
  const bareDomain = /(?<![@\w.-])\b((?:[a-z0-9-]+\.)+(xn--[a-z0-9-]+|[a-z]{2,24}))\b/gi;
  for (const match of value.matchAll(bareDomain)) {
    const full = match[1];
    const tld = match[2];
    const lowerTld = tld.toLowerCase();
    if (!lowerTld.startsWith("xn--") && !BARE_LINK_TLDS.has(lowerTld)) continue;
    // Avoid flagging a missing space after a period like "Done.To confirm" on a 2-letter TLD.
    const labels = full.split(".");
    if (
      labels.length === 2 &&
      tld.length === 2 &&
      tld !== lowerTld &&
      full !== full.toUpperCase()
    ) {
      continue;
    }
    return true;
  }
  return false;
}

/** Dots a mail program may read as one in a web address (full stop, ideographic and full-width). */
const DOT = "[.。．｡]";
/** One label of a domain in any script: letters with their combining marks ("payé", "हिन्दी"), digits. */
const LABEL = String.raw`[\p{L}\p{M}\p{N}-]+`;
/**
 * Any dotted name ending in a label of two or more letters (with their marks), in any script and
 * case ("pay-acme.CO", "payé.com", "भुगतान.हिन्दी").
 */
const ANY_DOMAIN = new RegExp(`${LABEL}(?:${DOT}${LABEL})*${DOT}\\p{L}[\\p{L}\\p{M}]+`, "gu");
/**
 * A person's name written without a space after a dot: a capitalised word or initial, a dot, and a
 * capitalised word ("J.Smith", "Dr.Lee", "St.John"). Not a web address unless the second word is a
 * common TLD ("Go.Com").
 */
const DOTTED_NAME = /^\p{Lu}\p{Ll}*[.]\p{Lu}\p{Ll}+$/u;
/** A bare IPv4 address. */
const IPV4 = /(?<![\d.])\d{1,3}(?:\.\d{1,3}){3}(?![\d.]*\d)/;

function hasDomain(value: string): boolean {
  for (const match of value.matchAll(ANY_DOMAIN)) {
    const found = match[0];
    const tld = found.split(new RegExp(DOT, "u")).pop()!.toLowerCase();
    if (DOTTED_NAME.test(found) && !BARE_LINK_TLDS.has(tld)) continue;
    return true;
  }
  return false;
}

/**
 * Stricter than inviteMessageHasLink, for names: a name never needs a web address, so any dotted
 * name ending in letters counts, whatever its TLD, case or script, and so does an IP address. It is
 * read in NFKC, so a letter and its accent typed separately, or full-width letters, count the same.
 * Ordinary names with dots ("Acme Inc.", "J.R. Smith", "J.Smith") don't count.
 */
export function nameHasLink(value: string | null | undefined): boolean {
  if (!value) return false;
  const text = value.normalize("NFKC");
  return inviteMessageHasLink(text) || hasDomain(text) || IPV4.test(text);
}

/** Line breaks, tabs, other control characters and invisible direction marks. */
// eslint-disable-next-line no-control-regex
const NOT_ONE_LINE =
  /[\u0000-\u001F\u007F-\u009F\u00AD\u2028\u2029\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]+/g;

/**
 * A name typed outside the business, made safe to put into an email: one line (control characters
 * and line breaks become a space, runs of spaces one), at most `max` characters. Null when nothing is
 * left or when it holds a link, web address or IP address (nameHasLink), so the caller uses neutral
 * wording instead.
 */
export function emailSafeName(value: string | null | undefined, max = 120): string | null {
  if (!value) return null;
  const line = value
    .normalize("NFKC")
    .replaceAll(NOT_ONE_LINE, " ")
    .replaceAll(/\s+/g, " ")
    .trim()
    .slice(0, max)
    .trim();
  if (!line || nameHasLink(line)) return null;
  return line;
}

/**
 * An uploaded file's name, made safe like emailSafeName. Its last extension is allowed only when it
 * is one BosBooks accepts for upload ("report.pdf"); the rest is checked as a name, so
 * "pay-acme.com.pdf", "pay-acme.co" and "update at pay-acme.finance" are refused.
 */
export function emailSafeFileName(value: string | null | undefined, max = 120): string | null {
  if (!value) return null;
  const line = value
    .normalize("NFKC")
    .replaceAll(NOT_ONE_LINE, " ")
    .replaceAll(/\s+/g, " ")
    .trim()
    .slice(0, max)
    .trim();
  if (!line) return null;
  // Only an extension BosBooks accepts for upload counts as one: ".finance" or ".co" doesn't.
  const ext = /\.[A-Za-z0-9]{1,10}$/.exec(line);
  const isUploadExtension = ext !== null && UPLOAD_EXTENSIONS.has(ext[0].toLowerCase());
  const stem = isUploadExtension ? line.slice(0, ext.index) : line;
  if (!stem || nameHasLink(stem)) return null;
  return line;
}
