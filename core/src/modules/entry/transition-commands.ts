/**
 * Workflow transition commands (T1.5, skeleton for T2.3) — version viewing/restore is EE (src/ee/versions)
 * [decision] Enforcement of required-field presence happens at the publish transition gate (see schema-compiler).
 * The transition guard (transition×role) is injected in Phase 2 as the services.transitionGuard implementation.
 */
import { z } from "zod";
import { and, eq } from "drizzle-orm";
import { EntryStatus, PermissionAction, contentSubject } from "@prina/shared";
import { entries, workflows, workflowTransitions } from "../../db/schema/index.js";
import { defineCommand } from "../../commands/define.js";
import { ValidationError } from "../../lib/errors.js";
import { getContentTypeByUid } from "../content-type/repo.js";
import { assertNotFormType } from "../content-type/kinds.js";
import { loadComponentMap } from "../content-type/repo.js";
import { computeCompleteness } from "./completeness.js";
import { computeAltAdvisories, computePublishAdvisories } from "./advisories.js";
import { loadWorkspaceSeo } from "./seo.js";
import { displayValueOf, seoTypeOptions } from "../../delivery/seo.js";
import { applyLiveValues, getEntryRaw, loadParent } from "./save-helpers.js";
import { NO_REVISION, hasRevision, workingCopy } from "./revision.js";
import { assertExclusiveRelations, assertUniqueValues } from "./unique.js";
import { resolveEffectiveValues, type EntryRow } from "./variants.js";
import { afterDiscard, afterTransition } from "./source-changes.js";
import { recordVersion } from "./versions.js";
import { syncAssetUsages } from "./asset-usages.js";
import { schemaIssuesOf } from "./schema-issues.js";
import { enqueueEmbedding } from "../delivery/semantic.js";
import { emitEntryEvent, type CommandCtx } from "../../commands/context.js";

const typeUid = z.string().min(1);

/** Whether the workspace's default workflow allows this transition. Allowed when no workflow is set (bootstrap seeds the default preset) */
async function assertTransitionDefined(
  ctx: CommandCtx,
  from: string,
  to: string,
): Promise<void> {
  const [wf] = await ctx.db
    .select({ id: workflows.id })
    .from(workflows)
    .where(and(eq(workflows.workspaceId, ctx.workspaceId), eq(workflows.isDefault, true)))
    .limit(1);
  if (!wf) return;
  const [allowed] = await ctx.db
    .select({ id: workflowTransitions.id })
    .from(workflowTransitions)
    .where(
      and(
        eq(workflowTransitions.workflowId, wf.id),
        eq(workflowTransitions.fromState, from),
        eq(workflowTransitions.toState, to),
      ),
    )
    .limit(1);
  if (!allowed) {
    // Naming the allowed moves turns "why is review blocked but published fine?" into an
    // answerable question: the core workflow is draft↔published, and the submit/approve
    // states come with EE (MCP QA read the bare refusal as a bug, 2026-08-24).
    const rows = await ctx.db
      .select({ from: workflowTransitions.fromState, to: workflowTransitions.toState })
      .from(workflowTransitions)
      .where(eq(workflowTransitions.workflowId, wf.id));
    const all = rows.map((r) => `${r.from} → ${r.to}`).sort();
    const fromHere = rows.filter((r) => r.from === from).map((r) => r.to);
    throw new ValidationError(
      `Transition not allowed: ${from} → ${to}. ` +
        (fromHere.length
          ? `From '${from}' this workflow allows: ${fromHere.join(", ")}.`
          : `This workflow defines no transition out of '${from}'.`),
      { allowedFromCurrentState: fromHere, workflowTransitions: all },
    );
  }
}

export const entryTransition = defineCommand({
  name: "entry.transition",
  resource: "entry",
  input: z.object({
    typeUid,
    id: z.string().uuid(),
    to: z.nativeEnum(EntryStatus),
    /**
     * With `to: "draft"` on a published entry: take it off the site even while its saved changes are in
     * review or approved (without this, `draft` sends those changes back and the entry stays published).
     */
    unpublish: z.boolean().optional(),
  }),
  /**
   * publish is a separate action (T2.2) — basis of the "AI up to draft, humans publish" policy. Taking a
   * published entry off the site needs it too; whether a move does that shows only once the entry is read,
   * so execute asks for it.
   */
  permission: (i) => ({
    action:
      i.to === EntryStatus.Published
        ? PermissionAction.Publish
        : PermissionAction.Transition,
    subject: contentSubject(i.typeUid),
  }),
  async execute(input, ctx) {
    const contentType = await getContentTypeByUid(ctx.db, ctx.workspaceId, input.typeUid);
    // Every way of publishing — the admin, the API, MCP, a schedule, a release — comes through here.
    // A submission stays what it is: it has no workflow to move through (76-IMPL).
    assertNotFormType(contentType, "has no workflow: its entries are never published");
    const raw = await getEntryRaw(ctx, contentType, input.id);
    // A published entry with saved changes (78-IMPL): the workflow moves those changes — the entry stays
    // published while they go draft → review → approved, and "published" puts them on the site.
    const revision = hasRevision(raw);
    const entry = workingCopy(raw);
    const live = raw.status === EntryStatus.Published;
    /** taking the entry off the site, as opposed to sending its saved changes back to draft */
    const unpublish =
      live && input.to === EntryStatus.Draft && (input.unpublish === true || !revision || raw.draftStatus === EntryStatus.Draft);
    const from = (revision && !unpublish ? raw.draftStatus! : raw.status) as EntryStatus;
    if (from === input.to) {
      throw new ValidationError(`Already in '${from}'`);
    }

    // Off the site is as public a change as onto it (88-IMPL) — `transition` alone sends work back and forth
    // between draft, review and approved, a published entry's saved changes included
    if (live && (unpublish || (!revision && input.to !== EntryStatus.Published))) {
      await ctx.services.authorize(
        { name: "entry.transition", resource: "entry", permission: { action: PermissionAction.Publish, subject: contentSubject(input.typeUid) } },
        input,
        ctx,
      );
    }

    await assertTransitionDefined(ctx, from, input.to);
    // A role-based guard implementation is injected in Phase 2 — equally applied to MCP (T6.2)
    await ctx.services.transitionGuard(
      { typeUid: input.typeUid, from, to: input.to },
      ctx,
    );

    if (input.to === EntryStatus.Published) {
      // Values that no longer fit the schema (after a schema change) are fixed before going live (56-IMPL)
      const schemaIssues = await schemaIssuesOf(ctx, contentType, (entry.values ?? {}) as Record<string, unknown>);
      if (schemaIssues.length > 0) {
        throw new ValidationError("Cannot publish — some fields need fixing after a schema change", {
          schemaIssues,
          issues: schemaIssues.map((i) => `${i.path}: ${i.message}`),
        });
      }
      const parent = await loadParent(ctx, entry);
      const effective = resolveEffectiveValues(contentType.definition, entry, parent);
      // required fields are looked for inside components and blocks too
      const completenessComponents = await loadComponentMap(ctx.db, ctx.workspaceId);
      const completeness = computeCompleteness(
        ctx.services.registry,
        contentType.definition,
        effective,
        (uid) => completenessComponents.get(uid),
      );
      if (completeness.missing.length > 0) {
        throw new ValidationError("Cannot publish — required fields are incomplete", {
          missing: completeness.missing,
        });
      }
      // SEO strict mode (§0.11): a type can opt into blocking on error-severity advisories
      const seoOpts = seoTypeOptions(contentType.options);
      if (seoOpts?.enabled && seoOpts.strictPublish) {
        const advisories = [
          ...computePublishAdvisories({
            typeOptions: seoOpts,
            workspaceSeo: await loadWorkspaceSeo(ctx),
            entry: { id: entry.id, documentId: entry.documentId, locale: entry.locale },
            values: effective,
            seo: entry.seo ?? null,
            displayValue: displayValueOf(contentType.definition, effective),
          }),
          ...(await computeAltAdvisories(
            ctx.db,
            ctx.workspaceId,
            contentType.definition,
            effective,
          )),
        ];
        const blocking = advisories.filter((a) => a.severity === "error");
        if (blocking.length > 0) {
          throw new ValidationError("Cannot publish — SEO checks failed", {
            advisories: blocking,
          });
        }
      }
    }

    const done = async (row: EntryRow, version: number, extra: { republished?: true; unpublished?: true } = {}) => {
      // the other language versions are told what changed, or this one's own notices are settled (87-IMPL)
      await afterTransition(ctx, contentType, raw, row);
      return {
        entry: workingCopy(row),
        version,
        from,
        to: input.to,
        /** the move was made on a published entry's saved changes */
        revision: revision && !unpublish,
        ...extra,
      };
    };

    // ── Saved changes of a published entry ──
    if (revision && !unpublish) {
      if (input.to === EntryStatus.Published) {
        // Re-publish: the saved changes become what is live. A value another entry took in the meantime,
        // or a target another entry linked exclusively, stops it here — the save could not know.
        await assertUniqueValues(ctx, contentType, raw, entry.values);
        await assertExclusiveRelations(ctx, contentType, raw, entry.values);
        const { entry: updated } = await applyLiveValues(ctx, contentType, raw, entry.values, {
          seo: entry.seo ?? null,
          ...NO_REVISION,
          publishedAt: new Date(),
          updatedBy: raw.draftUpdatedBy ?? raw.updatedBy,
          aiDraft: null,
        });
        // applyLiveValues already queued the embedding and sent `updated` — something public changed
        return done(updated, await recordVersion(ctx, updated), { republished: true });
      }
      // draft → review → approved, or back to draft: only the revision moves
      const [updated] = await ctx.db
        .update(entries)
        .set({ draftStatus: input.to, aiDraft: null })
        .where(eq(entries.id, raw.id))
        .returning();
      return done(updated!, await recordVersion(ctx, workingCopy(updated!)));
    }

    // ── Taking a published entry off the site: the working copy is what remains ──
    if (unpublish) {
      const { entry: updated } = revision
        ? await applyLiveValues(ctx, contentType, raw, entry.values, {
            status: EntryStatus.Draft,
            seo: entry.seo ?? null,
            ...NO_REVISION,
            aiDraft: null,
          })
        : {
            entry: (
              await ctx.db
                .update(entries)
                .set({ status: EntryStatus.Draft, aiDraft: null, updatedAt: new Date() })
                .where(eq(entries.id, raw.id))
                .returning()
            )[0]!,
          };
      const version = await recordVersion(ctx, updated);
      await emitEntryEvent(ctx, { kind: "unpublished", entryId: raw.id, workspaceId: ctx.workspaceId, typeUid: input.typeUid, locale: raw.locale });
      return done(updated, version, { unpublished: true });
    }

    const [updated] = await ctx.db
      .update(entries)
      .set({
        status: input.to,
        publishedAt: input.to === EntryStatus.Published ? new Date() : entry.publishedAt,
        // A human moving the entry through the workflow counts as review (IMPL-ai-locale-translation)
        aiDraft: null,
        updatedAt: new Date(),
      })
      .where(eq(entries.id, entry.id))
      .returning();
    const version = await recordVersion(ctx, updated!);
    // Publish → re-enqueue semantic embedding (T9.3, no-op without pgvector)
    if (input.to === EntryStatus.Published) {
      await enqueueEmbedding(ctx.db, entry.id, ctx.workspaceId);
      // Entry lifecycle fan-out (EE chatbot knowledge, C0) — errors are logged, never thrown
      await emitEntryEvent(ctx, {
        kind: "published",
        entryId: entry.id,
        workspaceId: ctx.workspaceId,
        typeUid: input.typeUid,
        locale: entry.locale,
      });
    } else if (live) {
      // a workflow of its own may move a published entry somewhere other than draft — it is off the site all the same
      await emitEntryEvent(ctx, { kind: "unpublished", entryId: entry.id, workspaceId: ctx.workspaceId, typeUid: input.typeUid, locale: entry.locale });
    }
    return done(updated!, version);
  },
  resourceId: (i) => i.id,
  auditPayload: (i, o) => ({
    typeUid: i.typeUid,
    from: o.from,
    to: o.to,
    ...(o.revision ? { revision: true } : {}),
    ...("unpublished" in o ? { unpublished: true } : {}),
    ...("republished" in o ? { republished: true } : {}),
  }),
});

/** Throws away the saved changes of a published entry — what is on the site stays as it is (78-IMPL) */
export const entryDiscardDraft = defineCommand({
  name: "entry.discard_draft",
  resource: "entry",
  input: z.object({ typeUid, id: z.string().uuid() }),
  permission: (i) => ({ action: PermissionAction.Update, subject: contentSubject(i.typeUid) }),
  async execute(input, ctx) {
    const contentType = await getContentTypeByUid(ctx.db, ctx.workspaceId, input.typeUid);
    const raw = await getEntryRaw(ctx, contentType, input.id);
    if (!hasRevision(raw)) throw new ValidationError("This entry has no saved changes to discard");
    const [updated] = await ctx.db.update(entries).set({ ...NO_REVISION, aiDraft: null }).where(eq(entries.id, raw.id)).returning();
    await syncAssetUsages(ctx, contentType.definition, updated!); // images only the discarded changes used are free again
    await afterDiscard(ctx, updated!);
    return { entry: workingCopy(updated!), version: await recordVersion(ctx, updated!), discardedStatus: raw.draftStatus };
  },
  resourceId: (i) => i.id,
  auditPayload: (i, o) => ({ typeUid: i.typeUid, discardedStatus: o.discardedStatus }),
});
