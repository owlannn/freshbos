import { describe, expect, it } from "vite-plus/test";
import { readAllReportPages } from "./report-export";

const pages = (n: number) => async (cursor: string) => {
  const i = cursor ? Number(cursor) : 0;
  return { rows: [i], nextCursor: i + 1 < n ? String(i + 1) : undefined };
};

describe("readAllReportPages (#976)", () => {
  it("reads every page", async () => {
    expect(await readAllReportPages(pages(3))).toEqual({ rows: [0, 1, 2], capped: false });
  });

  it("says when it stopped at the page limit with more to read", async () => {
    expect(await readAllReportPages(pages(5), 3)).toEqual({ rows: [0, 1, 2], capped: true });
    // Exactly at the limit, with nothing left, isn't capped.
    expect(await readAllReportPages(pages(3), 3)).toEqual({ rows: [0, 1, 2], capped: false });
  });
});
