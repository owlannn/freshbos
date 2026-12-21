import { describe, expect, it } from "vite-plus/test";
import { validateBillListSearch } from "./bill-search";

describe("validateBillListSearch", () => {
  it("keeps well-formed filters", () => {
    expect(
      validateBillListSearch({
        vendor: "v-1",
        status: "Unpaid",
        aging: "31-60",
        from: "2026-01-01",
        to: "2026-03-31",
        currency: "cad",
      }),
    ).toEqual({
      vendor: "v-1",
      status: "unpaid",
      aging: "31-60",
      from: "2026-01-01",
      to: "2026-03-31",
      currency: "CAD",
    });
    expect(validateBillListSearch({ status: "overdue", aging: "91+", vendor: 42 })).toEqual({
      status: "overdue",
      aging: "91+",
      vendor: "42",
    });
    for (const status of ["unpaid", "overdue", "partial", "paid", "draft"]) {
      expect(validateBillListSearch({ status })).toEqual({ status });
    }
  });

  it("keeps the table's search, sort, paging and view", () => {
    expect(
      validateBillListSearch({
        vendor: "v-2",
        status: "overdue",
        q: "paper",
        sort: "amount",
        dir: "asc",
        page: 2,
        per: 50,
        view: "archived",
      }),
    ).toEqual({
      vendor: "v-2",
      status: "overdue",
      q: "paper",
      sort: "amount",
      dir: "asc",
      page: 2,
      per: 50,
      view: "archived",
    });
  });

  it("drops unknown or malformed values", () => {
    expect(
      validateBillListSearch({
        vendor: "   ",
        status: "all",
        aging: "7",
        from: "yesterday",
        to: 5,
        currency: "dollars",
        view: "trash",
        per: 7,
        extra: "x",
      }),
    ).toEqual({});
  });
});
