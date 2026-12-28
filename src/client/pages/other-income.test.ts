import { describe, expect, it } from "vite-plus/test";
import type { TaxSlot } from "./other-income";
import {
  OTHER_INCOME_CATEGORIES,
  categoryForSource,
  editIncomeTax,
  otherIncomeCategoryOptions,
  otherIncomeSuggestedTaxes,
  otherIncomeTaxesOf,
  parseOtherIncomeCsv,
  pastOtherIncomeSources,
  taxSlotsForNewAmount,
} from "./other-income";

// #362 (reported by tommyent): the Other Income form against FreshBooks' "How do I track other income?".
describe("otherIncomeCategoryOptions", () => {
  it("offers FreshBooks' income types first", () => {
    expect(OTHER_INCOME_CATEGORIES).toEqual([
      "Advertising & Affiliate Income",
      "In-Person Sales",
      "Online Sales",
      "Rental Income",
      "Other",
    ]);
  });
  it("offers an entry's own category, and categories already in use", () => {
    const options = otherIncomeCategoryOptions("Royalties", ["Tips", null, "Online Sales", "Tips"]);
    expect(options).toEqual([...OTHER_INCOME_CATEGORIES, "Royalties", "Tips"]);
    expect(otherIncomeCategoryOptions("")).toEqual(OTHER_INCOME_CATEGORIES);
  });
});

describe("past sources", () => {
  const rows = [
    { sourceName: "Example Shop", categoryName: "Online Sales", date: "2026-01-10" },
    { sourceName: "example shop", categoryName: "In-Person Sales", date: "2026-03-01" },
    { sourceName: "Acme Inc.", categoryName: "Rental Income", date: "2026-02-01" },
    { sourceName: "", categoryName: "Other", date: "2026-04-01" },
  ];
  it("lists each source once, most recent first, with its last category", () => {
    expect(pastOtherIncomeSources(rows)).toEqual([
      { source: "example shop", category: "In-Person Sales" },
      { source: "Acme Inc.", category: "Rental Income" },
    ]);
  });
  it("fills the category of a source used before", () => {
    const sources = pastOtherIncomeSources(rows);
    expect(categoryForSource(sources, " Example Shop ")).toBe("In-Person Sales");
    expect(categoryForSource(sources, "New Source")).toBeNull();
  });
});

describe("otherIncomeTaxesOf", () => {
  it("reads stored taxes and FreshBooks' money objects", () => {
    expect(
      otherIncomeTaxesOf([
        { name: "Sales Tax", percent: "10", amount: "10" },
        { name: "Other", amount: { amount: "1.50", code: "USD" } },
        { name: "Zero", amount: "0" },
      ]),
    ).toEqual([
      { name: "Sales Tax", percent: "10", amount: "10.00" },
      { name: "Other", percent: null, amount: "1.50" },
    ]);
    expect(otherIncomeTaxesOf(null)).toEqual([]);
    expect(otherIncomeTaxesOf('[{"name":"GST","amount":"5"}]')).toHaveLength(1);
  });
});

describe("parseOtherIncomeCsv", () => {
  const opts = { baseCurrency: "USD", clients: [{ sourceId: "7", name: "Acme Inc." }] };
  it("reads an exported file back", () => {
    const { rows, problems } = parseOtherIncomeCsv(
      [
        {
          date: "2026-03-15",
          source: "Example Shop",
          category: "Online Sales",
          client: "acme inc.",
          method: "Cash",
          notes: "Weekend market",
          amount: "110.00",
          taxName: "Sales Tax",
          taxPercent: "10",
          taxAmount: "10.00",
          currency: "eur",
        },
        { date: "", source: "", amount: "" },
      ],
      opts,
    );
    expect(problems).toEqual([]);
    expect(rows).toEqual([
      {
        sourceName: "Example Shop",
        categoryName: "Online Sales",
        clientSourceId: "7",
        paymentType: "Cash",
        date: "2026-03-15",
        amount: "110.00",
        currencyCode: "EUR",
        taxes: [{ name: "Sales Tax", percent: "10", amount: "10.00" }],
        note: "Weekend market",
      },
    ]);
  });
  it("defaults the category, method and currency", () => {
    const { rows } = parseOtherIncomeCsv(
      [{ Date: "2026-03-15", "Source Name": "Example Shop", Amount: "1,200.50" }],
      opts,
    );
    expect(rows[0]).toMatchObject({
      categoryName: "Other",
      paymentType: "Bank Transfer",
      currencyCode: "USD",
      amount: "1200.50",
      taxes: [],
    });
  });
  it("refuses a decimal comma instead of reading 12,50 as 1,250", () => {
    const row = { date: "2026-03-15", source: "Example Shop" };
    const { rows, problems } = parseOtherIncomeCsv(
      [
        { ...row, amount: "12,50" },
        { ...row, amount: "€0,500" },
        { ...row, amount: "$1,200.50", tax: "$ 9,50" },
        { ...row, amount: "$1,200.50", tax: "1,000" },
      ],
      opts,
    );
    expect(problems).toEqual([
      "Line 2: amount must be a number greater than zero",
      "Line 3: amount must be a number greater than zero",
      "Line 4: tax amount must be a number",
    ]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ amount: "1200.50", taxes: [{ amount: "1000.00" }] });
  });
  it("refuses more decimals than the currency keeps instead of rounding them", () => {
    const row = { date: "2026-01-05", source: "Example Shop", taxName: "Tax A" };
    const { rows, problems } = parseOtherIncomeCsv(
      [
        { ...row, amount: "1.005", taxAmount: "" },
        { ...row, amount: "10.00", taxAmount: "0.125" },
        { ...row, amount: "100.5", taxAmount: "", currency: "JPY" },
      ],
      { baseCurrency: "USD", clients: [] },
    );
    expect(rows).toEqual([]);
    expect(problems).toEqual([
      "Line 2: Enter the amount with no more than 2 decimal places",
      "Line 3: tax: Enter the amount with no more than 2 decimal places",
      "Line 4: JPY amounts are whole numbers: enter the amount with no decimals",
    ]);
  });

  it("checks every row before importing any", () => {
    const { rows, problems } = parseOtherIncomeCsv(
      [
        { date: "15/03/2026", source: "Example Shop", amount: "10" },
        { date: "2026-03-15", source: "", amount: "-5" },
        { date: "2026-03-15", source: "Example Shop", amount: "10", client: "Nobody" },
        { date: "2026-03-15", source: "Example Shop", amount: "10", taxAmount: "12" },
      ],
      opts,
    );
    expect(rows).toHaveLength(0);
    expect(problems).toEqual([
      "Line 2: date must be YYYY-MM-DD",
      "Line 3: missing source",
      "Line 3: amount must be a number greater than zero",
      'Line 4: no client named "Nobody"',
      "Line 5: the tax can't be more than the amount, which includes it",
    ]);
    expect(parseOtherIncomeCsv([], opts).problems).toEqual(["No rows found in the CSV"]);
  });
});

describe("taxSlotsForNewAmount", () => {
  it("recalculates the other saved tax when an override changes before the total", () => {
    const saved = [
      { name: "Tax A", percent: "5", amount: "4.00" },
      { name: "Tax B", percent: "10", amount: "10.00" },
    ];
    const suggest = (amount: number, slots: TaxSlot[]) =>
      otherIncomeSuggestedTaxes(amount, slots, () => false);
    const edited = editIncomeTax(saved, suggest(114, saved), 0, { amount: "3", manual: true });
    const next = taxSlotsForNewAmount(edited, suggest(114, edited));
    expect(next.map((s, i) => s.amount || suggest(223, next)[i])).toEqual(["3", "20.00"]);
  });

  it("keeps a manual tax when a partially typed amount happens to match it", () => {
    const slots = [{ name: "GST", percent: "10", amount: "1.00" }];
    // Replace 110 with 1100. While typing 11 the suggested tax is exactly 1.
    const edit = (previous: typeof slots, amount: number) =>
      taxSlotsForNewAmount(
        previous,
        otherIncomeSuggestedTaxes(amount, previous, () => false),
      );
    expect(edit(edit(edit(slots, 110), 1), 11)[0].amount).toBe("1.00");
  });

  it("lets a tax worked out from its rate follow the amount, and keeps one typed by hand", () => {
    const slot = (amount: string) => ({ name: "Sales Tax", percent: "10", amount });
    expect(taxSlotsForNewAmount([slot("10.00")], ["10.00"])).toEqual([slot("")]);
    expect(taxSlotsForNewAmount([slot("7.25")], ["10.00"])).toMatchObject([slot("7.25")]);
    const typed = { ...slot("10.00"), manual: true };
    expect(taxSlotsForNewAmount([typed], ["10.00"])).toEqual([typed]);
    // No rate to work it out from.
    expect(taxSlotsForNewAmount([slot("10.00"), slot("")], [null, null])).toEqual([
      slot("10.00"),
      slot(""),
    ]);
  });
});

describe("otherIncomeSuggestedTaxes (#437)", () => {
  const compound = (name: string) => name === "QST";
  it("backs one tax out of the amount", () => {
    expect(
      otherIncomeSuggestedTaxes(110, [{ name: "Sales Tax", percent: "10" }], compound),
    ).toEqual(["10.00"]);
  });
  it("adds two plain taxes' rates together", () => {
    expect(
      otherIncomeSuggestedTaxes(
        112,
        [
          { name: "GST", percent: "5" },
          { name: "PST", percent: "7" },
        ],
        compound,
      ),
    ).toEqual(["5.00", "7.00"]);
  });
  it("charges a compound second tax on the amount plus the first, in either slot", () => {
    const gst = { name: "GST", percent: "5" };
    const qst = { name: "QST", percent: "9" };
    expect(otherIncomeSuggestedTaxes(114.45, [gst, qst], compound)).toEqual(["5.00", "9.45"]);
    expect(otherIncomeSuggestedTaxes(114.45, [qst, gst], compound)).toEqual(["9.45", "5.00"]);
  });
  it("takes a tax typed by hand out of the amount before working out the other", () => {
    // 114 with 4 typed for the first: 10% of the 100 left is 10, not 9.91.
    const slots = [
      { name: "Tax A", percent: "5", amount: "4.00" },
      { name: "Tax B", percent: "10", amount: "" },
    ];
    expect(otherIncomeSuggestedTaxes(114, slots, compound)[1]).toBe("10.00");
    // A tax with no rate is always typed, and is taken out the same way.
    const [, rated] = [{ ...slots[0], percent: null }, slots[1]];
    expect(
      otherIncomeSuggestedTaxes(114, [{ ...slots[0], percent: null }, rated], compound)[1],
    ).toBe("10.00");
    // The typed one still says what its own rate gives, so an unchanged tax follows a new amount.
    expect(
      otherIncomeSuggestedTaxes(115, [{ ...slots[0], amount: "5.00" }, slots[1]], compound)[0],
    ).toBe("5.00");
  });
  it("suggests nothing for an empty slot, a tax without a rate, or no amount", () => {
    expect(
      otherIncomeSuggestedTaxes(
        110,
        [
          { name: "", percent: null },
          { name: "Sales Tax", percent: "10" },
        ],
        compound,
      ),
    ).toEqual([null, "10.00"]);
    expect(otherIncomeSuggestedTaxes(110, [{ name: "Levy", percent: null }], compound)).toEqual([
      null,
    ]);
    expect(otherIncomeSuggestedTaxes(null, [{ name: "GST", percent: "5" }], compound)).toEqual([
      null,
    ]);
  });
});

// #460: KWD and the other three-decimal currencies keep their fils on import and on edit.
describe("three-decimal currencies (#460)", () => {
  it("imports a KWD row and its tax to the fils", () => {
    const { rows, problems } = parseOtherIncomeCsv(
      [
        {
          date: "2026-03-01",
          source: "Workshop",
          amount: "10.505",
          currency: "KWD",
          "tax amount": "0.505",
        },
      ],
      { baseCurrency: "USD", clients: [] },
    );
    expect(problems).toEqual([]);
    expect(rows[0]).toMatchObject({ amount: "10.505", currencyCode: "KWD" });
    expect(rows[0].taxes[0]).toMatchObject({ amount: "0.505" });
  });

  it("reads a stored KWD tax without rounding it to cents", () => {
    expect(otherIncomeTaxesOf([{ name: "VAT", percent: "5", amount: "0.505" }])).toEqual([
      { name: "VAT", percent: "5", amount: "0.505" },
    ]);
    expect(otherIncomeTaxesOf([{ name: "GST", amount: "5" }])[0].amount).toBe("5.00");
  });
});
