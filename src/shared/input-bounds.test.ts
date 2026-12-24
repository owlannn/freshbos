/**
 * Text a member stores can be long and shaped to make a backtracking pattern or a loop over every
 * pair take minutes, and one business's database answers one request at a time. Each check here
 * runs a crafted input that took seconds to minutes before (the step counts grow with the square or
 * the cube of the length) and must now finish at once, with the ordinary result unchanged.
 */
import { describe, expect, it } from "vite-plus/test";
import {
  LINK_REMOVED,
  redactDocumentLinks,
  redactSecretLinks,
  storedEmailBody,
} from "./account-emails";
import { fillMergeFields, MAX_FILLED_AGREEMENT_LENGTH, MAX_MERGE_VALUE_LENGTH } from "./agreements";
import { appendSignature } from "./email-templates";
import { scrubEvent, scrubUrl } from "./error-scrub";
import {
  duplicatesWithinBatch,
  findDuplicateGroups,
  MAX_DUPLICATE_BUCKET_PAIRS,
} from "./expense-duplicates";
import type { DuplicateCandidate } from "./expense-duplicates";
import { sortReportRows } from "./report-export";
import { sanitizeRichText } from "./rich-text";

/** Runs `fn` and fails when it takes longer than `ms` (the old code took far longer). */
function quick<T>(fn: () => T, ms = 1500): T {
  const start = performance.now();
  const out = fn();
  expect(performance.now() - start).toBeLessThan(ms);
  return out;
}

describe("rich text of proposals and agreements", () => {
  it("reads an unclosed tag in linear time", () => {
    // Markup (so it is parsed as HTML), then a "<" with no ">" after it.
    const text = `<p>x</p><a${"a".repeat(99_000)}`;
    const html = quick(() => sanitizeRichText(text));
    expect(html).toContain("&lt;a");
    // A tag broken by a "<" before its ">" is text, and the next one still counts.
    const mixed = `${"<b x<".repeat(15_000)}<strong>ok</strong>`;
    expect(quick(() => sanitizeRichText(mixed))).toContain("<strong>ok</strong>");
  });

  it("caps how deep tags nest", () => {
    // Every <p> searched the whole stack of open tags.
    const html = quick(() =>
      sanitizeRichText(`${"<strong>".repeat(10_000)}${"<p>x".repeat(3_000)}deep`),
    );
    expect(html.match(/<strong>/g)?.length ?? 0).toBeLessThanOrEqual(32);
    expect(html).toContain("deep");
  });

  it("keeps ordinary markup as before", () => {
    expect(sanitizeRichText(`<p title="a > b">Hi <strong>there</strong></p>`)).toBe(
      "<p>Hi <strong>there</strong></p>",
    );
    expect(sanitizeRichText("<p>a</p><script>alert(1)</script><p>b</p>")).toBe("<p>a</p><p>b</p>");
  });
});

describe("email bodies", () => {
  it("trims trailing space without backtracking", () => {
    const body = `a${" ".repeat(150_000)}a`;
    expect(quick(() => appendSignature(body, "Thanks, Acme Inc."))).toBe(
      `${body}\n\nThanks, Acme Inc.`,
    );
  });

  it("finds sign-in links in linear time", () => {
    const body = "https:///login?".repeat(4_000);
    expect(quick(() => storedEmailBody("invoice", body))).toBe(body);
    expect(quick(() => redactSecretLinks(`${"/x?".repeat(50_000)} a`))).toContain("/x?");
    expect(
      storedEmailBody("invoice", "Set it: https://books.example.com/login?reset=abc123 today"),
    ).toBe(`Set it: ${LINK_REMOVED} today`);
    expect(storedEmailBody("invoice", "Open <https://books.example.com/portal#token=xyz>.")).toBe(
      `Open <${LINK_REMOVED}>.`,
    );
    expect(
      redactSecretLinks("Invite: https://books.example.com/login?reset=abc&x=1 (7 days)"),
    ).toBe(`Invite: ${LINK_REMOVED} (7 days)`);
  });

  it("hides document links in linear time", () => {
    const body = "http://".repeat(60_000);
    expect(quick(() => redactDocumentLinks(body, {}))).toBe(body);
    const sent =
      "Pay: https://books.example.com/view/invoice/AbC123 or https://books.example.com/sign/Zz9";
    expect(redactDocumentLinks(sent, { estimates: true })).toBe(
      `Pay: ${LINK_REMOVED} or https://books.example.com/sign/Zz9`,
    );
    expect(redactDocumentLinks(sent, { invoices: true })).toBe(
      `Pay: https://books.example.com/view/invoice/AbC123 or ${LINK_REMOVED}`,
    );
  });
});

describe("report sorting", () => {
  it("doesn't backtrack on a long run of digits", () => {
    const rows = Array.from({ length: 200 }, (_, i) => ({
      label: i % 2 ? `${"1".repeat(20_000)}x${i}` : `Item ${i}`,
      cells: [i],
    }));
    expect(quick(() => sortReportRows(rows, 0, "asc"))).toHaveLength(200);
    const nums = [
      { label: "b", cells: ["1,200.50"] },
      { label: "a", cells: ["15%"] },
    ];
    expect(sortReportRows(nums, 1, "asc").map((r) => r.label)).toEqual(["a", "b"]);
  });
});

describe("expense duplicate checks", () => {
  const lookalikes = (n: number): DuplicateCandidate[] =>
    Array.from({ length: n }, (_, i) => ({
      sourceId: `e${i}`,
      date: "2026-01-05",
      amountMinor: 1000,
      currency: "USD",
      vendor: `Acme Supply Store number ${String.fromCharCode(97 + (i % 26))}${i}`,
    }));

  it("bounds the pairs looked at among thousands of identical expenses", () => {
    const same = Array.from({ length: 16_000 }, (_, i) => ({
      sourceId: `e${i}`,
      date: "2026-01-05",
      amountMinor: 1000,
      currency: "USD",
      vendor: "Acme Inc.",
    }));
    const groups = quick(() => findDuplicateGroups(same), 4000);
    expect(groups).toHaveLength(1);
  });

  it("bounds the pairs scored among thousands of look-alike expenses", () => {
    const groups = quick(() => findDuplicateGroups(lookalikes(4_000)), 4000);
    expect(groups.length).toBeGreaterThan(0);
    expect(MAX_DUPLICATE_BUCKET_PAIRS).toBeGreaterThanOrEqual(20_000);
    const batch = quick(() => duplicatesWithinBatch(lookalikes(5_000)), 4000);
    expect(batch[1]).not.toBeNull();
  });

  it("still finds real duplicates", () => {
    const rows: DuplicateCandidate[] = [
      {
        sourceId: "a",
        date: "2026-03-01",
        amountMinor: 4500,
        currency: "CAD",
        vendor: "Acme Inc.",
      },
      { sourceId: "b", date: "2026-03-02", amountMinor: 4500, currency: "CAD", vendor: "ACME INC" },
      {
        sourceId: "c",
        date: "2026-03-20",
        amountMinor: 4500,
        currency: "CAD",
        vendor: "Acme Inc.",
      },
    ];
    expect(findDuplicateGroups(rows).map((g) => [...g.sourceIds].sort())).toEqual([["a", "b"]]);
  });
});

describe("agreement merge fields", () => {
  it("bounds each value and the filled text", () => {
    const name = "&".repeat(400_000);
    const { text } = quick(() =>
      fillMergeFields("{{client.name}} ".repeat(600), { "client.name": name }),
    );
    expect(text.length).toBeLessThanOrEqual(MAX_FILLED_AGREEMENT_LENGTH);
    const one = fillMergeFields(
      "{{client.name}}",
      { "client.name": "x".repeat(10_000) },
      {
        plain: true,
      },
    ).text;
    expect(one).toHaveLength(MAX_MERGE_VALUE_LENGTH);
    expect(
      fillMergeFields("Hello {{client.name}}", { "client.name": "Acme Inc." }, { plain: true })
        .text,
    ).toBe("Hello Acme Inc.");
  });
});

describe("error reports", () => {
  it("scrubs page addresses in stack frames", () => {
    const event = scrubEvent({
      exception: {
        values: [
          {
            value: "boom",
            stacktrace: {
              frames: [
                {
                  filename: "https://books.example.com/login?reset=abc123",
                  abs_path: "https://books.example.com/view/invoice/AbCdEfGhIjKlMnOp?x=1",
                  lineno: 1,
                },
              ],
            },
          },
        ],
      },
    });
    const frame = event.exception.values[0].stacktrace.frames[0];
    expect(frame.filename).toBe("https://books.example.com/login");
    expect(frame.abs_path).toBe("https://books.example.com/view/invoice/:id");
    expect(JSON.stringify(event)).not.toContain("abc123");
  });

  it("keeps the names of the app's scripts in stack frames", () => {
    const event = scrubEvent({
      exception: {
        values: [
          {
            value: "boom",
            stacktrace: {
              frames: [
                { filename: "https://books.example.com/assets/index-DkJ3kd9s.js?v=2", lineno: 1 },
                { filename: "/assets/vendor-react-B7x9Qp2LmNoP.mjs", lineno: 2 },
              ],
            },
          },
        ],
      },
    });
    const frames = event.exception.values[0].stacktrace.frames;
    expect(frames[0].filename).toBe("https://books.example.com/assets/index-DkJ3kd9s.js");
    expect(frames[1].filename).toBe("/assets/vendor-react-B7x9Qp2LmNoP.mjs");
    // A token in an app route is still replaced, even next to a script name.
    expect(scrubUrl("/view/invoice/AbC123dEf456GhI789.js")).toBe("/view/invoice/:id");
  });

  it("replaces share and signing tokens however they look", () => {
    expect(scrubUrl("/view/invoice/AbCdEfGh-IjKlMnOpQrStUvWxYzAbCdEf")).toBe("/view/invoice/:id");
    expect(scrubUrl("/sign/abcdef")).toBe("/sign/:id");
    expect(scrubUrl("/api/public/estimates/token-words/pdf")).toBe("/api/public/estimates/:id/pdf");
    expect(scrubUrl("/x/AbCdEfGh-IjKlMnOpQrStUvWxYzAbCdEf")).toBe("/x/:id");
    // Route words stay readable.
    expect(scrubUrl("/settings/error-tracking-test")).toBe("/settings/error-tracking-test");
  });
});
