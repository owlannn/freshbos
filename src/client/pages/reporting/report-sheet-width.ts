/**
 * Manual Expand / Collapse override for a report's paper sheet (#1078).
 *
 * Wide reports (Profit & Loss, Revenue by Client, Recurring Revenue, or >6 columns) open expanded
 * by default; narrower reports open at the 880 px paper width. Clicking Collapse or Expand flips
 * the current state for that report, and navigating to another report resets the override so each
 * report opens at its intended default width.
 */
export type SheetWidthOverride = {
  reportId: string;
  expanded: boolean;
} | null;

/** Whether the report sheet should render at full width (`100%`) or standard width (`880px`). */
export function resolveSheetExpanded(
  reportId: string,
  isWideReport: boolean,
  override: SheetWidthOverride,
): boolean {
  if (override && override.reportId === reportId) return override.expanded;
  return isWideReport;
}

/** Toggles the sheet width for `reportId` from whatever state is currently displayed. */
export function toggleSheetExpanded(
  reportId: string,
  isWideReport: boolean,
  override: SheetWidthOverride,
): NonNullable<SheetWidthOverride> {
  return {
    reportId,
    expanded: !resolveSheetExpanded(reportId, isWideReport, override),
  };
}
