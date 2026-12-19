/**
 * One MCP tool from one command (59-IMPL): the tool's input schema is the command's own zod schema,
 * converted — so what a tool accepts and what the REST route accepts cannot drift apart.
 */
import type { Command } from "../commands/define.js";
import type { CommandCtx } from "../commands/context.js";
import { toJsonSchema } from "../http/openapi/json-schema.js";
import type { McpToolDef } from "./tools.js";

type Json = Record<string, unknown>;
type Handler = (args: Json) => Promise<unknown>;
export type AddTool = (tool: McpToolDef, handler: Handler) => void;

/** JSON Schema of a command's input as an MCP `inputSchema` (always an object) */
export function inputSchemaOf(command: { input: Command<unknown, unknown>["input"] }, omit: string[] = []): Json {
  const schema = toJsonSchema(command.input) as { type?: string; properties?: Json; required?: string[]; default?: unknown };
  if (schema.type !== "object") return { type: "object", properties: {} };
  const properties = { ...(schema.properties ?? {}) };
  for (const key of omit) delete properties[key];
  const required = (schema.required ?? []).filter((k) => !omit.includes(k));
  return { type: "object", properties, ...(required.length ? { required } : {}) };
}

/**
 * Register `name` as a tool that runs `command` as the session's actor. `fixed` values are set by the
 * server and never taken from the caller (and are left out of the schema).
 */
export function addCommandTool<I, O>(
  add: AddTool,
  ctx: CommandCtx,
  name: string,
  description: string,
  command: Command<I, O>,
  fixed: Json = {},
): void {
  add({ name, description, inputSchema: inputSchemaOf(command as never, Object.keys(fixed)) }, (args) => command.run({ ...args, ...fixed }, ctx));
}
