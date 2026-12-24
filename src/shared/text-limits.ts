/**
 * A line's longest description (docs/limits.md). Grouped time billing lists every entry's date,
 * hours and note in one line, so it is far longer than other text: about 8,000 entries with
 * 100-character notes. The resource API refuses longer ones (src/server/repositories/validation.ts),
 * and a grouped line that would pass it is cut short with a note saying how many entries it lists.
 */
export const MAX_LINE_DESCRIPTION_LENGTH = 1_000_000;

/**
 * Durable Object SQLite caps one row at 2 MB. A document's lines are stored together in one row
 * (raw_json or lines_json), so their JSON in UTF-8 must stay under this budget, leaving room for
 * the rest of the row.
 */
export const MAX_LINES_ROW_BYTES = 1_500_000;

const encoder = new TextEncoder();

/** UTF-8 bytes, as the database stores text. */
export function utf8ByteLength(text: string): number {
  return encoder.encode(text).length;
}
