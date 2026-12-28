import { describe, expect, it } from "vite-plus/test";
import {
  allFreshBooksEndpoints,
  buildReportRequests,
  freshBooksEndpoints,
  reportEndpoints,
} from "./freshbooks-endpoints";

describe("FreshBooks endpoint inventory", () => {
  it("includes the core accounting resources", () => {
    const ids = freshBooksEndpoints.map((endpoint) => endpoint.id);

    expect(ids).toContain("clients");
    expect(ids).toContain("invoices");
    expect(ids).toContain("estimates");
    expect(ids).toContain("payments");
    expect(ids).toContain("expenses");
    expect(ids).toContain("timeEntries");
  });

  it("tracks report endpoints separately from CRUD resources", () => {
    expect(reportEndpoints.every((endpoint) => endpoint.id.startsWith("report:"))).toBe(true);
    expect(allFreshBooksEndpoints.length).toBeGreaterThan(freshBooksEndpoints.length);
  });

  it("still sends the dates of a report asked for on its own, when no currency is known", () => {
    const year = [{ startDate: "2025-01-01", endDate: "2025-06-30" }];
    expect(buildReportRequests("report:payments_collected", year, [])).toEqual([
      {
        id: "report:payments_collected:2025-01-01:2025-06-30:all:default",
        query: { start_date: "2025-01-01", end_date: "2025-06-30" },
      },
    ]);
  });

  it("defines export metadata for every endpoint", () => {
    for (const endpoint of allFreshBooksEndpoints) {
      expect(endpoint.label).toBeTruthy();
      expect(endpoint.path).toMatch(/^\//);
      expect(endpoint.scopes.length).toBeGreaterThan(0);
    }
  });
});
