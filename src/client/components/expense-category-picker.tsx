/**
 * Grouped expense category dropdown (#1179):
 * - Two top-level headings: Operating Expenses and Cost of Goods Sold
 * - Each main category alphabetically with its colored icon
 * - Its subcategories indented underneath without an icon (both selectable)
 * - Searchable with hierarchy context preserved
 * - Preserves an edited record's hidden category while hiding other hidden categories
 * - Folds all Uncategorized variants into one choice (#430)
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties } from "react";
import { Check, ChevronDown } from "lucide-react";
import type { GenericRow } from "../lib/api";
import { groupExpenseCategories } from "../../shared/expense-categories";
import type {
  ExpenseCategoryItem,
  GroupedCategoryOption,
  UncategorizedMode,
} from "../../shared/expense-categories";
import { isUncategorizedName, UNCATEGORIZED_LABEL } from "../../shared/uncategorized";
import { ExpenseCategoryIcon } from "./expense-category-icon";
import { useListboxId, useListboxKeys, useOutside } from "./inputs";

const useIsoLayoutEffect = typeof window === "undefined" ? useEffect : useLayoutEffect;

export type RawExpenseCategoryRow = GenericRow & {
  category?: string | null;
  parentSourceId?: string | null;
  isCogs?: boolean | null;
  visibilityState?: number | null;
};

export type RawCategoryLike = {
  sourceId?: string | null;
  title?: string | null;
  category?: string | null;
  parentSourceId?: string | null;
  isCogs?: boolean | null;
  visibilityState?: number | null;
  rawJson?: unknown;
};

/** Converts API `expenseCategories` rows (or already-normalized items) into `ExpenseCategoryItem[]`. */
export function normalizeExpenseCategoryRows(
  rows: readonly (RawCategoryLike | ExpenseCategoryItem)[] | undefined | null,
): ExpenseCategoryItem[] {
  if (!rows) return [];
  const out: ExpenseCategoryItem[] = [];
  for (const r of rows) {
    if ("id" in r && "name" in r && typeof r.id === "string" && typeof r.name === "string") {
      out.push(r);
      continue;
    }
    const row = r as RawCategoryLike;
    const raw =
      row.rawJson && typeof row.rawJson === "object"
        ? (row.rawJson as Record<string, unknown>)
        : {};
    const id = String(row.sourceId ?? raw.categoryid ?? raw.id ?? "").trim();
    const name = String(row.category ?? row.title ?? raw.category ?? raw.name ?? "").trim();
    if (!id || !name) continue;
    const parentRaw = row.parentSourceId ?? raw.parentid ?? null;
    const parentSourceId =
      parentRaw !== null && parentRaw !== undefined && String(parentRaw).trim() !== ""
        ? String(parentRaw).trim()
        : null;
    const isCogs = Boolean(row.isCogs ?? raw.is_cogs ?? false);
    const visRaw = row.visibilityState ?? raw.vis_state ?? 0;
    const visibilityState = Number.isFinite(Number(visRaw)) ? Number(visRaw) : 0;
    out.push({ id, name, parentSourceId, isCogs, visibilityState });
  }
  return out;
}

type LeadingEntry = {
  kind: "leading";
  key: string;
  value: string;
  label: string;
};

type CategoryEntry = {
  kind: "category";
  option: GroupedCategoryOption;
};

type PickerEntry = LeadingEntry | CategoryEntry;

export function ExpenseCategoryPicker({
  categories,
  value,
  onChange,
  id,
  ariaLabel,
  placeholder = UNCATEGORIZED_LABEL,
  disabled,
  uncategorizedMode = "blank",
  leadingOption,
  keepHiddenId,
  matchByName = false,
  searchable = true,
  compact = false,
  style,
}: {
  categories: readonly (RawCategoryLike | ExpenseCategoryItem)[] | undefined | null;
  value: string;
  onChange: (value: string, picked?: GroupedCategoryOption | null) => void;
  id?: string;
  ariaLabel?: string;
  placeholder?: string;
  disabled?: boolean;
  uncategorizedMode?: UncategorizedMode;
  /** Optional first option before the grouped sections (e.g. "All Categories", "Automatic"). */
  leadingOption?: { value: string; label: string };
  /** Hidden category id to keep visible in the menu (defaults to `value`). */
  keepHiddenId?: string | null;
  /** Also resolve `value` by category name (for URL filter links like `?category=Travel`). */
  matchByName?: boolean;
  searchable?: boolean;
  compact?: boolean;
  style?: CSSProperties;
}) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const [openAbove, setOpenAbove] = useState(false);
  const closeMenu = () => {
    setOpen(false);
    setQ("");
  };
  const ref = useOutside(open, closeMenu);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const listId = useListboxId();

  const normalized = useMemo(() => normalizeExpenseCategoryRows(categories), [categories]);
  const hiddenKey = keepHiddenId !== undefined ? keepHiddenId : value;

  const allGrouped = useMemo(
    () =>
      groupExpenseCategories(normalized, {
        selectedValue: hiddenKey,
        uncategorizedMode,
      }),
    [normalized, hiddenKey, uncategorizedMode],
  );

  const filteredGrouped = useMemo(
    () =>
      q.trim()
        ? groupExpenseCategories(normalized, {
            selectedValue: hiddenKey,
            uncategorizedMode,
            query: q,
          })
        : allGrouped,
    [normalized, hiddenKey, uncategorizedMode, q, allGrouped],
  );

  const showLeading = useMemo(() => {
    if (!leadingOption) return false;
    const trimmed = q.trim().toLowerCase();
    return !trimmed || leadingOption.label.toLowerCase().includes(trimmed);
  }, [leadingOption, q]);

  const entries: PickerEntry[] = useMemo(() => {
    const out: PickerEntry[] = [];
    if (showLeading && leadingOption) {
      out.push({
        kind: "leading",
        key: `leading:${leadingOption.value}`,
        value: leadingOption.value,
        label: leadingOption.label,
      });
    }
    for (const option of filteredGrouped.flat) {
      out.push({ kind: "category", option });
    }
    return out;
  }, [showLeading, leadingOption, filteredGrouped.flat]);

  const isSelected = (entry: PickerEntry): boolean => {
    if (entry.kind === "leading") return value === entry.value;
    const o = entry.option;
    if (o.value === value) return true;
    if (matchByName && value) {
      if (o.isUncategorized && isUncategorizedName(value)) return true;
      if (o.label === value) return true;
    }
    return false;
  };

  // Resolve the currently selected option for the trigger button display.
  const selectedLeading = leadingOption && value === leadingOption.value ? leadingOption : null;
  const selectedCategory = useMemo(() => {
    if (selectedLeading) return null;
    const byVal = allGrouped.flat.find((o) => o.value === value);
    if (byVal) return byVal;
    if (matchByName && value) {
      if (isUncategorizedName(value)) {
        return allGrouped.flat.find((o) => o.isUncategorized) ?? null;
      }
      return allGrouped.flat.find((o) => o.label === value) ?? null;
    }
    return null;
  }, [selectedLeading, allGrouped.flat, value, matchByName]);

  const pick = (entry: PickerEntry) => {
    setOpen(false);
    setQ("");
    if (entry.kind === "leading") onChange(entry.value, null);
    else onChange(entry.option.value, entry.option);
  };

  const selectedIndex = entries.findIndex(isSelected);
  const kb = useListboxKeys({
    open,
    setOpen: (next) => {
      setOpen(next);
      if (!next) setQ("");
    },
    items: entries,
    onPick: pick,
    selectedIndex,
  });

  useIsoLayoutEffect(() => {
    if (!open || !kb.triggerRef.current) return;
    const rect = kb.triggerRef.current.getBoundingClientRect();
    const spaceBelow = window.innerHeight - rect.bottom;
    const spaceAbove = rect.top;
    setOpenAbove(spaceBelow < 260 && spaceAbove > spaceBelow);
  }, [open, kb.triggerRef]);

  useEffect(() => {
    if (!open) return;
    if (searchable) searchInputRef.current?.focus();
    else kb.listRef.current?.focus();
  }, [open, searchable, kb.listRef]);

  const triggerText = selectedLeading
    ? selectedLeading.label
    : selectedCategory
      ? selectedCategory.label
      : matchByName && value
        ? value
        : placeholder;

  const isPlaceholder = !selectedLeading && !selectedCategory && !(matchByName && value);

  // Build index map from entry key to flat index so keyboard navigation tracks sections cleanly.
  const indexByKey = new Map<string, number>();
  entries.forEach((entry, idx) => {
    indexByKey.set(entry.kind === "leading" ? entry.key : entry.option.key, idx);
  });

  return (
    <div
      className={`ctl cat-picker ${compact ? "cat-picker--compact" : ""}`}
      style={style}
      ref={ref}
      onKeyDown={disabled ? undefined : kb.onKeyDown}
    >
      <button
        type="button"
        id={id}
        ref={kb.triggerRef}
        className={`ctl-trigger ${open ? "open" : ""}`}
        aria-label={ariaLabel ? `${ariaLabel}, ${triggerText}` : undefined}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        disabled={disabled}
        onClick={() => {
          if (!disabled) setOpen((was) => !was);
        }}
      >
        <span className={`val cat-trigger-val ${isPlaceholder ? "placeholder" : ""}`}>
          {selectedCategory && !selectedCategory.isSubcategory ? (
            <ExpenseCategoryIcon
              category={selectedCategory.label}
              isCogs={selectedCategory.isCogs}
              size={15}
            />
          ) : null}
          <span className="cat-trigger-label">{triggerText}</span>
        </span>
        <ChevronDown size={16} className="chev" aria-hidden="true" />
      </button>

      {open && (
        <div className={`ctl-pop cat-picker-pop ${openAbove ? "ctl-pop--above" : ""}`}>
          {searchable && (
            <div className="ctl-search">
              <input
                ref={searchInputRef}
                value={q}
                onChange={(e) => setQ(e.target.value)}
                placeholder="Search categories…"
                role="combobox"
                aria-label="Search categories"
                aria-expanded
                aria-autocomplete="list"
                aria-controls={listId}
                aria-activedescendant={kb.active >= 0 ? `${listId}-${kb.active}` : undefined}
              />
            </div>
          )}
          <div
            id={listId}
            role="listbox"
            aria-label={ariaLabel || "Expense categories"}
            ref={kb.listRef}
            tabIndex={-1}
            aria-activedescendant={kb.active >= 0 ? `${listId}-${kb.active}` : undefined}
            style={{ outline: "none" }}
          >
            {entries.length === 0 && <div className="ctl-empty">No matching categories</div>}

            {showLeading &&
              leadingOption &&
              (() => {
                const entry = entries[0];
                const idx = 0;
                const chosen = isSelected(entry);
                return (
                  <div
                    key={entry.kind === "leading" ? entry.key : "leading"}
                    id={`${listId}-${idx}`}
                    data-idx={idx}
                    role="option"
                    aria-selected={chosen}
                    className={`ctl-opt cat-opt ${chosen ? "selected" : ""} ${idx === kb.active ? "active" : ""}`}
                    onMouseEnter={() => kb.setActive(idx)}
                    onClick={() => pick(entry)}
                  >
                    <span className="cat-opt-label">{leadingOption.label}</span>
                    {chosen && <Check size={15} className="check" aria-hidden="true" />}
                  </div>
                );
              })()}

            {filteredGrouped.sections.map((section) => (
              <div
                key={section.label}
                className="cat-group-block"
                role="group"
                aria-label={section.label}
              >
                <div className="ctl-group cat-group-heading" aria-hidden="true">
                  {section.label}
                </div>
                {section.items.map((opt) => {
                  const idx = indexByKey.get(opt.key) ?? -1;
                  const entry: CategoryEntry = { kind: "category", option: opt };
                  const chosen = isSelected(entry);
                  return (
                    <div
                      key={opt.key}
                      id={`${listId}-${idx}`}
                      data-idx={idx}
                      role="option"
                      aria-selected={chosen}
                      className={`ctl-opt cat-opt ${opt.isSubcategory ? "cat-opt--sub" : "cat-opt--main"} ${chosen ? "selected" : ""} ${idx === kb.active ? "active" : ""}`}
                      onMouseEnter={() => kb.setActive(idx)}
                      onClick={() => pick(entry)}
                    >
                      {!opt.isSubcategory && (
                        <ExpenseCategoryIcon category={opt.label} isCogs={opt.isCogs} size={15} />
                      )}
                      <span className="cat-opt-label">
                        {opt.label}
                        {opt.isSubcategory && opt.parentName ? (
                          <span className="sr-only"> (under {opt.parentName})</span>
                        ) : null}
                        {opt.isHidden ? (
                          <span className="faint" style={{ marginLeft: 6, fontSize: 12 }}>
                            (hidden)
                          </span>
                        ) : null}
                      </span>
                      {chosen && <Check size={15} className="check" aria-hidden="true" />}
                    </div>
                  );
                })}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
