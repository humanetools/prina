/**
 * Search-index upkeep (management plane). The same command as REST `POST /api/search/reindex`;
 * the session's role needs the workspace-settings right.
 */
import type { CommandCtx } from "../commands/context.js";
import { searchReindex, searchStatus } from "../modules/entry/reindex.js";
import type { McpToolDef } from "./tools.js";

type Json = Record<string, unknown>;
type Handler = (args: Json) => Promise<unknown>;

export function addSearchTools(add: (tool: McpToolDef, handler: Handler) => void, ctx: CommandCtx): void {
  add(
    {
      name: "search_reindex",
      description:
        "Rebuild the search text (full-text and semantic search) of existing entries. Search text is written when an " +
        "entry is saved, so after a change to what goes into it — a JSON field switched to `searchable: true`, a field " +
        "set to `searchable: false` — existing entries need this. Values, versions and updatedAt are untouched; published " +
        "entries whose text changed are queued for re-embedding, and so are published entries whose vector is missing, failed " +
        "or from another model. Returns { types, scanned, changed, embeddingsQueued, embeddingsRetried }.",
      inputSchema: {
        type: "object",
        properties: { typeUid: { type: "string", description: "One content type only; every type when omitted." } },
        additionalProperties: false,
      },
    },
    (args) => searchReindex.run(args, ctx),
  );
  add(
    {
      name: "search_status",
      description:
        "How far the semantic index is: over published entries, how many vectors are pending, ready, failed, missing, or from " +
        "another model than the current one. Failed or missing ones go back in the queue with search_reindex.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
    },
    () => searchStatus.run({}, ctx),
  );
}
