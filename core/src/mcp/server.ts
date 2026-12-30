/**
 * MCP server factory (T6.1/T6.2/T6.3) — one session per token, Streamable HTTP.
 * Sends tools/list_changed notifications to active management sessions on type changes.
 */
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { eq } from "drizzle-orm";
import { ZodError } from "zod";
import { ActorType, ApiScope, McpPlane } from "@prina/shared";
import { workspaces } from "../db/schema/index.js";
import type { Db } from "../db/client.js";
import type { CommandCtx, Services } from "../commands/context.js";
import { AppError } from "../lib/errors.js";
import { resolveWorkspace } from "../modules/delivery/service.js";
import type { VerifiedMcpToken } from "../modules/mcp/tokens.js";
import { buildDeliveryTools, buildManagementTools, type ToolSet } from "./tools.js";
import { CORE_VERSION } from "../version.js";
import { isPrivateSettings } from "../modules/workspace/privacy.js";

export async function createMcpServer(
  db: Db,
  services: Services,
  token: VerifiedMcpToken,
  /** The address the client connected to (scheme + host), for addresses handed back to it */
  opts: { origin?: string } = {},
): Promise<{ server: Server; workspaceId: string }> {
  const server = new Server(
    { name: `prina-${token.plane}`, version: CORE_VERSION },
    { capabilities: { tools: { listChanged: true } } },
  );

  const buildToolSet = async (): Promise<ToolSet> => {
    if (token.plane === McpPlane.Management) {
      const ctx: CommandCtx = {
        db,
        workspaceId: token.workspaceId,
        actor: {
          type: ActorType.Ai,
          id: `mcp:${token.name}`,
          label: token.name,
          roleIds: token.roleId ? [token.roleId] : [],
          // what visitors submitted is reached only by a token issued with the forms scope (76-IMPL)
          ...(!token.grants && token.scopes?.[ApiScope.Forms] ? { forms: { level: token.scopes[ApiScope.Forms] } } : {}),
        },
        services,
      };
      // role-mode scopes decide the opt-in tool groups; a custom-grant token has no MCP rights at all (20-IMPL)
      return buildManagementTools(db, services, ctx, { origin: opts.origin, optIn: token.grants ? {} : token.scopes });
    }
    const [ws] = await db
      .select({ slug: workspaces.slug })
      .from(workspaces)
      .where(eq(workspaces.id, token.workspaceId))
      .limit(1);
    const workspace = await resolveWorkspace(db, ws!.slug);
    // Knowledge surface (57-IMPL): scope-aware reads supplied by the edition
    const knowledge = services.knowledgeMcpTools
      ? await services.knowledgeMcpTools({ db, services, workspace, token: { name: token.name, localeScope: token.localeScope, knowledgeScope: token.knowledgeScope } })
      : [];
    const extra: ToolSet = { tools: knowledge.map((k) => k.tool), handlers: new Map(knowledge.map((k) => [k.tool.name, k.handler])) };
    // A private workspace is read through the knowledge surface only: the plain delivery tools know
    // nothing of scopes, so they are not offered at all. A scoped token never gets them either.
    if (isPrivateSettings(workspace.settings) || token.knowledgeScope) return extra;
    const base = await buildDeliveryTools(db, services, workspace, token.localeScope);
    return { tools: [...base.tools, ...extra.tools], handlers: new Map([...base.handlers, ...extra.handlers]) };
  };

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const { tools } = await buildToolSet();
    return { tools };
  });

  /**
   * Tool errors are the only diagnosis an agent (or the user reading its transcript) gets —
   * a bare "Internal error" makes a failure unresolvable from the client side. Always answer
   * with a structured {error:{code,message,details}} so the model can correct itself, and
   * carry the real message for unexpected failures too (stack traces stay server-side).
   */
  const toolError = (code: string, message: string, details?: unknown) => ({
    content: [
      { type: "text" as const, text: JSON.stringify({ error: { code, message, details: details ?? null } }, null, 2) },
    ],
    isError: true,
  });

  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const { tools, handlers } = await buildToolSet();
    const handler = handlers.get(req.params.name);
    if (!handler) {
      return toolError("UNKNOWN_TOOL", `Unknown tool: ${req.params.name}`, {
        availableTools: tools.map((t) => t.name),
      });
    }
    try {
      const result = await handler((req.params.arguments ?? {}) as Record<string, unknown>);
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    } catch (e) {
      // Includes permission/guard denials — denials are already recorded in the audit log by the command pipeline (T6.2 DoD)
      if (e instanceof AppError) {
        return toolError(e.code, e.message, e.details ?? null);
      }
      if (e instanceof ZodError) {
        return toolError("VALIDATION_ERROR", "Arguments are not valid", {
          issues: e.issues.map((i) => `${i.path.join(".")}: ${i.message}`),
        });
      }
      const message = e instanceof Error ? e.message : String(e);
      return toolError("INTERNAL", message);
    }
  });

  return { server, workspaceId: token.workspaceId };
}
