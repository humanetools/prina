/**
 * Storage abstraction (T4.1) — S3-compatible is the standard; local filesystem is a dev/demo fallback.
 * Principle 1: "runs with just Postgres + S3-compatible storage" — no dependencies other than the adapter.
 */

export interface PresignedUpload {
  url: string;
  method: "PUT";
  headers?: Record<string, string>;
  /** Expiry in seconds */
  expiresIn: number;
}

export interface StorageAdapter {
  kind: "s3" | "local";
  /**
   * Signed URL for direct client uploads, made for the address browsers are given (104-IMPL). `endpoint` makes
   * it for another one, to try an address before it is saved (null = the server's own).
   */
  presignUpload(key: string, mime: string, expiresSec?: number, endpoint?: string | null): Promise<PresignedUpload>;
  /** Server-side store (used by the local upload route, tests, and import) */
  put(key: string, body: Buffer, mime?: string): Promise<void>;
  /** Existence/size check. null if missing */
  head(key: string): Promise<{ size: number } | null>;
  /** Read for metadata extraction (may truncate beyond maxBytes). null if missing */
  read(key: string, maxBytes?: number): Promise<Buffer | null>;
  delete(key: string): Promise<void>;
  /**
   * Original URL (S3=presigned GET, local=core serving path). Served inline by default — the
   * admin preview and delivery redirects use it. With `attachment` (the asset's filename) the
   * response carries `Content-Disposition: attachment`, so a browser saves the file under that
   * name instead of rendering it — the DAM "Download" button.
   */
  downloadUrl(key: string, attachment?: string): Promise<string>;
  /**
   * The file as a stream, for serving it through the core (69-IMPL) — never read whole into memory.
   * `range` is the request's Range header (`bytes=…`), passed as is; a part comes back with `contentRange`.
   * `ifNoneMatch` lets the storage answer "not modified". null = no such file.
   */
  stream(key: string, opts?: { range?: string; ifNoneMatch?: string }): Promise<StoredStream | null>;
}

export type StoredStream =
  | { status: 304; etag?: string }
  | { status: 416; size?: number }
  | {
      status: 200 | 206;
      body: NodeJS.ReadableStream;
      /** bytes in this response */
      contentLength?: number;
      /** `bytes a-b/size` on a 206 */
      contentRange?: string;
      etag?: string;
      lastModified?: Date;
    };
