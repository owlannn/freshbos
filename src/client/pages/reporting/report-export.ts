/** Most pages a report's CSV export reads (1,000 Audit Log events each, so a million rows). */
export const EXPORT_MAX_PAGES = 1000;

/**
 * Every page of a paged report (the Audit Log), for its CSV export: reads from the first page until
 * a page has no `nextCursor`, or `maxPages` pages. `capped` says rows were left out (#976), so the
 * export can say so instead of quietly stopping.
 */
export async function readAllReportPages<Row>(
  fetchPage: (cursor: string) => Promise<{ rows: Row[]; nextCursor?: string | null }>,
  maxPages = EXPORT_MAX_PAGES,
): Promise<{ rows: Row[]; capped: boolean }> {
  const rows: Row[] = [];
  let cursor = "";
  for (let page = 0; page < maxPages; page++) {
    const next = await fetchPage(cursor);
    rows.push(...next.rows);
    if (!next.nextCursor) return { rows, capped: false };
    cursor = next.nextCursor;
  }
  return { rows, capped: true };
}
