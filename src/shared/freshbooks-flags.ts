/** Reads a FreshBooks boolean flag (`true`/`false`, `1`/`0`, `"true"`/`"false"`, `"1"`/`"0"`). */
export function booleanFlag(value: unknown): boolean | null {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value !== 0 : null;
  if (typeof value === "string") {
    const s = value.trim().toLowerCase();
    if (s === "true" || s === "1") return true;
    if (s === "false" || s === "0") return false;
  }
  return null;
}
