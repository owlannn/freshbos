/**
 * Images in rich text (proposal sections, agreements and their templates) are shown to whoever has
 * the record's share or signing link, and drawn in its PDF. So saving one checks every image the
 * text keeps once sanitised (src/shared/rich-text.ts): the editor must be able to open the file
 * (src/server/ops/domain-files.ts). A missing file is refused the same way as one they can't open,
 * so saving says nothing about which ids exist. Images the record already shows are left alone:
 * saving text again works after one of its images was deleted.
 */
import { OpError } from "./types";
import type { OpContext } from "./types";
import { assertFileAllowed } from "./domain-files";

const NOT_FOUND = "An image in the text can't be found. Remove it and add it again.";

export function assertInlineImagesAllowed(
  ctx: OpContext,
  fileIds: Iterable<string>,
  alreadyShown: Iterable<string> = [],
): void {
  const kept = new Set(alreadyShown);
  for (const id of fileIds) {
    if (kept.has(id)) continue;
    const exists = ctx.sqlite.prepare("SELECT 1 FROM files WHERE source_id = ?").get(id);
    if (!exists) throw new OpError(404, NOT_FOUND);
    try {
      assertFileAllowed(ctx, id, "read");
    } catch (err) {
      if (err instanceof OpError && err.status === 404) throw new OpError(404, NOT_FOUND);
      throw err;
    }
  }
}
