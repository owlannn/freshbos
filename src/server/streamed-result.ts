/**
 * A list op's whole answer as a byte stream (#898). "Select all N matching" and the CSV exports ask
 * a list page op for every matching row (`all`), which can pass the 32 MiB one Durable Object
 * result may hold. Workers RPC streams a returned ReadableStream with flow control, outside that
 * limit, so the object runs the op once (one ordered selection) and sends its JSON in bounded
 * chunks; the Worker passes the stream on as the response body without holding it.
 */
import type { OpResult } from "./ops/types";

/** An op result whose JSON body (the op's `data`) comes as a stream instead of `data`. */
export type StreamedOpResult<T = unknown> = OpResult<T> & { body?: ReadableStream<Uint8Array> };

/** Rows per stream chunk. */
export const STREAM_ROWS_PER_CHUNK = 500;

/**
 * The result with its JSON body as a byte stream when it holds a list page's rows: a `rows` array
 * in the body or in its `data` (`{ data: { rows, total, ... } }`, what the list page ops answer).
 * Anything else is returned as it is. The stream's JSON is the same as `JSON.stringify(body)`.
 */
export function streamListResult(
  result: OpResult,
  rowsPerChunk = STREAM_ROWS_PER_CHUNK,
): StreamedOpResult {
  if (!result.ok) return result;
  const body = result.data;
  const holder = rowsHolder(body) ?? rowsHolder(isObject(body) ? body.data : undefined);
  if (!holder) return result;
  const rows = holder.rows as unknown[];
  // The body as JSON around a marker where the rows go.
  const marker = `\u0000rows:${crypto.randomUUID()}`;
  holder.rows = marker;
  let around: string;
  try {
    around = JSON.stringify(body);
  } finally {
    holder.rows = rows;
  }
  const [head, tail] = around.split(JSON.stringify(marker));
  if (tail === undefined) return result;
  return { ...result, data: null, body: jsonRowsStream(head, rows, tail, rowsPerChunk) };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function rowsHolder(value: unknown): Record<string, unknown> | null {
  return isObject(value) && Array.isArray(value.rows) ? value : null;
}

/** `head`, the rows as a JSON array, then `tail`, as UTF-8: a chunk of rows per pull. */
function jsonRowsStream(
  head: string,
  rows: unknown[],
  tail: string,
  rowsPerChunk: number,
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  let list: unknown[] | null = rows;
  let next = -1;
  // Only byte streams may cross Workers RPC.
  return new ReadableStream({
    type: "bytes",
    pull(controller) {
      if (!list) return;
      let text = "";
      if (next < 0) {
        text = `${head}[`;
        next = 0;
      }
      const end = Math.min(list.length, next + rowsPerChunk);
      for (let i = next; i < end; i++) {
        // JSON.stringify turns undefined (and functions) in an array into null.
        text += (i > 0 ? "," : "") + (JSON.stringify(list[i]) ?? "null");
      }
      next = end;
      const done = next >= list.length;
      if (done) {
        text += `]${tail}`;
        list = null;
      }
      controller.enqueue(encoder.encode(text));
      if (done) controller.close();
    },
    cancel() {
      list = null;
    },
  });
}
