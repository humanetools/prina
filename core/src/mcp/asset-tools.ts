/**
 * Asset upload over MCP (58-IMPL) — Prina hands out a one-time upload address; the file never travels
 * through MCP (tool calls carry JSON only, and base64 would bloat every image by a third).
 *
 *   asset_request_upload → { asset, upload: { url, method: PUT, headers, expiresIn } }
 *   PUT the file to upload.url with upload.headers
 *   asset_confirm_upload → the asset, ready (size, dimensions, metadata read from storage)
 *
 * An agent that can only call tools — no HTTP of its own (an image it generated sits in a sandbox) —
 * sends the bytes inside the call instead: asset_upload takes the file as base64 and Prina stores it.
 * That costs a third more in size and is capped (MCP_UPLOAD_MAX_BYTES); the address route stays first.
 *
 * The commands are the ones the admin's Media Library uses, permission checks included (the token's
 * role needs media create). A workspace can switch the pair off (`settings.mcp.agentUploads: false`):
 * behind a company network an outside agent cannot reach the storage address, and a tool that is
 * offered but always fails turns into requests to open the network. Off, the tools are not offered.
 */
import type { CommandCtx } from "../commands/context.js";
import { assetConfirmUpload, assetRequestUpload } from "../modules/asset/commands.js";
import { ValidationError } from "../lib/errors.js";

/** The largest file asset_upload takes, decoded. The MCP route's body limit leaves room for base64 of this. */
export const MCP_UPLOAD_MAX_BYTES = 1 * 1024 * 1024;
/** What the MCP route accepts in one request: the base64 of the largest upload (≈1.34 MB) and the rest of the call */
export const MCP_BODY_LIMIT = 2 * 1024 * 1024;

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/**
 * The file in a call: plain base64, or a data URL (`data:image/png;base64,…`), whose type then fills a
 * missing `mime`. Whitespace (line-wrapped base64) is allowed; anything else that is not base64 is refused
 * rather than decoded into something else.
 */
export function decodeUpload(data: string, mime: string | undefined): { bytes: Buffer; mime: string } {
  let body = data.trim();
  let type = mime?.trim() || "";
  const m = /^data:([^;,]+)?(;[^,]*)?,/.exec(body);
  if (m) {
    if (!/;base64/i.test(m[2] ?? "")) throw new ValidationError("A data URL must be base64 (data:<type>;base64,…)");
    type = type || (m[1] ?? "");
    body = body.slice(m[0].length);
  }
  body = body.replace(/\s+/g, "");
  if (!body || body.length % 4 === 1 || !BASE64.test(body)) throw new ValidationError("`data` is not base64");
  const bytes = Buffer.from(body, "base64");
  if (bytes.length === 0) throw new ValidationError("`data` decodes to an empty file");
  if (bytes.length > MCP_UPLOAD_MAX_BYTES) {
    throw new ValidationError(
      `The file is ${bytes.length} bytes — asset_upload takes up to ${MCP_UPLOAD_MAX_BYTES} (${MCP_UPLOAD_MAX_BYTES / 1024 / 1024} MB). ` +
        "Make it smaller (a JPEG or WebP at the size the page shows), or use asset_request_upload, which has no such limit.",
    );
  }
  if (!type) throw new ValidationError("Give `mime` (e.g. image/png) or send the file as a data URL");
  return { bytes, mime: type };
}
import type { McpToolDef } from "./tools.js";

type Json = Record<string, unknown>;
type Handler = (args: Json) => Promise<unknown>;

/** Whether agents may upload files over MCP in this workspace — on unless switched off */
export function agentUploadsAllowed(settings: unknown): boolean {
  const mcp = (settings as { mcp?: { agentUploads?: unknown } } | null)?.mcp;
  return mcp?.agentUploads !== false;
}

/**
 * The upload address as an agent can use it. The S3 adapter signs an absolute URL; the local adapter
 * returns a path on Prina itself, which only means something next to the address the agent called.
 */
export function absoluteUploadUrl(url: string, origin: string | undefined): string {
  if (/^https?:\/\//i.test(url) || !origin) return url;
  return `${origin.replace(/\/+$/, "")}${url.startsWith("/") ? "" : "/"}${url}`;
}

export function addAssetTools(
  add: (tool: McpToolDef, handler: Handler) => void,
  ctx: CommandCtx,
  origin: string | undefined,
): void {
  add(
    {
      name: "asset_request_upload",
      description:
        "Step 1 of 3 to add a file (an image, a PDF …) to the Media Library. Returns the new asset (status " +
        "`uploading`) and a one-time upload address valid for `upload.expiresIn` seconds. Step 2: send the file's " +
        "bytes with an HTTP PUT to `upload.url`, with every header in `upload.headers` (e.g. " +
        "`curl -X PUT -H 'content-type: image/png' --data-binary @photo.png '<url>'`). The file does not go through " +
        "this MCP connection. Step 3: call asset_confirm_upload with the asset id. `size` must be the file's exact " +
        "byte count; `mime` its real type.",
      inputSchema: {
        type: "object",
        required: ["filename", "mime", "size"],
        properties: {
          filename: { type: "string", minLength: 1, maxLength: 255, description: "File name as it should appear in the library" },
          mime: { type: "string", description: "Content type, e.g. image/png, image/jpeg, application/pdf" },
          size: { type: "integer", minimum: 1, description: "Exact size of the file in bytes" },
          folder: { type: "string", description: "Library folder path, e.g. /products/2026 (default /)" },
        },
        additionalProperties: false,
      },
    },
    async (args) => {
      const out = await assetRequestUpload.run(args, ctx);
      return { ...out, upload: { ...out.upload, url: absoluteUploadUrl(out.upload.url, origin) } };
    },
  );

  add(
    {
      name: "asset_upload",
      description:
        "Add a file to the Media Library in one call, the file inside the call as base64 — for an agent that cannot " +
        "make HTTP requests of its own (e.g. an image it generated). Up to 1 MB decoded; base64 is a third larger, so " +
        "send the image at the size the page shows (a JPEG or WebP, not a full-size PNG). `data` is plain base64 or a " +
        "data URL (data:image/png;base64,…). Returns the asset, ready — use its `id` in an entry's media field. If you " +
        "can make HTTP requests, asset_request_upload is the better route: no size limit and nothing through this connection.",
      inputSchema: {
        type: "object",
        required: ["filename", "data"],
        properties: {
          filename: { type: "string", minLength: 1, maxLength: 255, description: "File name as it should appear in the library, e.g. hero.jpg" },
          data: { type: "string", description: "The file's bytes as base64, or a data URL (data:image/jpeg;base64,…)" },
          mime: { type: "string", description: "Content type, e.g. image/jpeg — taken from a data URL when omitted" },
          folder: { type: "string", description: "Library folder path, e.g. /products/2026 (default /)" },
        },
        additionalProperties: false,
      },
    },
    async (args) => {
      const { bytes, mime } = decodeUpload(String(args.data ?? ""), typeof args.mime === "string" ? args.mime : undefined);
      // The same three steps as the address route, the middle one done here: the request makes the asset and
      // checks the token may add media, the store puts the bytes where the address would have, the confirm
      // reads size, dimensions and metadata (and refuses a JPEG XL by its content).
      const requested = await assetRequestUpload.run(
        { filename: args.filename, mime, size: bytes.length, ...(args.folder !== undefined ? { folder: args.folder } : {}) },
        ctx,
      );
      await ctx.services.storage.adapter.put(requested.asset.storageKey, bytes, mime);
      return assetConfirmUpload.run({ id: requested.asset.id }, ctx);
    },
  );

  add(
    {
      name: "asset_confirm_upload",
      description:
        "Step 3 of 3: after the file was PUT to the upload address, finish the asset — Prina checks the file is in " +
        "storage and reads its size, dimensions and metadata. Returns the asset; use its `id` in an entry's media " +
        "field. Fails if the file has not been uploaded yet.",
      inputSchema: {
        type: "object",
        required: ["id"],
        properties: { id: { type: "string", format: "uuid", description: "The asset id from asset_request_upload" } },
        additionalProperties: false,
      },
    },
    (args) => assetConfirmUpload.run(args, ctx),
  );
}
