import type { DatabaseClient } from "../../db/client";
import { expenseCategories } from "../../db/schema";
import { FRESHBOOKS_EXPENSE_CATEGORIES } from "../../shared/expense-categories";
import { createTypedResource } from "./resources";

/** FreshBooks' starter main categories and subcategories for a fresh install (#1179). */
export const DEFAULT_EXPENSE_CATEGORIES = FRESHBOOKS_EXPENSE_CATEGORIES;

/**
 * Seeds FreshBooks' starter expense categories (main categories and subcategories) when the
 * business has none (a fresh install without an import). Existing businesses keep the categories
 * they already have. Returns how many categories were created.
 */
export function ensureDefaultExpenseCategories(db: DatabaseClient): number {
  const hasAny =
    db.select({ id: expenseCategories.id }).from(expenseCategories).limit(1).all().length > 0;
  if (hasAny) return 0;
  let created = 0;
  for (const main of DEFAULT_EXPENSE_CATEGORIES) {
    const parent = createTypedResource(db, "expenseCategories", {
      category: main.category,
      isCogs: main.isCogs,
    }) as { sourceId: string } | null;
    created += 1;
    if (!parent?.sourceId) continue;
    for (const sub of main.subcategories) {
      createTypedResource(db, "expenseCategories", {
        category: sub,
        parentSourceId: parent.sourceId,
        isCogs: main.isCogs,
      });
      created += 1;
    }
  }
  return created;
}
