/**
 * Where a script comes in (84-IMPL): saving a type's template or a partial holds its script against the
 * workspace's script policy. `report` says what it found; `enforce` refuses a script that uses what the
 * policy has not opened. Off (the default) does nothing.
 */
import { eq } from "drizzle-orm";
import { z } from "zod";
import { PermissionAction, SystemSubject } from "@prina/shared";
import { defineCommand } from "../../commands/define.js";
import type { CommandCtx } from "../../commands/context.js";
import { contentTypes, templatePartials, templates, workspaces } from "../../db/schema/index.js";
import { NotFoundError, ValidationError } from "../../lib/errors.js";
import { analyzeScript, judgeScript, type ScriptVerdict } from "../../content/script-check.js";
import { SCRIPT_CAPABILITIES, SCRIPT_FORBIDDEN, scriptPolicyOf, unitKey, type ScriptPolicy } from "../../content/script-contract.js";
import { getContentTypeByUid } from "../content-type/repo.js";
import { and } from "drizzle-orm";

export async function loadScriptPolicy(ctx: CommandCtx): Promise<ScriptPolicy> {
  const [ws] = await ctx.db.select({ settings: workspaces.settings }).from(workspaces).where(eq(workspaces.id, ctx.workspaceId)).limit(1);
  return scriptPolicyOf(ws?.settings);
}

/**
 * The check at save. Returns what was found (null while the policy is off). Under `enforce` a script that
 * is being changed and does not fit is refused — an unchanged script is not: saving the markup of a type
 * whose script was written before the policy must stay possible (its state shows in the check).
 */
export async function checkScriptOnSave(ctx: CommandCtx, unit: string, js: string, changed: boolean): Promise<ScriptVerdict | null> {
  const policy = await loadScriptPolicy(ctx);
  if (policy.mode === "off") return null;
  const verdict = judgeScript(analyzeScript(js), policy, unit);
  if (policy.mode === "enforce" && changed && !verdict.ok) {
    throw new ValidationError("The script does not fit the workspace's script policy — not saved", { issues: verdict.issues, scriptCheck: verdict });
  }
  return verdict;
}

/**
 * Check a script without saving anything: the live script of a type or a partial, or code that is passed
 * in (judged as that type / partial when one is named). Always answers, also while the policy is off —
 * that is how to see what turning it on would say.
 */
export const scriptCheck = defineCommand({
  name: "template.script_check",
  resource: "template",
  skipAudit: true,
  input: z
    .object({
      typeUid: z.string().min(1).optional(),
      partial: z.string().min(1).optional(),
      /** code to check instead of the saved script */
      js: z.string().max(200_000).optional(),
    })
    .refine((v) => !(v.typeUid && v.partial), "name a type or a partial, not both")
    .refine((v) => v.typeUid || v.partial || v.js !== undefined, "name a type, a partial, or pass js"),
  permission: () => ({ action: PermissionAction.Read, subject: SystemSubject.Templates }),
  async execute(input, ctx) {
    const policy = await loadScriptPolicy(ctx);
    let unit: string | null = null;
    let saved: string | null = null;
    if (input.typeUid) {
      const type = await getContentTypeByUid(ctx.db, ctx.workspaceId, input.typeUid);
      unit = unitKey("type", type.uid);
      const [row] = await ctx.db.select({ js: templates.js }).from(templates).where(and(eq(templates.contentTypeId, type.id), eq(templates.isCurrent, true))).limit(1);
      saved = row?.js ?? "";
    } else if (input.partial) {
      unit = unitKey("partial", input.partial);
      const [row] = await ctx.db
        .select({ js: templatePartials.js })
        .from(templatePartials)
        .where(and(eq(templatePartials.workspaceId, ctx.workspaceId), eq(templatePartials.name, input.partial), eq(templatePartials.isCurrent, true)))
        .limit(1);
      if (!row && input.js === undefined) throw new NotFoundError(`Partial '${input.partial}' not found`);
      saved = row?.js ?? "";
    }
    return judgeScript(analyzeScript(input.js ?? saved ?? ""), policy, unit);
  },
});

/**
 * Every script of the workspace held against the policy — the live script of each type's template and of
 * each partial that has one. What Settings › Scripts shows: which script uses what, and what is not open.
 */
export const scriptReport = defineCommand({
  name: "template.script_report",
  resource: "template",
  skipAudit: true,
  input: z.object({}),
  permission: () => ({ action: PermissionAction.Read, subject: SystemSubject.Templates }),
  async execute(_input, ctx) {
    const policy = await loadScriptPolicy(ctx);
    const typeRows = await ctx.db
      .select({ uid: contentTypes.uid, name: contentTypes.name, js: templates.js })
      .from(templates)
      .innerJoin(contentTypes, eq(contentTypes.id, templates.contentTypeId))
      .where(and(eq(contentTypes.workspaceId, ctx.workspaceId), eq(templates.isCurrent, true)));
    const partialRows = await ctx.db
      .select({ name: templatePartials.name, js: templatePartials.js })
      .from(templatePartials)
      .where(and(eq(templatePartials.workspaceId, ctx.workspaceId), eq(templatePartials.isCurrent, true)));
    const units = [
      ...typeRows.filter((r) => r.js.trim() !== "").map((r) => ({ kind: "type" as const, name: r.uid, label: r.name, js: r.js })),
      ...partialRows.filter((r) => r.js.trim() !== "").map((r) => ({ kind: "partial" as const, name: r.name, label: r.name, js: r.js })),
    ]
      .map((u) => {
        const v = judgeScript(analyzeScript(u.js), policy, unitKey(u.kind, u.name));
        return {
          unit: v.unit!, kind: u.kind, name: u.name, label: u.label, chars: u.js.length,
          needs: v.needs, missing: v.missing, forbidden: v.forbidden, undecided: v.undecided.length, parseError: v.parseError, ok: v.ok, issues: v.issues,
        };
      })
      .sort((a, b) => Number(a.ok) - Number(b.ok) || a.unit.localeCompare(b.unit));
    return { policy, capabilities: SCRIPT_CAPABILITIES, forbidden: SCRIPT_FORBIDDEN, units };
  },
});

/** The contract in words — what the names in a policy and in a check mean */
export const scriptContract = defineCommand({
  name: "template.script_contract",
  resource: "template",
  skipAudit: true,
  input: z.object({}),
  permission: () => ({ action: PermissionAction.Read, subject: SystemSubject.Templates }),
  async execute(_input, ctx) {
    return { capabilities: SCRIPT_CAPABILITIES, forbidden: SCRIPT_FORBIDDEN, policy: await loadScriptPolicy(ctx) };
  },
});
