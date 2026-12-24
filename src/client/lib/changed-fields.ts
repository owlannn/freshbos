import { editConflictMessage } from "../../shared/record-version";

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/**
 * The fields of an edit form's body that differ from what the form opened with. An edit sends only
 * these, so a value shown from a cached list (and changed elsewhere since) isn't written back over
 * the newer one just because it was on the form (#427).
 */
export function changedFields<T extends Record<string, unknown>>(
  before: Partial<T>,
  after: T,
): Partial<T> {
  const out: Partial<T> = {};
  for (const key of Object.keys(after) as Array<keyof T>) {
    if (!same(before[key], after[key])) out[key] = after[key];
  }
  return out;
}

/**
 * What an edit saves over a record that may have changed while the form was open: the fields the
 * person changed. Refused when one of those was changed elsewhere too; any other change is kept
 * (stock an invoice sold, time logged on a project, a schedule's next date).
 * `opened`, `edited` and `stored` are the form's body for what it opened with, what it shows now
 * and the record as it is now.
 */
export function changesToSave<T extends Record<string, unknown>>(
  resource: string,
  opened: T,
  edited: T,
  stored: T,
): Partial<T> {
  const changes = changedFields(opened, edited);
  if (Object.keys(changes).some((k) => !same(opened[k], stored[k]) && !same(edited[k], stored[k])))
    throw new Error(editConflictMessage(resource));
  return changes;
}
