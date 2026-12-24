/**
 * Storage destination interface for off-site backups (#939).
 *
 * Both S3-compatible storage (./s3-client.ts) and Google Drive (./google-drive.ts) implement this
 * interface so scheduled backups (./run.ts) and restores (./restore.ts) work identically across
 * destinations.
 */

export type OffsiteProvider = "s3" | "google_drive";

/**
 * An error returned by an off-site storage provider (or the network), with HTTP status and
 * sanitized provider error code when known.
 */
export class OffsiteStorageError extends Error {
  override name = "OffsiteStorageError";
  readonly reconnectRequired: boolean;

  constructor(
    message: string,
    readonly status: number,
    readonly code: string | null = null,
    options?: { reconnectRequired?: boolean },
  ) {
    super(message);
    this.reconnectRequired = Boolean(options?.reconnectRequired);
  }
}

/** True when `err` indicates the requested object/file was not found at the destination. */
export function isNotFoundError(err: unknown): boolean {
  return err instanceof OffsiteStorageError && err.status === 404;
}

/** Streaming chunked upload writer holding one part/chunk in memory at a time. */
export type OffsiteUploadWriter = {
  /** Bytes written so far. */
  readonly bytes: number;
  write(data: Uint8Array): Promise<void>;
  close(): Promise<void>;
  abort(): Promise<void>;
};

export type OffsiteDestination = {
  readonly provider: OffsiteProvider;
  /** Writes a complete small object (e.g. manifest.json.enc, connection test). */
  putBytes(key: string, body: Uint8Array): Promise<void>;
  /** Creates a streaming chunked upload writer for large objects. */
  putStream(key: string, partBytes?: number): OffsiteUploadWriter;
  /** Reads a small object (e.g. manifest.json.enc), capped at MAX_RESPONSE_BYTES. */
  getObject(key: string): Promise<Uint8Array>;
  /** Streams an object's body (for database.sql.enc and backed-up R2 files). */
  getObjectStream(key: string): Promise<ReadableStream<Uint8Array>>;
  /**
   * Lists object keys under `prefix`, or immediate child folders ending in `/` when `delimiter`
   * is `"/"`.
   */
  list(prefix: string, delimiter?: string): Promise<string[]>;
  /** Deletes a single object at `key`. Throws OffsiteStorageError(404) if missing. */
  delete(key: string): Promise<void>;
  /** Deletes an entire folder prefix (e.g. `<prefix>backups/bosbooks-.../`). */
  deleteFolder(folderPrefix: string): Promise<void>;
  /** Writes, lists and deletes a small test object under `prefix` to verify access. */
  testConnection(prefix: string): Promise<void>;
};
