/**
 * A report page's period, between the URL (src/client/lib/report-search.ts) and the Settings
 * drawer's Date Range / As Of field (src/client/pages/reporting/report-filters.tsx), #962.
 *
 *   range reports:  ?preset=lastQuarter | ?start=…&end=… (Custom) | nothing (This Year)
 *   As Of reports:  ?preset=endOfLastMonth | ?asOf=… (Custom) | nothing (Today)
 */
import {
  asOfPreset,
  asOfPresetOptions,
  rangePreset,
  rangePresetOptions,
} from "../../../shared/report-presets";
import type {
  AsOfPresetKey,
  PresetCalendar,
  PresetOption,
  RangePresetKey,
} from "../../../shared/report-presets";
import type { ReportSearch } from "../../lib/report-search";

export type ReportPeriod = {
  /** The preset key, or "custom". */
  preset: string;
  start: string;
  end: string;
};

export type PeriodMode = {
  asOf: boolean;
  /** The range presets offered (in order); As Of reports offer `asOfPresets`. */
  presets: readonly RangePresetKey[];
  asOfPresets?: readonly AsOfPresetKey[];
};

export const DEFAULT_RANGE_PRESET = "thisYear";
export const DEFAULT_AS_OF_PRESET = "today";

/** The presets a report's select lists (Custom comes last, added by the field). */
export function periodOptions(
  mode: PeriodMode,
  today: string,
  cal: PresetCalendar,
): PresetOption[] {
  return mode.asOf
    ? asOfPresetOptions(today, cal, mode.asOfPresets)
    : rangePresetOptions(mode.presets, today, cal);
}

/** The period the URL asks for (a preset is worked out from today; a bad one falls back). */
export function periodFromSearch(
  search: ReportSearch,
  mode: PeriodMode,
  today: string,
  cal: PresetCalendar,
): ReportPeriod {
  if (mode.asOf) {
    const fromPreset = search.preset ? asOfPreset(search.preset, today, cal) : null;
    if (fromPreset) return { preset: search.preset!, start: fromPreset, end: fromPreset };
    const date = search.asOf ?? search.end;
    if (date) return { preset: "custom", start: date, end: date };
    return { preset: DEFAULT_AS_OF_PRESET, start: today, end: today };
  }
  const fromPreset = search.preset ? rangePreset(search.preset, today, cal) : null;
  if (fromPreset) return { preset: search.preset!, ...fromPreset };
  const year = rangePreset(DEFAULT_RANGE_PRESET, today, cal)!;
  if (search.start || search.end)
    return { preset: "custom", start: search.start ?? year.start, end: search.end ?? year.end };
  return { preset: DEFAULT_RANGE_PRESET, ...year };
}

/** The URL params for a period chosen in the drawer (the default period adds none). */
export function periodToSearch(period: ReportPeriod, mode: PeriodMode): ReportSearch {
  if (mode.asOf) {
    if (period.preset === DEFAULT_AS_OF_PRESET) return {};
    if (period.preset === "custom") return { asOf: period.end };
    return { preset: period.preset };
  }
  if (period.preset === DEFAULT_RANGE_PRESET) return {};
  if (period.preset === "custom") return { start: period.start, end: period.end };
  return { preset: period.preset };
}
