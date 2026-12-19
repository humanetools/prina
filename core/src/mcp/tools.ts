/**
 * Automatic MCP tool generation (T6.2/T6.3) — the third derivation of the schema pipeline (T1.3).
 * Content type definition → JSON Schema → tool inputSchema. Execution is only existing command calls
 * (Phase 6 premise: no new business logic).
 */
import { and, eq } from "drizzle-orm";
import { EntryStatus } from "@prina/shared";
import { contentTypes, workspaces } from "../db/schema/index.js";
import type { Db } from "../db/client.js";
import type { CommandCtx, Services } from "../commands/context.js";
import { compileDefinitionToObjectSchema } from "../content/schema-compiler.js";
import { loadComponentMap } from "../modules/content-type/repo.js";
import {
  entryCreate,
  entryDelete,
  entryGet,
  entryList,
  entryUpdate,
} from "../modules/entry/commands.js";
import { entryTransition } from "../modules/entry/transition-commands.js";
import { entryBulkCreate } from "../modules/entry/bulk-commands.js";
import { searchPublished } from "../modules/delivery/search.js";
import { traverseGraph } from "../modules/delivery/traverse.js";
import { deliveryGet, deliveryList, type DeliveryCtx } from "../modules/delivery/service.js";
import { executeGraphql, schemaSdl } from "../modules/graphql/execute.js";
import { addStaticEntryTools } from "./entry-tools.js";
import { addSchemaTools } from "./schema-tools.js";
import { addSettingsTools } from "./settings-tools.js";
import { addWebhookTools } from "./webhook-tools.js";
import { addSearchTools } from "./search-tools.js";
import { addMarkupTools } from "./markup-tools.js";
import { addAssetTools, agentUploadsAllowed } from "./asset-tools.js";
import { addAdminTools, type OptInAccess } from "./admin-tools.js";
import { notFormKind } from "../modules/content-type/kinds.js";

export interface McpToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

type Json = Record<string, unknown>;
type Handler = (args: Json) => Promise<unknown>;

export interface ToolSet {
  tools: McpToolDef[];
  handlers: Map<string, Handler>;
}

const ID = { type: "string", format: "uuid" };

/** Management plane (T6.2): per-type CRUD, transitions, bulk creation + CTB */
export async function buildManagementTools(
  db: Db,
  services: Services,
  ctx: CommandCtx,
  /**
   * `origin`: the address the MCP client called — makes a relative upload address (local storage) absolute.
   * `optIn`: what the session may reach of the opt-in tool groups (AI providers, delivery tokens) — the
   * token's scopes; "all" for the admin's tool viewer. Default: none.
   */
  opts: { origin?: string; optIn?: OptInAccess } = {},
): Promise<ToolSet> {
  // No per-type entry tools for a form type: what visitors sent is not an agent's to read (76-IMPL).
  // The type itself stays reachable through the schema tools.
  const types = await db
    .select()
    .from(contentTypes)
    .where(and(eq(contentTypes.workspaceId, ctx.workspaceId), notFormKind));
  const componentMap = await loadComponentMap(db, ctx.workspaceId);

  const tools: McpToolDef[] = [];
  const handlers = new Map<string, Handler>();
  // First registration wins — the static entry tools must beat a per-type name collision
  const add = (tool: McpToolDef, handler: Handler) => {
    if (handlers.has(tool.name)) return;
    tools.push(tool);
    handlers.set(tool.name, handler);
  };
  // Content-type (schema) tools — list/create/update/delete
  addSchemaTools(add, db, services, ctx);

  // Markup — a type's template and partials (template.liquid · style.css · script.js)
  addMarkupTools(add, ctx);

  // Workspace settings — SEO/GEO defaults and GA4 market config
  addSettingsTools(add, ctx);

  // Webhooks — telling a front end that content changed (70-IMPL)
  addWebhookTools(add, ctx);
  addSearchTools(add, ctx);

  // File upload by one-time address (58-IMPL) — unless the workspace switched it off
  const [ws] = await db.select({ settings: workspaces.settings }).from(workspaces).where(eq(workspaces.id, ctx.workspaceId)).limit(1);
  if (agentUploadsAllowed(ws?.settings)) addAssetTools(add, ctx, opts.origin);

  // Taxonomies, filing entries, and the opt-in groups (59-IMPL)
  addAdminTools(add, ctx, opts.optIn ?? {});
  // The edition's own management tools — knowledge surface and chatbot operations
  if (services.managementMcpTools) {
    for (const t of await services.managementMcpTools({ db, services, ctx })) add(t.tool, t.handler);
  }

  // Static entry tools (uid as argument) — stale-proof; registered before the per-type
  // loop so they win any name collision
  addStaticEntryTools(add, db, ctx);

  for (const type of types) {
    const valuesSchema = compileDefinitionToObjectSchema(type.definition, {
      registry: services.registry,
      resolveComponent: (uid) => componentMap.get(uid),
    });
    const uid = type.uid;

    add(
      {
        name: `${uid}_list`,
        description: `List ${type.name}`,
        inputSchema: {
          type: "object",
          properties: {
            locale: { type: "string" },
            status: { type: "string", enum: [...Object.values(EntryStatus), "modified"], description: "modified = published, with saved changes that are not on the site yet" },
            page: { type: "integer", minimum: 1 },
            pageSize: { type: "integer", minimum: 1, maximum: 100 },
          },
        },
      },
      (args) => entryList.run({ ...args, typeUid: uid }, ctx),
    );
    add(
      {
        name: `${uid}_get`,
        description: `Get one ${type.name} (effective values and completeness included)`,
        inputSchema: { type: "object", properties: { id: ID }, required: ["id"] },
      },
      (args) => entryGet.run({ ...args, typeUid: uid }, ctx),
    );
    add(
      {
        name: `${uid}_create`,
        description: `Create a ${type.name} (created as draft — publish via ${uid}_transition)`,
        inputSchema: {
          type: "object",
          properties: { values: valuesSchema, locale: { type: "string" } },
          required: ["values"],
        },
      },
      (args) => entryCreate.run({ ...args, typeUid: uid }, ctx),
    );
    add(
      {
        name: `${uid}_update`,
        description: `Patch a ${type.name} (values is a patch — only sent fields change). A published one is not changed on the site: the values become its saved changes (draftStatus) until ${uid}_transition to: published`,
        inputSchema: {
          type: "object",
          properties: { id: ID, values: valuesSchema, publish: { type: "boolean", description: "Save and publish in one call (needs the publish permission)" } },
          required: ["id", "values"],
        },
      },
      (args) => entryUpdate.run({ ...args, typeUid: uid }, ctx),
    );
    add(
      {
        name: `${uid}_delete`,
        description: `Delete one ${type.name} — permanent. To unpublish instead, use ${uid}_transition back to draft`,
        inputSchema: { type: "object", properties: { id: ID }, required: ["id"] },
      },
      (args) => entryDelete.run({ ...args, typeUid: uid }, ctx),
    );
    add(
      {
        name: `${uid}_transition`,
        description: `Move a ${type.name} through the workflow — role permissions and guards apply. On a published one with saved changes (draftStatus set) the move applies to those changes: \`published\` puts them on the site; \`unpublish: true\` with \`draft\` always takes it off the site`,
        inputSchema: {
          type: "object",
          properties: {
            id: ID,
            to: { type: "string", enum: Object.values(EntryStatus) },
            unpublish: { type: "boolean" },
          },
          required: ["id", "to"],
        },
      },
      (args) => entryTransition.run({ ...args, typeUid: uid }, ctx),
    );
    add(
      {
        name: `${uid}_bulk_create`,
        description: `Bulk create ${type.name} (up to 500, returns a per-row result)`,
        inputSchema: {
          type: "object",
          properties: {
            locale: { type: "string" },
            items: {
              type: "array",
              items: {
                type: "object",
                properties: { values: valuesSchema },
                required: ["values"],
              },
              minItems: 1,
              maxItems: 500,
            },
          },
          required: ["items"],
        },
      },
      (args) => entryBulkCreate.run({ ...args, typeUid: uid }, ctx),
    );
  }
  return { tools, handlers };
}

/** Delivery plane (T6.3): read-only, published only + cross-type search */
export async function buildDeliveryTools(
  db: Db,
  services: Services,
  workspace: DeliveryCtx["workspace"],
  localeScope: string | null,
): Promise<ToolSet> {
  // this plane is behind a delivery token of the workspace — the same token that opens protected content
  // on the REST delivery plane (79-IMPL)
  const dctx: DeliveryCtx = { db, services, workspace, includeDraft: false, authorized: true, localeScope };
  const types = await db
    .select({ uid: contentTypes.uid, name: contentTypes.name })
    .from(contentTypes)
    .where(and(eq(contentTypes.workspaceId, workspace.id), notFormKind));

  const tools: McpToolDef[] = [];
  const handlers = new Map<string, Handler>();
  const add = (tool: McpToolDef, handler: Handler) => {
    tools.push(tool);
    handlers.set(tool.name, handler);
  };
  const scopedLocale = (requested: unknown): string | undefined =>
    localeScope ?? (typeof requested === "string" ? requested : undefined);

  add(
    {
      name: "search",
      description:
        "Search across all published content — full text + trigram, fused with semantic vector search when an embedding provider is configured",
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", minLength: 1 },
          typeUid: { type: "string" },
          locale: { type: "string" },
          limit: { type: "integer", minimum: 1, maximum: 50 },
        },
        required: ["query"],
      },
    },
    (args) =>
      searchPublished(db, workspace.id, String(args.query), {
        typeUid: typeof args.typeUid === "string" ? args.typeUid : undefined,
        locale: scopedLocale(args.locale),
        limit: typeof args.limit === "number" ? args.limit : undefined,
      }),
  );

  add(
    {
      name: "graph_traverse",
      description:
        "Traverse the knowledge graph from one published entry along relation fields (multi-hop). " +
        "Pass `path` (chain of relation field names, e.g. [\"series\",\"brand\"]) to follow a specific route, " +
        "or `depth` to expand every relation up to N hops. Returns nodes, edges and the reached targets.",
      inputSchema: {
        type: "object",
        properties: {
          id: ID,
          path: {
            type: "array",
            items: { type: "string" },
            minItems: 1,
            maxItems: 5,
            description: "Relation field names to follow, one per hop",
          },
          depth: { type: "integer", minimum: 1, maximum: 5 },
        },
        required: ["id"],
      },
    },
    (args) =>
      traverseGraph(db, workspace.id, {
        startId: String(args.id),
        path: Array.isArray(args.path) ? (args.path as string[]) : undefined,
        depth: typeof args.depth === "number" ? args.depth : undefined,
        publishedOnly: true,
      }),
  );

  // GraphQL (18-IMPL F) — one query instead of N per-type calls: filters, ordering, relation
  // traversal and field selection in a single round trip. Not offered to locale-scoped tokens:
  // the query language carries its own `locale` argument, which the scope could not override.
  if (localeScope === null) {
    add(
      {
        name: "graphql_schema",
        description:
          "The GraphQL SDL for this workspace's published content (types, `<type>s(where, orderBy, limit, offset)` lists, `<type>(id)` lookups, single types). Read it once, then query with `graphql`.",
        inputSchema: { type: "object", properties: {} },
      },
      () => schemaSdl(dctx),
    );
    add(
      {
        name: "graphql",
        description:
          "Run a read-only GraphQL query over published content. Supports where filters (eq/ne/in/contains/lt/gte/…), orderBy, limit ≤ 100, offset, relation traversal (depth ≤ 6) and field selection — prefer this over chaining *_list/*_get calls. Call graphql_schema first for the exact field names.",
        inputSchema: {
          type: "object",
          properties: {
            query: { type: "string", minLength: 1, description: "GraphQL query document (queries only)" },
            variables: { type: "object", description: "Variable values for the query" },
          },
          required: ["query"],
        },
      },
      (args) =>
        executeGraphql(dctx, {
          query: String(args.query),
          variables: args.variables && typeof args.variables === "object" ? (args.variables as Record<string, unknown>) : undefined,
        }),
    );
  }

  for (const type of types) {
    add(
      {
        name: `${type.uid}_list`,
        description: `List published ${type.name} (paged — check total and page through)`,
        inputSchema: {
          type: "object",
          properties: {
            locale: { type: "string" },
            page: { type: "number" },
            pageSize: { type: "number", description: "max 100" },
          },
        },
      },
      (args) =>
        deliveryList(dctx, type.uid, scopedLocale(args.locale), {
          page: Number(args.page) || 1,
          pageSize: Number(args.pageSize) || 100,
        }),
    );
    add(
      {
        name: `${type.uid}_get`,
        description: `Get one published ${type.name} (effective values)`,
        inputSchema: { type: "object", properties: { id: ID }, required: ["id"] },
      },
      async (args) => {
        const r = await deliveryGet(dctx, type.uid, String(args.id));
        return {
          id: r.entry.id,
          locale: r.entry.locale,
          publishedAt: r.entry.publishedAt,
          values: r.values,
        };
      },
    );
  }
  return { tools, handlers };
}
