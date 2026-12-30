/**
 * AI locale translation (IMPL-ai-locale-translation) — writes a draft sibling entry for one
 * target locale; publishing stays a human action ("AI up to draft, humans publish").
 * One locale per call: the LLM roundtrip runs inside the command transaction (same precedent
 * as ai.schema_propose), so the admin fans out per locale and failures stay isolated.
 */
import { z } from "zod";
import { and, eq } from "drizzle-orm";
import { PermissionAction, contentSubject } from "@prina/shared";
import type { ContentTypeDefinition, EntryAiDraft } from "@prina/shared";
import { components, entries, entryTaxonomyNodes } from "../../db/schema/index.js";
import { defineCommand } from "../../commands/define.js";
import { AppError, ConflictError, NotFoundError, ValidationError } from "../../lib/errors.js";
import { getContentTypeByUid, loadComponentMap } from "../content-type/repo.js";
import { stripStaleKeys } from "../entry/schema-issues.js";
import { assertNotFormType } from "../content-type/kinds.js";
import { assertLocaleExists } from "../locale/commands.js";
import { getEntryRaw, getEntryScoped, persistEntryValues } from "../entry/save-helpers.js";
import { writeEntrySeo } from "../entry/seo.js";
import { afterTranslation } from "../entry/source-changes.js";
import { workingCopy } from "../entry/revision.js";
import { DEFAULT_MODELS, LlmTruncatedError } from "./llm.js";
import { createLlmRouter, getAiSettings, LlmAbortedError } from "./routing.js";
import { glossaryPairs, glossaryPromptBlock } from "./glossary.js";
import { loadGlossaryRows } from "./glossary-commands.js";
import {
  applySegments,
  applySeoSegments,
  clampSegments,
  collectSegments,
  translationSystemPrompt,
  type TextSegments,
  overlayTranslatedFields,
} from "./translate.js";

/** Source characters per model call — leaves room for 3× expansion inside an 8,192-token answer */
export const TRANSLATE_CHUNK_CHARS = 3000;
/** Chunks of one entry translated at the same time */
const TRANSLATE_PARALLEL = 3;

/** Split segments, in order, into groups whose text stays under `budget` characters (one segment per group at least) */
export function chunkSegments(segments: TextSegments, budget: number): TextSegments[] {
  const out: TextSegments[] = [];
  let cur: TextSegments = {};
  let size = 0;
  for (const [k, v] of Object.entries(segments)) {
    if (size > 0 && size + v.length > budget) {
      out.push(cur);
      cur = {};
      size = 0;
    }
    cur[k] = v;
    size += v.length;
  }
  if (size > 0 || Object.keys(cur).length) out.push(cur);
  return out;
}

/** Per-attempt floor for a translation call (the chat default of 30 s cut whole entries off) */
export const TRANSLATE_MIN_TIMEOUT_SEC = 120;

const cancelled = () =>
  new AppError("REQUEST_CANCELLED", "The translation was cancelled — nothing was saved", 499);

/**
 * What the person translating reads (88-IMPL). The provider's own words ("fetch failed", a JSON error body)
 * mean nothing to them and stay in `details.reason`, for whoever looks after the AI settings.
 */
export function aiProviderError(err: unknown): AppError {
  const reason = (err instanceof Error ? err.message : String(err)).slice(0, 300);
  const unreachable = /fetch failed|network|timed? ?out|ETIMEDOUT|ECONN|ENOTFOUND|EAI_AGAIN|socket/i.test(reason);
  return new AppError(
    "AI_PROVIDER_ERROR",
    unreachable
      ? "The AI service did not answer, so nothing was translated. Try again in a moment — if it keeps happening, ask an administrator to check Settings › AI."
      : "The AI service answered with an error, so nothing was translated. Try again later, or ask an administrator to check Settings › AI." +
        // a provider's sentence helps ("the model is busy"); its JSON does not
        (reason && !reason.includes("{") ? ` (${reason.slice(0, 160)})` : ""),
    502,
    { reason },
  );
}

export const entryAiTranslate = defineCommand({
  name: "entry.ai_translate",
  resource: "entry",
  input: z.object({
    typeUid: z.string().min(1),
    sourceEntryId: z.string().uuid(),
    targetLocale: z.string().min(2).max(20),
    /** Explicit leaf selection (index-free logical paths, e.g. "seo.meta_title") — from the
     * translate dialog. Omitted = server default (localized-flag rule / all text). */
    fields: z.array(z.string().min(1).max(200)).max(300).optional(),
    /** Translate the entries.seo record texts (default true; default false with mode "update") */
    includeSeo: z.boolean().optional(),
    /**
     * "create" (default): make the missing language version — 409 when it exists.
     * "update": re-translate only `fields` into the existing version; its other values, its status and
     * its taxonomy stay as they are.
     */
    mode: z.enum(["create", "update"]).optional(),
    /** With mode "update": translate and return the values without saving */
    dryRun: z.boolean().optional(),
    /** Translate what is on the site instead of the source's saved changes — differs only for a published source that has some */
    published: z.boolean().optional(),
  }),
  permission: (i) => ({
    action: i.mode === "update" ? PermissionAction.Update : PermissionAction.Create,
    subject: contentSubject(i.typeUid),
    locale: i.targetLocale,
  }),
  async execute(input, ctx) {
    const contentType = await getContentTypeByUid(ctx.db, ctx.workspaceId, input.typeUid);
    // what a visitor sent does not go to a model provider, and there is no second language to translate into
    assertNotFormType(contentType, "has one language: its entries are not translated");
    const source = input.published ? await getEntryRaw(ctx, contentType, input.sourceEntryId) : await getEntryScoped(ctx, contentType, input.sourceEntryId);
    if (source.parentEntryId) {
      throw new ValidationError("Variant children follow their parent — translate the parent entry");
    }
    if (source.locale === input.targetLocale) {
      throw new ValidationError(`The source entry already is '${input.targetLocale}'`);
    }
    await assertLocaleExists(ctx, input.targetLocale);
    const [dup] = await ctx.db
      .select({ id: entries.id })
      .from(entries)
      .where(
        and(
          eq(entries.documentId, source.documentId),
          eq(entries.locale, input.targetLocale),
        ),
      )
      .limit(1);
    const update = input.mode === "update";
    if (update) {
      if (!dup) throw new NotFoundError(`This document has no '${input.targetLocale}' version to update — translate without mode "update"`);
      // an update overwrites what people may have edited: it only ever touches fields named on purpose
      if (!input.fields || input.fields.length === 0) {
        throw new ValidationError('mode "update" needs `fields` — the paths to translate again');
      }
    } else if (dup) {
      // a new translation never overwrites an existing locale (decision ③) — the human owns what exists
      throw new ConflictError(`This document already has a '${input.targetLocale}' entry`);
    }

    let llm = ctx.services.llm;
    const settings = await getAiSettings(ctx.db);
    if (!llm) {
      if (!settings) {
        throw new AppError(
          "AI_NOT_CONFIGURED",
          "AI is not configured — add an API key (BYOK) in Settings › AI",
          400,
        );
      }
      // chain failover (11-IMPL); a whole entry routinely takes 30–60 s, so each attempt gets at least TRANSLATE_MIN_TIMEOUT_SEC
      llm = (await createLlmRouter(ctx.db, { minTimeoutSec: TRANSLATE_MIN_TIMEOUT_SEC }))!;
    }

    // Component/dynamic-zone values carry nested text — walk them via their definitions
    const componentRows = await ctx.db
      .select({ uid: components.uid, definition: components.definition })
      .from(components)
      .where(eq(components.workspaceId, ctx.workspaceId));
    const componentDefs = new Map(componentRows.map((c) => [c.uid, c.definition]));
    const resolveComponent = (uid: string) =>
      (componentDefs.get(uid) as ContentTypeDefinition | undefined) ?? null;

    const include = input.fields ? new Set(input.fields) : undefined;
    const includeSeo = update ? input.includeSeo === true : input.includeSeo !== false;
    const { segments, limits, fields } = collectSegments(
      contentType.definition,
      source.values,
      source.seo ?? null,
      resolveComponent,
      include,
      includeSeo,
    );
    const issues: string[] = [];
    let translated: TextSegments = {};
    // Workspace glossary (37-IMPL): only the pairs whose source wording occurs in this text
    const glossary = glossaryPairs(
      await loadGlossaryRows(ctx.db, ctx.workspaceId),
      source.locale,
      input.targetLocale,
      Object.values(segments),
    );
    if (Object.keys(segments).length > 0) {
      const system = translationSystemPrompt(source.locale, input.targetLocale, limits, glossaryPromptBlock(glossary));
      const callModel = async (chunk: TextSegments): Promise<string> => {
        try {
          return await llm({
            system,
            user: JSON.stringify(chunk),
            maxTokens: 8192,
            failOnTruncation: true,
            ...(ctx.signal ? { signal: ctx.signal } : {}),
          });
        } catch (err) {
          if (err instanceof AppError || err instanceof LlmTruncatedError) throw err;
          if (err instanceof LlmAbortedError || ctx.signal?.aborted) throw cancelled();
          // A provider failure is not this server's fault and not the caller's input — API callers
          // need to tell it apart from a 500 (28-IMPL)
          throw aiProviderError(err);
        }
      };
      /**
       * One chunk → its translations. An answer cut off at the output limit (or one that does not
       * parse) is retried as two halves; a single segment that still does not fit is a clear error.
       */
      const translateChunk = async (chunk: TextSegments): Promise<TextSegments> => {
        const keys = Object.keys(chunk);
        let raw = "";
        let failure: "length" | "parse" | null = null;
        try {
          raw = await callModel(chunk);
        } catch (err) {
          if (!(err instanceof LlmTruncatedError)) throw err;
          failure = "length";
          raw = err.partial;
        }
        if (!failure) {
          try {
            const parsed = JSON.parse(raw.replace(/^```(json)?\s*/m, "").replace(/```\s*$/m, "").trim()) as Record<string, unknown>;
            const out: TextSegments = {};
            for (const [k, v] of Object.entries(parsed)) {
              if (typeof v === "string" && k in chunk) out[k] = v;
            }
            return out;
          } catch {
            failure = "parse";
          }
        }
        if (keys.length > 1) {
          const half = Math.ceil(keys.length / 2);
          const pick = (ks: string[]) => Object.fromEntries(ks.map((k) => [k, chunk[k]!]));
          return { ...(await translateChunk(pick(keys.slice(0, half)))), ...(await translateChunk(pick(keys.slice(half)))) };
        }
        if (failure === "length") {
          throw new AppError(
            "TRANSLATION_TOO_LONG",
            `One text (${keys[0]}) is too long for the AI's output limit even on its own — split it or leave it out of this translation`,
            422,
            { segment: keys[0], raw: raw.slice(0, 500) },
          );
        }
        throw new ValidationError("Could not parse the AI translation — try again", { raw: raw.slice(0, 500) });
      };
      // A long entry goes out in pieces sized so the answer fits the output budget — Thai, Vietnamese
      // and the like spend 2–3× the tokens of the source text (hikirobot: a 30-paragraph news body)
      const chunks = chunkSegments(segments, TRANSLATE_CHUNK_CHARS);
      const parts: TextSegments[] = new Array(chunks.length);
      let next = 0;
      const worker = async () => {
        for (let i = next++; i < chunks.length; i = next++) parts[i] = await translateChunk(chunks[i]!);
      };
      await Promise.all(Array.from({ length: Math.min(TRANSLATE_PARALLEL, chunks.length) }, worker));
      for (const part of parts) Object.assign(translated, part);
      for (const k of Object.keys(segments)) {
        if (!(k in translated)) issues.push(`Untranslated segment kept as source: ${k}`);
      }
      // Hard schema limits: an overlong translation would fail validation wholesale (observed
      // with Spanish expanding past a 240-char maxLength) — trim and surface for review
      const clampResult = clampSegments(translated, limits);
      translated = clampResult.clamped;
      issues.push(...clampResult.issues);
    }

    if (update) {
      const target = await getEntryScoped(ctx, contentType, dup!.id);
      const translatedSource = applySegments(contentType.definition, source.values, translated, resolveComponent, include);
      const overlay = overlayTranslatedFields(contentType.definition, target.values, translatedSource, resolveComponent, include!);
      if (overlay.unmatchedBlocks > 0) {
        issues.push(`${overlay.unmatchedBlocks} source block(s) have no block with the same _id in the '${input.targetLocale}' version — left as they are`);
      }
      const seo = includeSeo ? applySeoSegments(source.seo ?? null, translated) : (target.seo ?? null);
      if (input.dryRun) {
        return { entry: { ...target, values: overlay.values, seo }, translatedFields: fields, segmentCount: Object.keys(segments).length, glossaryApplied: glossary.length, issues, saved: false };
      }
      if (ctx.signal?.aborted) throw cancelled();
      // a published version is not written over: both land in its saved changes (78-IMPL)
      const saved = await persistEntryValues(ctx, contentType, target, overlay.values);
      if (includeSeo) await writeEntrySeo(ctx, contentType, await getEntryRaw(ctx, contentType, target.id), seo);
      // still unreviewed AI text: keep the earlier draft's fields and add these
      const earlier = target.aiDraft?.kind === "translation" ? target.aiDraft.fields : [];
      const aiDraft: EntryAiDraft = {
        kind: "translation",
        sourceEntryId: source.id,
        sourceLocale: source.locale,
        model: settings?.model ?? DEFAULT_MODELS.anthropic,
        createdAt: new Date().toISOString(),
        fields: [...new Set([...earlier, ...fields])],
      };
      const [stamped] = await ctx.db.update(entries).set({ aiDraft }).where(eq(entries.id, saved.entry.id)).returning();
      await afterTranslation(ctx, contentType, saved.entry.id, source, { created: false, fields, seo: includeSeo });
      return { entry: workingCopy(stamped!), translatedFields: fields, segmentCount: Object.keys(segments).length, glossaryApplied: glossary.length, issues, saved: true };
    }

    // Values left behind in the source by a field since removed from the type or a component (56-IMPL)
    // are tolerated on the source's own saves, but the new version has no stored copy to excuse them —
    // and does not need them: drop every key the schema no longer knows
    const values = stripStaleKeys(
      contentType.definition,
      applySegments(contentType.definition, source.values, translated, resolveComponent, include),
      await loadComponentMap(ctx.db, ctx.workspaceId),
    );
    const seo = includeSeo
      ? applySeoSegments(source.seo ?? null, translated)
      : (source.seo ?? null);

    // The caller went away while the model was working (closed dialog, proxy timeout): save nothing —
    // otherwise the screen says "failed" while the locale entry exists, and the retry hits the duplicate check
    if (ctx.signal?.aborted) throw cancelled();

    const [created] = await ctx.db
      .insert(entries)
      .values({
        workspaceId: ctx.workspaceId,
        contentTypeId: contentType.id,
        documentId: source.documentId,
        locale: input.targetLocale,
        values: {},
        seo,
        createdBy: ctx.actor.type === "human" ? (ctx.actor.id ?? null) : null,
      })
      .returning();
    const saved = await persistEntryValues(ctx, contentType, created!, values);

    // Taxonomy attachments are locale-independent classification — carry them to the sibling
    const attachments = await ctx.db
      .select({
        nodeId: entryTaxonomyNodes.nodeId,
        entryComponentValues: entryTaxonomyNodes.entryComponentValues,
      })
      .from(entryTaxonomyNodes)
      .where(eq(entryTaxonomyNodes.entryId, source.id));
    if (attachments.length > 0) {
      await ctx.db.insert(entryTaxonomyNodes).values(
        attachments.map((a) => ({
          workspaceId: ctx.workspaceId,
          entryId: saved.entry.id,
          nodeId: a.nodeId,
          entryComponentValues: a.entryComponentValues,
        })),
      );
    }

    // persistEntryValues clears ai_draft (a human save = reviewed) — stamp provenance after it
    const aiDraft: EntryAiDraft = {
      kind: "translation",
      sourceEntryId: source.id,
      sourceLocale: source.locale,
      model: settings?.model ?? DEFAULT_MODELS.anthropic,
      createdAt: new Date().toISOString(),
      fields,
    };
    const [stamped] = await ctx.db
      .update(entries)
      .set({ aiDraft })
      .where(eq(entries.id, saved.entry.id))
      .returning();
    await afterTranslation(ctx, contentType, saved.entry.id, source, { created: true });

    return {
      entry: workingCopy(stamped!),
      translatedFields: fields,
      segmentCount: Object.keys(segments).length,
      glossaryApplied: glossary.length,
      issues,
      saved: true,
    };
  },
  resourceId: (_i, o) => o.entry.id,
  auditPayload: (i, o) => ({
    typeUid: i.typeUid,
    sourceEntryId: i.sourceEntryId,
    targetLocale: i.targetLocale,
    mode: i.mode ?? "create",
    fields: i.mode === "update" ? i.fields : undefined,
    dryRun: i.dryRun === true ? true : undefined,
    model: o.entry.aiDraft?.model,
    segmentCount: o.segmentCount,
    glossaryApplied: o.glossaryApplied,
    issueCount: o.issues.length,
  }),
});
